import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Screen control for one Android phone over adb.
 *
 * Why adb and not `input` from Termux: `uiautomator dump` needs to run as the
 * shell user. From adb it does; from an app uid (Termux) it usually does not.
 * Reading the tree is what makes tapping safe — the agent matches a label
 * instead of guessing a coordinate that the next theme or font size breaks.
 */

const manifest = JSON.parse(readFileSync(new URL("./plugin.json", import.meta.url), "utf8"));
const config = manifest.config ?? {};

const PREFIX = String(config.toolPrefix ?? "phone").toLowerCase();
const ENV = PREFIX.toUpperCase();
/** Read per call so a test or the operator can point the plugin at another adb. */
function adbBin() {
  return process.env[`${ENV}_ADB`] || String(config.adb ?? "adb");
}
const LABEL = String(config.label ?? "Android phone");
const DUMP_PATH = "/sdcard/zel4th-ui.xml";
const MAX_LINES = 160;

const DOWNLOADS = String(config.downloads ?? "/sdcard/Download");
const PICTURES = String(config.pictures ?? "/sdcard/Pictures");
const MAX_TRANSFER = 40 * 1024 * 1024;

const allowHosts = String(process.env[`${ENV}_ALLOW_HOSTS`] || "")
  .split(",")
  .map((entry) => entry.trim().toLowerCase())
  .filter(Boolean);
const allowedHosts = (allowHosts.length ? allowHosts : config.allowHosts ?? []).map((host) =>
  String(host).toLowerCase(),
);

function quote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Samsung and some Thai keyboards inject zero-width spaces into labels ("ค้นหา"),
 * which makes a plain "ค้นหา" never match. Strip them at parse time so both the
 * listing and the matching see the same readable text. */
const ZERO_WIDTH = /[\u200b\u200c\u200d\u200e\u200f\ufeff]/g;

function unescapeXml(value) {
  return String(value)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function clip(text, limit = 6000) {
  const value = String(text ?? "").trim();
  return value.length <= limit ? value : `${value.slice(0, limit)}\n… ตัดอีก ${value.length - limit} ตัวอักษร`;
}

/** Runs adb and never throws: a phone that is offline should read as a message. */
function adb(args, { timeoutMs = 25_000, binary = false } = {}) {
  const serial = resolveSerial();
  const full = serial ? ["-s", serial, ...args] : args;
  return new Promise((resolve) => {
    execFile(
      adbBin(),
      full,
      { timeout: timeoutMs, maxBuffer: 24 * 1024 * 1024, encoding: binary ? "buffer" : "utf8" },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        const err = stderr ? String(stderr) : "";
        resolve({
          code,
          stdout,
          stderr: err,
          timedOut: Boolean(error && error.killed),
          message: error && !err ? error.message : "",
        });
      },
    );
  });
}

let cachedSerial = "";

function resolveSerial() {
  const explicit = process.env[`${ENV}_SERIAL`] || String(config.serial ?? "").trim();
  if (explicit) return explicit;
  return cachedSerial || "";
}

/** Pick the one attached device; two attached devices would be a coin flip. */
async function ensureSerial() {
  if (resolveSerial()) return resolveSerial();
  const listed = await new Promise((resolve) => {
    execFile(adbBin(), ["devices"], { timeout: 10_000 }, (error, stdout) =>
      resolve(error ? "" : String(stdout)),
    );
  });
  const devices = listed
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts[0] && parts[1] === "device")
    .map((parts) => parts[0]);
  if (devices.length === 1) {
    cachedSerial = devices[0];
    return cachedSerial;
  }
  return "";
}

function noDeviceMessage() {
  return (
    `ไม่พบมือถือที่ต่อ adb อยู่ (${LABEL}).\n` +
    "ตรวจ: 1) เปิด Wireless debugging บนเครื่อง 2) บนเครื่องที่รัน gateway รัน `adb pair <ip>:<port>` ครั้งแรก " +
    "แล้ว `adb connect <ip>:<port>` 3) `adb devices` ต้องขึ้นสถานะ device\n" +
    `หรือตั้ง ${ENV}_SERIAL ใน .env ให้ตรงกับเครื่องที่ต้องการ`
  );
}

function parseBounds(value) {
  const match = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(String(value ?? ""));
  if (!match) return null;
  const [x1, y1, x2, y2] = match.slice(1, 5).map(Number);
  return { x1, y1, x2, y2, cx: Math.round((x1 + x2) / 2), cy: Math.round((y1 + y2) / 2), width: x2 - x1, height: y2 - y1 };
}

/** Pulls the tappable/labelled nodes out of a uiautomator dump. */
function parseNodes(xml) {
  const nodes = [];
  const nodeRe = /<node\b([^>]*)>/g;
  let match;
  while ((match = nodeRe.exec(xml))) {
    const attrs = {};
    const attrRe = /([\w-]+)="([^"]*)"/g;
    let attr;
    while ((attr = attrRe.exec(match[1]))) attrs[attr[1]] = unescapeXml(attr[2]);
    const bounds = parseBounds(attrs.bounds);
    if (!bounds || bounds.width < 4 || bounds.height < 4) continue;
    const label = (String(attrs.text ?? "").trim() || String(attrs["content-desc"] ?? "").trim()).replace(
      ZERO_WIDTH,
      "",
    );
    const id = String(attrs["resource-id"] ?? "").split("/").pop() ?? "";
    const tappable = attrs.clickable === "true" || attrs["long-clickable"] === "true";
    if (!label && !tappable) continue;
    nodes.push({
      label,
      id,
      tappable,
      enabled: attrs.enabled !== "false",
      package: attrs.package ?? "",
      cls: String(attrs.class ?? "").split(".").pop() ?? "",
      bounds,
    });
  }
  return nodes;
}

async function readUi() {
  if (!(await ensureSerial())) return { error: noDeviceMessage() };
  const result = await adb(["shell", `uiautomator dump ${DUMP_PATH} >/dev/null 2>&1; cat ${DUMP_PATH}`], {
    timeoutMs: 20_000,
  });
  if (result.timedOut) return { error: "อ่านจอไม่ทันภายใน 20 วินาที — เครื่องอาจกำลังเล่นอนิเมชัน/ล็อกอยู่" };
  const xml = String(result.stdout ?? "");
  if (!xml.includes("<hierarchy")) {
    const detail = clip(result.stderr || xml, 400);
    return {
      error:
        `uiautomator dump ไม่คืนข้อมูล (exit ${result.code}). ` +
        "มักเกิดจากหน้าจอล็อก หน้าจอระบบที่ไม่มี accessibility node หรือ adb หลุด\n" +
        (detail ? `รายละเอียด: ${detail}` : ""),
    };
  }
  const nodes = parseNodes(xml);
  return { nodes, package: nodes.find((node) => node.package)?.package ?? "" };
}

function describe(node) {
  const parts = [`"${node.label || "(ไม่มีชื่อ)"}"`];
  if (node.id) parts.push(node.id);
  parts.push(`@${node.bounds.cx},${node.bounds.cy}`);
  if (node.tappable) parts.push("[tap]");
  return parts.join(" ");
}

function renderTree(nodes, pkg) {
  if (!nodes.length) return `หน้าจอ ${pkg || "?"} ไม่มี node ที่แตะได้/มีข้อความ (อาจเป็นหน้าจอล็อกหรือภาพล้วน)`;
  const lines = nodes.slice(0, MAX_LINES).map((node, index) => `#${index} ${describe(node)}`);
  const more = nodes.length > MAX_LINES ? `\n… อีก ${nodes.length - MAX_LINES} node (ใช้ text ให้เจาะจงขึ้น)` : "";
  return `package: ${pkg || "?"} · ${nodes.length} node\n${lines.join("\n")}${more}`;
}

/**
 * Rank by how well the label matches, not just whether it contains the needle.
 * "ค้นหา" contains-matches "ค้นหาด้วยเสียง" (voice search); tapping the voice
 * button instead of the search field is a silent wrong action, so exact and
 * prefix matches outrank a mere substring and only the best group is returned.
 */
/** Whitespace is formatting, not content: a dialer shows "1234 5" for 12345
 * and a Thai label may carry U+00A0. Compare a compact form as well so a
 * wait for the typed number does not report a false miss. */
function compact(value) {
  return value.replace(/[\s\u00a0]+/g, "");
}

function findCandidates(nodes, needle) {
  const wanted = needle.toLowerCase();
  const wantedCompact = compact(wanted);
  const scored = [];
  for (const node of nodes) {
    const label = node.label.toLowerCase();
    const id = node.id.toLowerCase();
    const labelCompact = compact(label);
    let score = -1;
    if (label === wanted) score = 4;
    else if (wantedCompact && labelCompact === wantedCompact) score = 3;
    else if (label.startsWith(wanted)) score = 2;
    else if (wantedCompact && labelCompact.startsWith(wantedCompact)) score = 2;
    else if (label.includes(wanted)) score = 1;
    else if (wantedCompact && labelCompact.includes(wantedCompact)) score = 1;
    else if (id.includes(wanted)) score = 1;
    if (score > -1) scored.push({ node, score });
  }
  if (!scored.length) return [];
  const best = Math.max(...scored.map((entry) => entry.score));
  return scored.filter((entry) => entry.score === best).map((entry) => entry.node);
}

function matchUrlHost(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return allowedHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}

function screenDir() {
  const base = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve("data");
  return path.join(base, "screens");
}

async function tapPoint(x, y, note) {
  const result = await adb(["shell", `input tap ${Math.round(x)} ${Math.round(y)}`]);
  if (result.code !== 0) return `แตะไม่สำเร็จ: ${clip(result.stderr || result.message, 300)}`;
  return `แตะ ${note} @${Math.round(x)},${Math.round(y)} — เรียก ${PREFIX}_ui เพื่อยืนยันว่าหน้าจอเปลี่ยน`;
}

const screenTool = {
  name: `${PREFIX}_screen`,
  description:
    `Capture a PNG screenshot of the ${LABEL} into the gateway's data/screens folder. ` +
    "The screenshot is evidence for the operator only: you cannot see images, so read the screen with the UI tool instead.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  async handler() {
    if (!(await ensureSerial())) return noDeviceMessage();
    const result = await adb(["exec-out", "screencap", "-p"], { binary: true, timeoutMs: 30_000 });
    const buffer = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
    if (result.code !== 0 || buffer.length < 1000) {
      return `จับภาพไม่สำเร็จ (exit ${result.code}, ${buffer.length} ไบต์): ${clip(result.stderr || result.message, 300)}`;
    }
    const dir = screenDir();
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `phone-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
    await writeFile(file, buffer);
    return `บันทึกภาพหน้าจอแล้ว: ${file} (${Math.round(buffer.length / 1024)} KB)`;
  },
};

const uiTool = {
  name: `${PREFIX}_ui`,
  description:
    `Read the current screen of ${LABEL} as an indexed list of nodes (label, id, centre point, tappable). ` +
    "Always call this before tapping so you match text instead of guessing coordinates.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  async handler() {
    const ui = await readUi();
    if (ui.error) return ui.error;
    return renderTree(ui.nodes, ui.package);
  },
};

const tapTool = {
  name: `${PREFIX}_tap`,
  description:
    `Tap on ${LABEL} by text label (preferred), by index from the last UI read, or by raw point. ` +
    "Returns what it tapped; confirm the result with the UI tool or the wait tool.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "Visible text or content description to tap (case-insensitive contains)." },
      index: { type: "number", description: "Index from the UI tree listing, resolved against a fresh read." },
      x: { type: "number", description: "Raw X coordinate, only when text/index cannot work." },
      y: { type: "number", description: "Raw Y coordinate." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const text = typeof args.text === "string" ? args.text.trim() : "";
    const index = Number(args.index);
    const x = Number(args.x);
    const y = Number(args.y);

    if (!text && !Number.isFinite(index) && Number.isFinite(x) && Number.isFinite(y)) {
      return tapPoint(x, y, "จุดที่ระบุ");
    }

    const ui = await readUi();
    if (ui.error) return ui.error;

    if (Number.isFinite(index)) {
      const node = ui.nodes[index];
      if (!node) return `ไม่มี index #${index} บนจอนี้ (มี ${ui.nodes.length} node) — เรียก ${PREFIX}_ui ใหม่`;
      return tapPoint(node.bounds.cx, node.bounds.cy, `${describe(node)} (index #${index})`);
    }

    if (!text) return "ต้องระบุ text (แนะนำ), index หรือ x/y";
    let candidates = findCandidates(ui.nodes, text);
    if (!candidates.length) {
      const labels = ui.nodes
        .filter((node) => node.label)
        .slice(0, 12)
        .map((node) => `"${node.label}"`)
        .join(", ");
      return `ไม่เจอ "${text}" บนจอนี้ (package ${ui.package || "?"}). ที่มีอยู่: ${labels || "ไม่มีข้อความ"} — เรียก ${PREFIX}_ui ดูเต็ม`;
    }
    // One best match: tap its own centre even when the widget is not flagged
    // clickable — a text field is exactly that case, and a human taps it too.
    if (candidates.length === 1) {
      return tapPoint(candidates[0].bounds.cx, candidates[0].bounds.cy, describe(candidates[0]));
    }
    const tappable = candidates.filter((node) => node.tappable && node.enabled);
    if (tappable.length === 1) return tapPoint(tappable[0].bounds.cx, tappable[0].bounds.cy, describe(tappable[0]));
    const list = (tappable.length ? tappable : candidates)
      .slice(0, 6)
      .map((node, i) => `${i + 1}. ${describe(node)}`)
      .join("\n");
    return `เจอ "${text}" หลายที่ — เลือกด้วย index (เรียก ${PREFIX}_tap ด้วย index จาก ${PREFIX}_ui):\n${list}`;
  },
};

const typeTool = {
  name: `${PREFIX}_type`,
  description:
    `Type text into the focused field on ${LABEL}. ASCII goes through "input text"; Thai/emoji needs the ADBKeyboard IME. ` +
    "Tap the field first, and keep the text short: the field may scroll while typing.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "Text to enter." },
      submit: { type: "boolean", description: "Press Enter after typing (search boxes, chat composers)." },
    },
    required: ["text"],
    additionalProperties: false,
  },
  async handler(args) {
    const text = String(args.text ?? "");
    if (!text) return "ต้องระบุ text";
    if (!(await ensureSerial())) return noDeviceMessage();

    const ascii = /^[\x20-\x7e\n\r\t]*$/.test(text);
    const ime = String(process.env[`${ENV}_IME`] || config.ime || "").toLowerCase();

    if (ascii) {
      const encoded = text.replace(/\n/g, " ").replace(/ /g, "%s");
      const typed = await adb(["shell", `input text ${quote(encoded)}`]);
      if (typed.code !== 0) return `พิมพ์ไม่สำเร็จ: ${clip(typed.stderr || typed.message, 300)}`;
    } else if (ime === "adbkeyboard") {
      const state = await imeStatus();
      if (!state.installed || !state.active) {
        const what = !state.installed
          ? "ยังไม่ได้ติดตั้ง ADBKeyboard บนเครื่องนี้"
          : "ติดตั้ง ADBKeyboard แล้ว แต่ยังไม่ได้ตั้งเป็นคีย์บอร์ดปัจจุบัน";
        return (
          `ยังพิมพ์ข้อความไทยไม่ได้ — ${what} (การ broadcast จะไม่ถึงใครและจอจะไม่เปลี่ยน)\n` +
          "1) ติดตั้ง ADBKeyboard.apk (github.com/senzhk/ADBKeyBoard)\n" +
          "2) ตั้งค่า → ระบบ → ภาษา/คีย์บอร์ด → คีย์บอร์ดปัจจุบัน → ADB Keyboard\n" +
          `3) แล้วเรียก ${PREFIX}_type อีกครั้ง ตรวจผลด้วย ${PREFIX}_ui\n` +
          "ระหว่างนี้พิมพ์ได้เฉพาะ ASCII หรือให้ผู้ใช้พิมพ์เอง"
        );
      }
      const sent = await adb(["shell", `am broadcast -a ADB_INPUT_TEXT --es msg ${quote(text)}`]);
      const out = `${sent.stdout ?? ""}${sent.stderr ?? ""}`;
      if (sent.code !== 0 || !/broadcast completed/i.test(out) || /error|exception|not found/i.test(out)) {
        return (
          `พิมพ์ข้อความไทยไม่สำเร็จ — ADBKeyboard ไม่ได้รับข้อความ (exit ${sent.code}):\n` +
          clip(out || sent.message || "ไม่มี response", 300)
        );
      }
    } else {
      return (
        "ข้อความนี้มีอักษรนอก ASCII ซึ่ง `input text` พิมพ์ไม่ได้.\n" +
        "ตั้ง `\"ime\": \"adbkeyboard\"` ใน plugin.json แล้วติดตั้ง ADBKeyboard บนเครื่อง " +
        "หรือให้ผู้ใช้พิมพ์เองแล้วข้ามขั้นนี้"
      );
    }

    if (args.submit) await adb(["shell", "input keyevent 66"]);
    return `พิมพ์แล้ว ${text.length} ตัวอักษร${args.submit ? " + Enter" : ""} — ตรวจผลด้วย ${PREFIX}_ui หรือ ${PREFIX}_wait`;
  },
};

const ADB_KEYBOARD = "com.android.adbkeyboard";

/**
 * A broadcast to an app that is not installed still exits 0 with "Broadcast
 * completed", so asking adb is not evidence the text arrived. Check the IME
 * first and refuse honestly instead of reporting a type that went nowhere.
 */
async function imeStatus() {
  const listed = await adb(["shell", `pm list packages ${ADB_KEYBOARD}`], { timeoutMs: 12_000 });
  const installed = String(listed.stdout ?? "").includes(ADB_KEYBOARD);
  const current = await adb(["shell", "settings get secure default_input_method"], { timeoutMs: 12_000 });
  const active = String(current.stdout ?? "").toLowerCase().includes("adbkeyboard");
  return { installed, active };
}

const KEYS = {
  back: 4,
  home: 3,
  enter: 66,
  delete: 67,
  tab: 61,
  escape: 111,
  paste: 279,
  recents: 187,
  app_switch: 187,
  search: 84,
  volume_up: 24,
  volume_down: 25,
};

const keyTool = {
  name: `${PREFIX}_key`,
  description: `Press an Android key on ${LABEL}: ${Object.keys(KEYS).join(", ")}.`,
  parameters: {
    type: "object",
    properties: { key: { type: "string", description: "Key name from the list." } },
    required: ["key"],
    additionalProperties: false,
  },
  async handler(args) {
    const name = String(args.key ?? "").trim().toLowerCase();
    const code = KEYS[name];
    if (!code) return `ไม่รู้จักปุ่ม "${name}" — ใช้ได้: ${Object.keys(KEYS).join(", ")}`;
    if (!(await ensureSerial())) return noDeviceMessage();
    const result = await adb(["shell", `input keyevent ${code}`]);
    return result.code === 0
      ? `กดปุ่ม ${name} แล้ว`
      : `กดปุ่มไม่สำเร็จ: ${clip(result.stderr || result.message, 300)}`;
  },
};

const openTool = {
  name: `${PREFIX}_open`,
  description:
    `Open a URL in the phone's default browser or launch an app package on ${LABEL}. ` +
    `Only hosts in the allowlist are accepted (${allowedHosts.join(", ") || "ยังไม่ได้ตั้ง"}).`,
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "http(s) URL to open." },
      package: { type: "string", description: "Android package name to launch, e.g. com.facebook.katana." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    if (!(await ensureSerial())) return noDeviceMessage();
    const url = typeof args.url === "string" ? args.url.trim() : "";
    const pkg = typeof args.package === "string" ? args.package.trim() : "";

    if (url) {
      if (!matchUrlHost(url)) {
        return `ปฏิเสธ URL นี้: ${url}\nอนุญาตเฉพาะ: ${allowedHosts.join(", ") || "ยังไม่ได้ตั้ง allowHosts"}`;
      }
      const result = await adb([
        "shell",
        `am start -a android.intent.action.VIEW -d ${quote(url)} >/dev/null 2>&1; echo started`,
      ]);
      return result.code === 0
        ? `เปิด ${url} แล้ว — รอโหลดเสร็จด้วย ${PREFIX}_wait`
        : `เปิดไม่สำเร็จ: ${clip(result.stderr || result.message, 300)}`;
    }

    if (pkg) {
      if (!/^[a-zA-Z0-9_.]+$/.test(pkg)) return "ชื่อ package ต้องเป็น a-z 0-9 _ . เท่านั้น";
      const result = await adb([
        "shell",
        `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1; echo started`,
      ]);
      return result.code === 0
        ? `เปิดแอป ${pkg} แล้ว — ตรวจด้วย ${PREFIX}_ui`
        : `เปิดแอปไม่สำเร็จ: ${clip(result.stderr || result.message, 300)}`;
    }

    return "ต้องระบุ url หรือ package";
  },
};

const waitTool = {
  name: `${PREFIX}_wait`,
  description:
    `Wait until a text appears on ${LABEL}'s screen — the honest way to prove an action worked. ` +
    "Returns the matching node and elapsed time, or a timeout with what was on screen instead.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "Text to wait for (case-insensitive contains)." },
      timeout_ms: { type: "number", description: "Give up after this long (default 15000)." },
    },
    required: ["text"],
    additionalProperties: false,
  },
  async handler(args) {
    const text = String(args.text ?? "").trim();
    if (!text) return "ต้องระบุ text";
    const timeout = Math.min(Math.max(Number(args.timeout_ms) || 15_000, 1_000), 60_000);
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeout) {
      const ui = await readUi();
      if (ui.error) return ui.error;
      last = ui;
      const [hit] = findCandidates(ui.nodes, text);
      if (hit) {
        return `เจอ "${text}" หลัง ${((Date.now() - started) / 1000).toFixed(1)} วิ: ${describe(hit)}`;
      }
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    const labels = (last?.nodes ?? [])
      .filter((node) => node.label)
      .slice(0, 8)
      .map((node) => `"${node.label}"`)
      .join(", ");
    return `ไม่เจอ "${text}" ภายใน ${(timeout / 1000).toFixed(0)} วิ (package ${last?.package || "?"}). บนจอมี: ${labels || "ไม่มีข้อความ"}`;
  },
};

function mediaDir() {
  const base = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve("data");
  return path.join(base, "images");
}

function safeName(value) {
  const name = path.basename(String(value)).replace(/[^\w.\-\u0e00-\u0e7f]+/g, "_").slice(0, 120);
  return name || "file";
}

/** Only the shared storage is reachable: reading /data would be a different promise. */
function phonePathProblem(value) {
  const target = String(value ?? "").trim();
  if (!target) return "ต้องระบุ path บนมือถือ";
  if (!target.startsWith("/sdcard") && !target.startsWith("/storage")) {
    return `เข้าถึงได้เฉพาะใต้ /sdcard หรือ /storage (ได้: ${target})`;
  }
  return null;
}

const lsTool = {
  name: `${PREFIX}_ls`,
  description:
    `List files on ${LABEL} (default ${DOWNLOADS}), newest first. Images and videos are marked. ` +
    "Use it to find an image downloaded from Drive before pulling it into the gateway.",
  parameters: {
    type: "object",
    properties: {
      dir: { type: "string", description: `Folder on the phone (default ${DOWNLOADS}).` },
      all: { type: "boolean", description: "Include non-image files too." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const dir = String(args.dir ?? DOWNLOADS).trim() || DOWNLOADS;
    const problem = phonePathProblem(dir);
    if (problem) return problem;
    if (!(await ensureSerial())) return noDeviceMessage();

    const result = await adb(["shell", `ls -lt ${quote(dir)} 2>&1 | head -60`], { timeoutMs: 15_000 });
    const text = String(result.stdout ?? "").trim();
    if (!text || /no such file|not a directory|permission denied/i.test(text)) {
      return `อ่านโฟลเดอร์ ${dir} ไม่ได้: ${clip(text || result.stderr, 200)}`;
    }
    const lines = text.split("\n").filter((line) => line.trim() && !/^total\b/.test(line));
    const media = /^(png|jpe?g|webp|gif|heic|heif|bmp|mp4|mov|webm)$/i;
    const picked = lines.filter((line) => {
      if (args.all) return true;
      const name = line.trim().split(/\s+/).pop() ?? "";
      return media.test(name.split(".").pop() ?? "");
    });
    if (!picked.length) return `${dir}: ไม่มีไฟล์${args.all ? "" : "รูป/วิดีโอ"} (ลอง all: true) — ${lines.length} รายการทั้งหมด`;
    return (
      `${dir} — ${picked.length} ไฟล์${args.all ? "" : " (รูป/วิดีโอ)"}\n${picked.join("\n")}\n\n` +
      `ดึงออกมาด้วย ${PREFIX}_pull {\"remote\":\"${dir}/<ชื่อไฟล์>\"} — วางรูปเข้าเครื่องด้วย ${PREFIX}_push`
    );
  },
};

const pullTool = {
  name: `${PREFIX}_pull`,
  description:
    `Copy a file from ${LABEL} into the gateway's data/images folder and return its absolute path. ` +
    "This is how a generated image leaves the phone; verify the byte count it reports.",
  parameters: {
    type: "object",
    properties: {
      remote: { type: "string", description: "Absolute path on the phone, e.g. /sdcard/Download/cat.png" },
      name: { type: "string", description: "Optional local file name (defaults to the remote basename)." },
    },
    required: ["remote"],
    additionalProperties: false,
  },
  async handler(args) {
    const remote = String(args.remote ?? "").trim();
    const problem = phonePathProblem(remote);
    if (problem) return problem;
    if (!(await ensureSerial())) return noDeviceMessage();

    const sized = await adb(["shell", `stat -c %s ${quote(remote)} 2>/dev/null || wc -c ${quote(remote)} 2>/dev/null`]);
    const size = Number(String(sized.stdout ?? "").trim().split(/\s+/)[0]) || 0;
    if (!size) return `ไม่พบไฟล์หรืออ่านไม่ได้: ${remote} (เรียก ${PREFIX}_ls ดูชื่อไฟล์จริง)`;
    if (size > MAX_TRANSFER) {
      return `ไฟล์ใหญ่เกิน ${Math.round(MAX_TRANSFER / 1024 / 1024)} MB (${Math.round(size / 1024 / 1024)} MB) — ย่อ/บีบอัดก่อน`;
    }

    const copied = await adb(["exec-out", `cat ${quote(remote)}`], { binary: true, timeoutMs: 90_000 });
    const buffer = Buffer.isBuffer(copied.stdout) ? copied.stdout : Buffer.from(copied.stdout ?? "");
    if (copied.code !== 0 || buffer.length !== size) {
      return `ดึงไฟล์ไม่สำเร็จ (ได้ ${buffer.length}/${size} ไบต์): ${clip(copied.stderr || copied.message, 200)}`;
    }

    const dir = mediaDir();
    await mkdir(dir, { recursive: true });
    let name = safeName(args.name || path.posix.basename(remote));
    const taken = await readdir(dir).catch(() => []);
    if (taken.includes(name)) {
      const ext = path.extname(name);
      name = `${path.basename(name, ext)}-${Date.now()}${ext}`;
    }
    const file = path.join(dir, name);
    await writeFile(file, buffer);
    return `ดึงแล้ว: ${file} (${Math.round(buffer.length / 1024)} KB) — ใช้ path นี้ต่อได้ทันที`;
  },
};

const pushTool = {
  name: `${PREFIX}_push`,
  description:
    `Copy an image from the gateway into ${PICTURES} on ${LABEL} and rescan it, so the chat's attach button and galleries can pick it. ` +
    "Local paths must stay inside the project/data folder.",
  parameters: {
    type: "object",
    properties: {
      local: { type: "string", description: "File on the gateway, e.g. data/images/cat.png" },
      remote: { type: "string", description: `Destination on the phone (default ${PICTURES}/<name>).` },
    },
    required: ["local"],
    additionalProperties: false,
  },
  async handler(args) {
    const local = String(args.local ?? "").trim();
    if (!local) return "ต้องระบุ local เช่น data/images/cat.png";
    const abs = path.resolve(local);
    const roots = [process.cwd(), mediaDir()].map((entry) => path.resolve(entry));
    if (!roots.some((root) => abs === root || abs.startsWith(`${root}${path.sep}`))) {
      return `อ่านไฟล์นอกโปรเจกต์/data ไม่ได้: ${abs}`;
    }
    const info = await stat(abs).catch(() => null);
    if (!info || !info.isFile()) return `ไม่พบไฟล์บน gateway: ${abs}`;
    if (info.size > MAX_TRANSFER) return `ไฟล์ใหญ่เกิน ${Math.round(MAX_TRANSFER / 1024 / 1024)} MB`;
    if (!(await ensureSerial())) return noDeviceMessage();

    const remote = String(args.remote ?? "").trim() || `${PICTURES}/${safeName(path.basename(abs))}`;
    const problem = phonePathProblem(remote);
    if (problem) return problem;

    const sent = await adb(["push", abs, remote], { timeoutMs: 120_000 });
    if (sent.code !== 0) return `วางไฟล์ไม่สำเร็จ: ${clip(sent.stderr || sent.message, 300)}`;
    await adb([
      "shell",
      `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${remote} >/dev/null 2>&1; echo scanned`,
    ]);
    return (
      `วางแล้ว: ${remote} (${Math.round(info.size / 1024)} KB) — รูปจะโผล่ในตัวเลือกไฟล์ของแชท ` +
      `ถ้าไม่เห็นให้เปิด gallery ใหม่ จากนั้นแตะปุ่มแนบไฟล์ในแชทแล้วเลือกรูปนี้`
    );
  },
};

export const tools = [screenTool, uiTool, tapTool, typeTool, keyTool, openTool, waitTool, lsTool, pullTool, pushTool];
