import { createHash } from "node:crypto";
import type { HubEntry } from "./types.js";

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const BASE = "https://clawhub.ai/api/v1";

/** Only canonical public skill page URLs, never arbitrary network locations. */
export function parseClawHubSkillLink(value: string): { owner: string; slug: string } | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.origin !== "https://clawhub.ai" || url.username || url.password) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 3 || parts[1] !== "skills" || !NAME.test(parts[0]) || !NAME.test(parts[2])) return null;
  return {owner: parts[0], slug: parts[2]};
}

async function request(url: string, fetcher: typeof fetch): Promise<Response> {
  const res = await fetcher(url, {redirect: "error", signal: AbortSignal.timeout(20000)});
  if (!res.ok) throw new Error("ClawHub HTTP " + res.status + (res.status === 429 ? " — rate limited; try later" : ""));
  return res;
}

export async function resolveClawHubSkill(link: string, fetcher: typeof fetch = fetch): Promise<HubEntry> {
  const skill = parseClawHubSkillLink(link);
  if (!skill) throw new Error("Use a canonical ClawHub skill link: https://clawhub.ai/owner/skills/name");
  const base = BASE + "/skills/" + encodeURIComponent(skill.slug);
  const owner = new URLSearchParams({ownerHandle: skill.owner});
  const metadata = await (await request(base + "?" + owner, fetcher)).json() as { owner?: {handle?: string}; skill?: {slug?: string; summary?: string}; latestVersion?: {version?: string} };
  if (metadata?.owner?.handle !== skill.owner || metadata?.skill?.slug !== skill.slug) throw new Error("ClawHub owner or skill mismatch");
  const version = metadata?.latestVersion?.version;
  if (typeof version !== "string" || !/^[0-9A-Za-z.+-]{1,80}$/.test(version)) throw new Error("ClawHub did not return a valid version");
  const release = await (await request(base + "/versions/" + encodeURIComponent(version) + "?" + owner, fetcher)).json() as {version?: {version?: string; files?: Array<{path?: string; size: number; sha256?: string}>; security?: {status?: string; hasScanResult?: boolean; hasWarnings?: boolean; scanners?: Record<string, {normalizedStatus?: string; recommendation?: string}>}}};
  if (release?.version?.version !== version) throw new Error("ClawHub version mismatch");
  const security = release.version.security;
  if (security?.status !== "clean" || security?.hasScanResult !== true ||
      security?.hasWarnings || Object.values(security?.scanners ?? {}).some(s => s?.normalizedStatus === "malicious" || s?.normalizedStatus === "suspicious" || s?.recommendation === "DO_NOT_INSTALL")) {
    throw new Error("ClawHub security check: version " + version + " is not clean without warnings. Review on ClawHub; nothing installed.");
  }
  const list = release.version.files;
  if (!Array.isArray(list) || list.length < 1 || list.length > 40) throw new Error("Unsupported ClawHub file list");
  const files: Record<string, string> = Object.create(null);
  let total = 0;
  for (const item of list) {
    const name = item?.path;
    if (typeof name !== "string" || name.includes("\\") || name.split("/").some((p: string) => !p || p === "." || p === "..") ||
        !/^[A-Za-z0-9_.+\/-]+$/.test(name) || name.startsWith(".") || Object.hasOwn(files, name)) {
      throw new Error("Unsafe or duplicate ClawHub file path");
    }
    if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > 512 * 1024 || !/^[a-f0-9]{64}$/i.test(item.sha256 ?? "")) {
      throw new Error("Invalid ClawHub file metadata");
    }
    total += item.size;
    if (total > 4 * 1024 * 1024) throw new Error("ClawHub bundle too large");
    const query = new URLSearchParams({path: name, version, ownerHandle: skill.owner});
    const response = await request(base + "/file?" + query, fetcher);
    // Stream with a hard limit rather than trusting remote content-length.
    const reader = response.body?.getReader();
    if (!reader) throw new Error("ClawHub file is empty");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > item.size) throw new Error("ClawHub file exceeds declared size");
        chunks.push(next.value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    const data = Buffer.concat(chunks);
    if (data.length !== item.size || createHash("sha256").update(data).digest("hex") !== item.sha256!.toLowerCase()) throw new Error("ClawHub file checksum mismatch: " + name);
    files[name] = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(data);
  }
  if (!Object.hasOwn(files, "SKILL.md")) throw new Error("ClawHub skill missing SKILL.md");
  // Support files are copied as data. OpenClaw hooks/scripts are not executed by the installer.
  return {name: skill.slug, kind: "skill", version, description: metadata.skill?.summary, files};
}
