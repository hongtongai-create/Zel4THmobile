import { descriptionFromMarkdown, nameFromMarkdown } from "./markdown.js";

/**
 * Turns a link the operator (or the agent) pasted into SKILL.md text: a GitHub
 * repo, folder or file link, a raw.githubusercontent.com link, or any https link
 * to a `.md` file. Only markdown is read — a link never installs or runs a
 * package's own install scripts, so the same no-overwrite rules apply as for a
 * pasted document.
 */

const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const MAX_BYTES = 512 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const USER_AGENT = "Zel4THmobile";

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type SkillLink = {
  /** The name the SKILL.md gives itself. */
  name: string;
  description: string;
  markdown: string;
  /** The file the markdown came from, after redirects. */
  url: string;
};

/** Preview → approval → install must install the same bytes, so results are cached. */
const cache = new Map<string, { at: number; value: SkillLink }>();

/** LAN and cloud-metadata addresses are refused; loopback stays usable for local mirrors. */
function blockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split(".").map(Number) as [number, number];
    if (a === 127) return false;
    if (a === 0 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host === "::1") return false;
  if (host.includes(":") && (host.startsWith("fe80") || host.startsWith("fc") || host.startsWith("fd"))) {
    return true;
  }
  return false;
}

function assertAllowed(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("ลิงก์ไม่ถูกต้อง");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("รองรับเฉพาะลิงก์ http/https");
  if (url.username || url.password) throw new Error("ลิงก์ที่มี username/password ในตัวไม่รองรับ");
  if (blockedHost(url.hostname)) throw new Error("ลิงก์นี้ชี้เข้าวง LAN หรือที่อยู่ภายใน จึงไม่ดึงไฟล์");
  return url;
}

/**
 * The raw file URLs a link could mean, best first. Pure string work, so the
 * mapping is testable without any network: GitHub repo → `SKILL.md` at the
 * root, folder → `SKILL.md` inside it, file → that file.
 */
export function skillLinkCandidates(value: string): string[] | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const host = url.hostname.toLowerCase();

  if (host === "raw.githubusercontent.com" || host === "raw.github.com") {
    const filePath = parts.slice(3).join("/");
    if (!filePath) return null;
    return /\.md$/i.test(filePath) ? [url.href] : [`${url.origin}/${parts.slice(0, 3).join("/")}/${filePath}/SKILL.md`];
  }

  if (host === "github.com" || host === "www.github.com") {
    if (parts.length < 2) return null;
    const owner = parts[0] ?? "";
    const repo = (parts[1] ?? "").replace(/\.git$/i, "");
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
    const raw = (ref: string, rest: string) =>
      `https://raw.githubusercontent.com/${owner}/${repo}/${ref}${rest ? `/${rest}` : ""}`;

    const kind = parts[2];
    if (!kind) return [raw("HEAD", "SKILL.md"), raw("main", "SKILL.md"), raw("master", "SKILL.md")];
    if (kind !== "blob" && kind !== "tree") return null;
    const ref = parts[3];
    if (!ref) return null;
    const rest = parts.slice(4).join("/");
    if (kind === "blob") {
      if (!rest) return null;
      return /\.md$/i.test(rest) ? [raw(ref, rest)] : [raw(ref, `${rest}/SKILL.md`)];
    }
    return [raw(ref, rest ? `${rest}/SKILL.md` : "SKILL.md")];
  }

  return /\.md$/i.test(url.pathname) ? [url.href] : null;
}

async function fetchText(raw: string, fetcher: typeof fetch): Promise<{ text: string; url: string } | null> {
  let current = assertAllowed(raw).href;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetcher(current, {
      redirect: "manual",
      headers: { accept: "text/markdown, text/plain;q=0.9, */*;q=0.1", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`HTTP ${response.status} ไม่ได้บอกปลายทาง`);
      current = assertAllowed(new URL(location, current).href).href;
      continue;
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_BYTES) throw new Error("ไฟล์ใหญ่กว่า 512 KB");
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new Error("ไฟล์ใหญ่กว่า 512 KB");
    return { text, url: response.url || current };
  }
  throw new Error("ลิงก์เปลี่ยนทางหลายรอบเกินไป");
}

export function cachedSkillLink(value: string): SkillLink | null {
  const key = value.trim();
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

/** Reads the SKILL.md a link points at, naming the skill from its own content. */
export async function resolveSkillLink(value: string, fetcher: typeof fetch = fetch): Promise<SkillLink> {
  const source = value.trim();
  const cached = cachedSkillLink(source);
  if (cached) return cached;

  const candidates = skillLinkCandidates(source);
  if (!candidates) {
    throw new Error(
      "ลิงก์นี้ยังไม่รองรับ — ใช้ลิงก์ GitHub ที่มี SKILL.md (repo หรือโฟลเดอร์), ลิงก์ไฟล์ .md หรือลิงก์ ClawHub",
    );
  }

  let lastError: Error | null = null;
  for (const candidate of candidates) {
    let fetched: { text: string; url: string } | null = null;
    try {
      fetched = await fetchText(candidate, fetcher);
    } catch (error) {
      lastError = error as Error;
      continue;
    }
    if (!fetched) continue;
    const name = nameFromMarkdown(fetched.text);
    if (!name || !NAME_PATTERN.test(name)) {
      lastError = new Error("SKILL.md ที่ได้ไม่มีชื่อสกิล (ต้องมี name: ใน frontmatter หรือ # หัวข้อ)");
      continue;
    }
    const result: SkillLink = {
      name,
      description: descriptionFromMarkdown(fetched.text),
      markdown: fetched.text,
      url: fetched.url,
    };
    cache.set(source, { at: Date.now(), value: result });
    return result;
  }

  throw lastError ?? new Error("ไม่พบ SKILL.md ในลิงก์นี้ — ตรวจว่าเป็นไฟล์ .md หรือโฟลเดอร์ที่มี SKILL.md");
}
