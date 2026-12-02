#!/usr/bin/env node
/**
 * Exercises extensions/plugins/phone-ui against a fake adb, so the tap/type/verify
 * logic is checked without touching a real phone.
 *
 * The fake device starts on a feed screen and switches to a composer once any
 * "input ..." command arrives, which is exactly what the plugin's wait tool has
 * to notice.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const work = mkdtempSync(path.join(os.tmpdir(), "zel4th-phone-"));

const screenA = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" resource-id="com.facebook.katana:id/root" class="android.widget.FrameLayout" package="com.facebook.katana" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]"><node index="0" text="โพสต์" resource-id="com.facebook.katana:id/composer" class="android.widget.Button" package="com.facebook.katana" content-desc="" clickable="true" enabled="true" bounds="[40,2100][1040,2200]" /><node index="1" text="โพสต์เลย" resource-id="com.facebook.katana:id/post_now" class="android.widget.Button" package="com.facebook.katana" content-desc="" clickable="true" enabled="true" bounds="[40,2250][1040,2340]" /><node index="2" text="แชท" resource-id="" class="android.widget.TextView" package="com.facebook.katana" content-desc="" clickable="true" enabled="true" bounds="[900,2300][1060,2400]" /></node></hierarchy>`;
const screenB = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="สร้าง\u200bโพสต์" resource-id="com.facebook.katana:id/title" class="android.widget.TextView" package="com.facebook.katana" content-desc="" clickable="false" enabled="true" bounds="[60,300][600,380]" /><node index="1" text="กำลังโพสต์" resource-id="com.facebook.katana:id/post" class="android.widget.Button" package="com.facebook.katana" content-desc="" clickable="true" enabled="true" bounds="[800,2200][1040,2300]" /><node index="2" text="ค้นหา" resource-id="com.facebook.katana:id/search_src_text" class="android.widget.EditText" package="com.facebook.katana" content-desc="" clickable="false" enabled="true" bounds="[100,200][700,280]" /><node index="4" text="1234 5" resource-id="com.facebook.katana:id/phone_number" class="android.widget.EditText" package="com.facebook.katana" content-desc="" clickable="false" enabled="true" bounds="[100,320][700,400]" /><node index="3" text="ค้นหาด้วยเสียง" resource-id="com.facebook.katana:id/search_voice_btn" class="android.widget.ImageButton" package="com.facebook.katana" content-desc="" clickable="true" enabled="true" bounds="[720,200][1000,280]" /></node></hierarchy>`;

writeFileSync(path.join(work, "a.xml"), screenA);
writeFileSync(path.join(work, "b.xml"), screenB);
writeFileSync(
  path.join(work, "listing.txt"),
  "total 32\n-rw-rw---- 1 u0_a324 media_rw 20480 2026-12-02 23:25 cat.png\n-rw-rw---- 1 u0_a324 media_rw  1024 2026-12-02 23:20 notes.txt\n",
);
const log = path.join(work, "calls.log");
writeFileSync(log, "");

const fakeAdb = path.join(work, "adb");
writeFileSync(
  fakeAdb,
  `#!/bin/sh
log="$FAKE_LOG"
if [ "$1" = "-s" ]; then shift 2; fi
if [ "$1" = "devices" ]; then
  if [ "$FAKE_NO_DEVICE" = "1" ]; then printf 'List of devices attached\\n\\n'; else printf 'List of devices attached\\nFAKE123\\tdevice\\n\\n'; fi
  exit 0
fi
if [ "$1" = "push" ]; then
  printf 'push %s -> %s\n' "$2" "$3" >> "$log"
  exit 0
fi
if [ "$1" = "shell" ]; then
  inner="$2"
  case "$inner" in
    *uiautomator*dump*)
      if grep -q '^input' "$log" 2>/dev/null; then cat "$FAKE_SCREEN_B"; else cat "$FAKE_SCREEN_A"; fi
      exit 0
      ;;
    *"stat -c"*)
      printf '2007\n'
      exit 0
      ;;
    "ls -lt "*)
      cat "$FAKE_LISTING"
      exit 0
      ;;
    *"am broadcast"*)
      printf '%s\\n' "$inner" >> "$log"
      printf 'Broadcasting: Intent { act=ADB_INPUT_TEXT }\\nBroadcast completed: result=0\\n'
      exit 0
      ;;
    *"pm list packages"*)
      if [ "$FAKE_IME_MISSING" = "1" ]; then printf ''; else printf 'package:com.android.adbkeyboard\\n'; fi
      exit 0
      ;;
    *default_input_method*)
      if [ "$FAKE_IME_MISSING" = "1" ]; then printf 'com.samsung.android.honeyboard/.service.HoneyBoardService\\n'; else printf 'com.android.adbkeyboard/.AdbIME\\n'; fi
      exit 0
      ;;
  esac
  printf '%s\\n' "$inner" >> "$log"
  exit 0
fi
if [ "$1" = "exec-out" ]; then
  printf 'PNGDATA'
  head -c 2000 /dev/zero
  exit 0
fi
exit 0
`,
);
chmodSync(fakeAdb, 0o755);

process.env.PHONE_ADB = fakeAdb;
process.env.PHONE_SERIAL = "FAKE123";
process.env.PHONE_ALLOW_HOSTS = "facebook.com,chatgpt.com";
process.env.DATA_DIR = path.join(work, "data");
process.env.FAKE_LOG = log;
process.env.FAKE_SCREEN_A = path.join(work, "a.xml");
process.env.FAKE_SCREEN_B = path.join(work, "b.xml");
process.env.FAKE_LISTING = path.join(work, "listing.txt");

const { tools } = await import(pathToFileURL(path.join(root, "extensions/plugins/phone-ui/index.mjs")).href);
const tool = (name) => {
  const found = tools.find((entry) => entry.name === `phone_${name}`);
  assert.ok(found, `tool phone_${name} should exist`);
  return found;
};

let passed = 0;
const check = (label) => {
  passed += 1;
  console.log(`PASS ${label}`);
};

const ui = await tool("ui").handler({});
assert.match(ui, /package: com\.facebook\.katana/);
assert.match(ui, /"โพสต์"/);
assert.match(ui, /@540,2150/);
check("phone_ui lists labelled nodes with tap centres");

const ambiguous = await tool("tap").handler({ text: "โพส" });
assert.match(ambiguous, /เจอ "โพส" หลายที่/);
check("phone_tap refuses to guess when several nodes match");

const tapped = await tool("tap").handler({ text: "โพสต์" });
assert.match(tapped, /แตะ/);
assert.match(tapped, /@540,2150/);
assert.ok(readFileSync(log, "utf8").includes("input tap 540 2150"), "tap should hit the exact centre");
check("phone_tap prefers the exact label over a longer one");

// "ค้นหา" is contained in "ค้นหาด้วยเสียง": the exact match must win, and a text
// field is tapped at its own centre even though it is not flagged clickable.
const field = await tool("tap").handler({ text: "ค้นหา" });
assert.match(field, /@400,240/);
assert.ok(readFileSync(log, "utf8").includes("input tap 400 240"), "an exact label must tap its own centre");
check("phone_tap taps the text field, not the clickable voice button that contains its label");

// The dialer renders 12345 as "1234 5"; a wait for what was typed must still match.
const formatted = await tool("wait").handler({ text: "12345", timeout_ms: 1500 });
assert.match(formatted, /เจอ "12345"/);
check("phone_wait matches text the screen reformatted with spaces");

const typed = await tool("type").handler({ text: "hello world", submit: true });
assert.match(typed, /พิมพ์แล้ว 11 ตัวอักษร/);
const logAfterType = readFileSync(log, "utf8");
assert.ok(logAfterType.includes("input text 'hello%sworld'"), "spaces must become %s");
assert.ok(logAfterType.includes("input keyevent 66"), "submit should press Enter");
check("phone_type escapes spaces and submits");

process.env.PHONE_IME = "adbkeyboard";
const thai = await tool("type").handler({ text: "สวัสดี" });
assert.match(thai, /พิมพ์แล้ว 6 ตัวอักษร/);
assert.ok(readFileSync(log, "utf8").includes("am broadcast -a ADB_INPUT_TEXT"), "Thai must go through ADBKeyboard");
check("phone_type sends Thai through the ADBKeyboard broadcast");

// A broadcast that nobody receives still exits 0, so the tool must check the IME first.
const broadcasts = () => (readFileSync(log, "utf8").match(/am broadcast/g) ?? []).length;
const beforeMissing = broadcasts();
process.env.FAKE_IME_MISSING = "1";
const thaiMissing = await tool("type").handler({ text: "สวัสดี" });
assert.match(thaiMissing, /ยังไม่ได้ติดตั้ง ADBKeyboard/);
assert.equal(broadcasts(), beforeMissing, "a missing IME must not send a broadcast");
delete process.env.FAKE_IME_MISSING;
delete process.env.PHONE_IME;
check("phone_type refuses Thai honestly when ADBKeyboard is absent");

const waited = await tool("wait").handler({ text: "สร้างโพสต์", timeout_ms: 4000 });
assert.match(waited, /เจอ "สร้างโพสต์"/);
check("phone_wait matches Thai labels that carry zero-width spaces");

const missing = await tool("wait").handler({ text: "ไม่มีข้อความนี้", timeout_ms: 1200 });
assert.match(missing, /ไม่เจอ "ไม่มีข้อความนี้"/);
assert.match(missing, /กำลังโพสต์/);
check("phone_wait times out with what was actually on screen");

const ambiguousUi = await tool("ui").handler({});
assert.match(ambiguousUi, /#0 "สร้างโพสต์"/);
const byIndex = await tool("tap").handler({ index: 1 });
assert.match(byIndex, /index #1/);
assert.match(readFileSync(log, "utf8"), /input tap 920 2250/);
check("phone_tap by index resolves against a fresh read");

const denied = await tool("open").handler({ url: "https://evil.example.com/post" });
assert.match(denied, /ปฏิเสธ URL นี้/);
check("phone_open refuses a host outside the allowlist");

const allowed = await tool("open").handler({ url: "https://m.facebook.com/" });
assert.match(allowed, /เปิด https:\/\/m\.facebook\.com\//);
assert.match(readFileSync(log, "utf8"), /am start -a android\.intent\.action\.VIEW -d 'https:\/\/m\.facebook\.com\/'/);
check("phone_open launches an allowlisted URL");

const app = await tool("open").handler({ package: "com.facebook.katana" });
assert.match(app, /เปิดแอป com\.facebook\.katana/);
check("phone_open launches an app package");

const back = await tool("key").handler({ key: "back" });
assert.match(back, /กดปุ่ม back/);
assert.ok(readFileSync(log, "utf8").includes("input keyevent 4"));
const badKey = await tool("key").handler({ key: "self-destruct" });
assert.match(badKey, /ไม่รู้จักปุ่ม/);
check("phone_key maps names and rejects unknown ones");

const shot = await tool("screen").handler({});
assert.match(shot, /บันทึกภาพหน้าจอแล้ว/);
const shotPath = shot.match(/:\s(\/\S+\.png)/)?.[1];
assert.ok(shotPath && existsSync(shotPath), "screenshot file should exist");
assert.ok(readFileSync(shotPath).length > 1000, "screenshot should not be empty");
check("phone_screen saves a real PNG file");

const listing = await tool("ls").handler({});
assert.match(listing, /cat\.png/);
assert.doesNotMatch(listing, /notes\.txt/);
check("phone_ls marks media and hides non-images by default");

const listingAll = await tool("ls").handler({ all: true });
assert.match(listingAll, /notes\.txt/);
check("phone_ls all:true shows every file");

const pulled = await tool("pull").handler({ remote: "/sdcard/Download/cat.png" });
assert.match(pulled, /ดึงแล้ว: /);
const pulledPath = pulled.match(/ดึงแล้ว: (\S+)/)?.[1];
assert.ok(pulledPath && existsSync(pulledPath), "pulled file should exist on the gateway");
assert.equal(readFileSync(pulledPath).length, 2007, "pulled bytes must match the phone's size");
check("phone_pull copies the file and verifies its byte count");

const badPull = await tool("pull").handler({ remote: "/data/local/tmp/x.png" });
assert.match(badPull, /\/sdcard/);
check("phone_pull refuses paths outside shared storage");

mkdirSync(path.join(process.env.DATA_DIR, "images"), { recursive: true });
const seed = path.join(process.env.DATA_DIR, "images", "seed.png");
writeFileSync(seed, Buffer.alloc(2048, 7));
const pushed = await tool("push").handler({ local: seed });
assert.match(pushed, /วางแล้ว: \/sdcard\/Pictures\/seed\.png/);
const pushLog = readFileSync(log, "utf8");
assert.ok(pushLog.includes(`push ${seed} -> /sdcard/Pictures/seed.png`), "adb push should get the file and destination");
assert.ok(pushLog.includes("MEDIA_SCANNER_SCAN_FILE"), "pushed media must be rescanned for pickers");
check("phone_push copies into Pictures and rescans media");

const badPush = await tool("push").handler({ local: "/etc/hosts" });
assert.match(badPush, /อ่านไฟล์นอกโปรเจกต์/);
check("phone_push refuses files outside the project");

process.env.PHONE_SERIAL = "";
process.env.FAKE_NO_DEVICE = "1";
const noDevice = await tool("ui").handler({});
assert.match(noDevice, /ไม่พบมือถือที่ต่อ adb อยู่/);
check("a missing device answers with setup steps, not a crash");

rmSync(work, { recursive: true, force: true });
console.log(`\n${passed} checks passed — phone-ui works against the fake device`);
