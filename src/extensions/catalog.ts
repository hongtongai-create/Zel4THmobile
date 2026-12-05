import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionManager } from "./index.js";
import type { ExtensionKind, HubEntry } from "./types.js";

/**
 * The list behind the board's Capability Store "discover" tab: it merges every
 * configured source (clawhub indexes, a skills directory, an MCP registry) into
 * one list and only shows items that can actually be installed. Nothing here
 * installs by itself — `store.ts` turns a chosen item into an approval request.
 */

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** `source:name` — the id the board sends back when the operator picks an item. */
export const CATALOG_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]{0,63}$/;

const CACHE_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MCP_PAGES = 3;

export type CatalogSourceKind = "clawhub" | "skills" | "mcp";

/** One catalog the store reads items from. */
export type CatalogSource = {
  id: string;
  kind: CatalogSourceKind;
  label: string;
  /** https URL, file: URL or local path returning the source document. */
  url: string;
};

export type CatalogItem = {
  id: string;
  name: string;
  kind: ExtensionKind;
  version: string | null;
  description: string;
  source: string;
  sourceLabel: string;
  /** Extra install hint (for example required environment variables). */
  note: string | null;
};

export type CatalogSourceStatus = {
  id: string;
  label: string;
  kind: CatalogSourceKind;
  count: number;
  error: string | null;
};

export type CatalogListing = {
  items: CatalogItem[];
  sources: CatalogSourceStatus[];
  fetchedAt: string;
};

/** What an approval request needs in order to install one chosen item. */
export type CatalogTarget = {
  name: string;
  kind: ExtensionKind;
  /** Registry index to read the entry from (clawhub-sourced items). */
  url?: string;
  /** SKILL.md body (skills-center items install without another download). */
  markdown?: string;
  /** Spawn command for MCP-registry items. */
  mcp?: { command: string; args?: string[]; env?: Record<string, string> };
};

type Locator =
  | { type: "entry"; entry: HubEntry; indexUrl: string }
  | { type: "skillDir"; listingUrl: string; name: string }
  | { type: "mcp"; name: string; command: string; args: string[] };

type SourceResult = {
  status: CatalogSourceStatus;
  items: CatalogItem[];
  locators: Map<string, Locator>;
};

type SkillNode = {
  name?: string;
  type?: string;
  size?: number;
  url?: string;
  html_url?: string;
  download_url?: string;
};

type McpRegistryPackage = {
  registryType?: string;
  identifier?: string;
  transport?: { type?: string };
  environmentVariables?: { name?: string; isRequired?: boolean }[];
};

type McpRegistryServer = {
  name?: string;
  description?: string;
  version?: string;
  packages?: McpRegistryPackage[];
};

async function readText(source: string): Promise<string> {
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, {
      headers: { accept: "application/json, text/plain, */*", "user-agent": "Zel4THmobile" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${source}`);
    return response.text();
  }
  if (/^file:/i.test(source)) return readFile(new URL(source), "utf8");
  return readFile(path.resolve(source), "utf8");
}

async function readJson(source: string): Promise<unknown> {
  const text = await readText(source);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${source} is not valid JSON`);
  }
}

/** Turns a registry name into a directory-safe install name, or null when nothing usable is left. */
export function catalogName(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[-.]{2,}/g, "-")
    .replace(/^[-._]+/, "")
    .replace(/[-._]+$/, "")
    .slice(0, 64)
    .replace(/[-._]+$/, "");
  return cleaned && NAME_PATTERN.test(cleaned) ? cleaned : null;
}

function describeMarkdown(raw: string): string {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(raw);
  if (frontmatter) {
    const line = /^description:\s*(.+)$/m.exec(frontmatter[1] ?? "");
    const value = (line?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
    if (value && !/^[|>][-+]?$/.test(value)) return value.slice(0, 400);
  }
  const heading = /^#\s+(.+)$/m.exec(raw);
  return heading?.[1]?.trim().slice(0, 400) ?? "";
}

/** `https://github.com/o/r/tree/ref/path` -> raw URL for that directory's SKILL.md. */
function rawSkillUrl(htmlUrl: unknown): string | null {
  if (typeof htmlUrl !== "string") return null;
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:tree|blob)\/([^/]+)\/(.+)$/.exec(htmlUrl);
  if (!match) return null;
  const rest = match[4].replace(/\/+$/, "").replace(/\/SKILL\.md$/i, "");
  return `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}/${rest}/SKILL.md`;
}

/** Only stdio packages can be spawned by the local MCP client, so remote-only servers are not listed. */
function pickPackage(packages: unknown): McpRegistryPackage | null {
  if (!Array.isArray(packages)) return null;
  const usable = packages.filter((candidate): candidate is McpRegistryPackage => {
    if (!candidate || typeof candidate !== "object") return false;
    const pkg = candidate as McpRegistryPackage;
    if (typeof pkg.identifier !== "string" || !pkg.identifier.trim()) return false;
    if ((pkg.transport?.type ?? "stdio") !== "stdio") return false;
    return pkg.registryType === "npm" || pkg.registryType === "pypi";
  });
  return usable[0] ?? null;
}

function normalizeFileKey(key: string): string {
  return path.posix.normalize(key.replace(/\\/g, "/"));
}

/** Listable only when installing it can actually complete. */
function entryInstallable(entry: HubEntry): boolean {
  if (!entry || typeof entry.name !== "string" || !NAME_PATTERN.test(entry.name)) return false;
  if (entry.kind === "mcp") return typeof entry.command === "string" && entry.command.trim().length > 0;
  const keys = Object.keys(entry.files ?? {});
  if (keys.length === 0) return false;
  return entry.kind !== "skill" || keys.some((key) => normalizeFileKey(key) === "SKILL.md");
}

export class CapabilityCatalog {
  private cache: { at: number; listing: CatalogListing } | null = null;
  private locators = new Map<string, Locator>();

  constructor(
    private readonly sources: CatalogSource[],
    private readonly manager: ExtensionManager,
    private readonly ttlMs = CACHE_TTL_MS,
  ) {}

  /** Source labels only, for the status line under the list. */
  get sourceNames(): string[] {
    return this.sources.map((source) => source.label);
  }

  /** Every installable item, cached for `ttlMs`; a failing source never throws. */
  async list(query = "", force = false): Promise<CatalogListing> {
    if (force || !this.cache || Date.now() - this.cache.at >= this.ttlMs) {
      this.cache = { at: Date.now(), listing: await this.fetchAll() };
    }
    const listing = this.cache.listing;
    const needle = query.trim().toLowerCase();
    if (!needle) return listing;
    const items = listing.items.filter((item) =>
      [item.name, item.description, item.kind, item.sourceLabel, item.note ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
    return { ...listing, items };
  }

  /** Resolves a board id into everything the approval request needs. */
  async resolve(id: string): Promise<{ item: CatalogItem; target: CatalogTarget } | null> {
    if (!this.cache) await this.list("", false);
    let locator = this.locators.get(id);
    if (!locator) {
      await this.list("", true);
      locator = this.locators.get(id);
    }
    if (!locator) return null;
    const item = this.cache?.listing.items.find((entry) => entry.id === id);
    if (!item) return null;

    if (locator.type === "entry") {
      return { item, target: { name: locator.entry.name, kind: locator.entry.kind, url: locator.indexUrl } };
    }
    if (locator.type === "mcp") {
      return { item, target: { name: locator.name, kind: "mcp", mcp: { command: locator.command, args: locator.args } } };
    }
    const markdown = await this.skillMarkdown(locator.listingUrl);
    if (!markdown) throw new Error(`อ่าน SKILL.md ของ "${locator.name}" ไม่ได้`);
    return { item, target: { name: locator.name, kind: "skill", markdown } };
  }

  private async fetchAll(): Promise<CatalogListing> {
    const results = await Promise.all(this.sources.map((source) => this.loadSource(source)));
    const items: CatalogItem[] = [];
    const locators = new Map<string, Locator>();
    const sources: CatalogSourceStatus[] = [];
    const seen = new Set<string>();

    for (const result of results) {
      sources.push(result.status);
      for (const item of result.items) {
        // One entry per kind+name: the first source wins, duplicates are hidden.
        const key = `${item.kind}:${item.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(item);
        const locator = result.locators.get(item.id);
        if (locator) locators.set(item.id, locator);
      }
    }

    const order: Record<ExtensionKind, number> = { skill: 0, plugin: 1, mcp: 2 };
    items.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
    this.locators = locators;
    return { items, sources, fetchedAt: new Date().toISOString() };
  }

  private async loadSource(source: CatalogSource): Promise<SourceResult> {
    const base = { id: source.id, label: source.label, kind: source.kind };
    try {
      if (source.kind === "clawhub") return await this.loadRegistry(source, base);
      if (source.kind === "skills") return await this.loadSkills(source, base);
      return await this.loadMcp(source, base);
    } catch (error) {
      return {
        status: { ...base, count: 0, error: (error as Error).message },
        items: [],
        locators: new Map(),
      };
    }
  }

  /** The clawhub-format index (the registry the Extension Manager already uses). */
  private async loadRegistry(
    source: CatalogSource,
    base: Omit<CatalogSourceStatus, "count" | "error">,
  ): Promise<SourceResult> {
    const index = (await readJson(source.url)) as { entries?: unknown };
    if (!index || !Array.isArray(index.entries)) {
      throw new Error(`${source.label} ไม่ใช่ clawhub index (ไม่มี "entries")`);
    }

    const items: CatalogItem[] = [];
    const locators = new Map<string, Locator>();
    for (const raw of index.entries) {
      const entry = raw as HubEntry;
      if (!entry || typeof entry !== "object" || !entryInstallable(entry)) continue;
      const id = `${source.id}:${entry.name}`;
      items.push({
        id,
        name: entry.name,
        kind: entry.kind,
        version: entry.version ?? null,
        description: entry.description ?? "",
        source: source.id,
        sourceLabel: source.label,
        note: null,
      });
      locators.set(id, { type: "entry", entry, indexUrl: source.url });
    }
    return { status: { ...base, count: items.length, error: null }, items, locators };
  }

  /** A directory listing of skill folders, each holding a SKILL.md (GitHub contents API by default). */
  private async loadSkills(
    source: CatalogSource,
    base: Omit<CatalogSourceStatus, "count" | "error">,
  ): Promise<SourceResult> {
    const listing = await readJson(source.url);
    if (!Array.isArray(listing)) throw new Error(`${source.label} ไม่ได้คืนรายการโฟลเดอร์`);

    const directories = (listing as SkillNode[]).filter(
      (node) => node && node.type === "dir" && typeof node.name === "string" && typeof node.url === "string",
    );
    const described = await Promise.all(
      directories.map(async (node) => ({ node, description: await this.skillDescription(node) })),
    );

    const items: CatalogItem[] = [];
    const locators = new Map<string, Locator>();
    for (const { node, description } of described) {
      const name = catalogName(node.name ?? "");
      if (!name || typeof node.url !== "string") continue;
      const id = `${source.id}:${name}`;
      items.push({
        id,
        name,
        kind: "skill",
        version: null,
        description: description || "สกิลจาก skills center",
        source: source.id,
        sourceLabel: source.label,
        note: null,
      });
      locators.set(id, { type: "skillDir", listingUrl: node.url, name });
    }
    return { status: { ...base, count: items.length, error: null }, items, locators };
  }

  /** The official MCP registry: only stdio npm/pypi packages can be spawned locally. */
  private async loadMcp(
    source: CatalogSource,
    base: Omit<CatalogSourceStatus, "count" | "error">,
  ): Promise<SourceResult> {
    const items: CatalogItem[] = [];
    const locators = new Map<string, Locator>();
    const seen = new Set<string>();

    for (const server of await this.readMcpServers(source)) {
      if (typeof server.name !== "string") continue;
      const name = catalogName(server.name);
      if (!name || seen.has(name)) continue;
      const pkg = pickPackage(server.packages);
      if (!pkg || !pkg.identifier) continue;

      const required = (pkg.environmentVariables ?? [])
        .filter((variable) => variable?.isRequired && typeof variable.name === "string")
        .map((variable) => variable.name as string);
      const command = pkg.registryType === "npm" ? "npx" : "uvx";
      const args = pkg.registryType === "npm" ? ["-y", pkg.identifier] : [pkg.identifier];
      const id = `${source.id}:${name}`;

      items.push({
        id,
        name,
        kind: "mcp",
        version: server.version ?? null,
        description: server.description ?? "",
        source: source.id,
        sourceLabel: source.label,
        note: required.length > 0 ? `ต้องใส่ ${required.join(", ")} ใน extensions/mcp.json` : null,
      });
      locators.set(id, { type: "mcp", name, command, args });
      seen.add(name);
    }
    return { status: { ...base, count: items.length, error: null }, items, locators };
  }

  /**
   * The registry lists hundreds of servers; the first page is mostly remote-only
   * servers that cannot be spawned, so a few pages are read to fill the list.
   */
  private async readMcpServers(source: CatalogSource): Promise<McpRegistryServer[]> {
    const servers: McpRegistryServer[] = [];
    let url = source.url;
    for (let page = 0; page < MCP_PAGES; page += 1) {
      const document = await readJson(url);
      const list = (document as { servers?: unknown } | null)?.servers;
      if (!Array.isArray(list)) throw new Error(`${source.label} ไม่ใช่ผลลัพธ์จาก MCP registry (ไม่มี "servers")`);
      for (const record of list as { server?: McpRegistryServer }[]) {
        if (record?.server) servers.push(record.server);
      }
      const cursor = (document as { metadata?: { nextCursor?: unknown } } | null)?.metadata?.nextCursor;
      if (typeof cursor !== "string" || !cursor) break;
      url = `${source.url}${source.url.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}`;
    }
    return servers;
  }

  /** Best effort: a skill without a readable description is still listed. */
  private async skillDescription(node: SkillNode): Promise<string> {
    try {
      const raw = rawSkillUrl(node.html_url);
      if (raw) {
        const description = describeMarkdown(await readText(raw));
        if (description) return description;
      }
      if (typeof node.url === "string") {
        const listing = await readJson(node.url);
        if (Array.isArray(listing)) {
          const skillFile = (listing as SkillNode[]).find((file) => file?.name === "SKILL.md");
          if (skillFile && typeof skillFile.download_url === "string") {
            return describeMarkdown(await readText(skillFile.download_url));
          }
        }
      }
    } catch {
      // A description is optional; installing is what matters.
    }
    return "";
  }

  /** Reads the SKILL.md of a skill folder, refusing anything unreasonably large. */
  private async skillMarkdown(listingUrl: string): Promise<string | null> {
    const listing = await readJson(listingUrl);
    if (!Array.isArray(listing)) throw new Error(`โฟลเดอร์สกิล ${listingUrl} ไม่ได้คืนรายการไฟล์`);
    const skillFile = (listing as SkillNode[]).find((node) => node?.name === "SKILL.md");
    if (!skillFile || typeof skillFile.download_url !== "string") return null;
    if (typeof skillFile.size === "number" && skillFile.size > MAX_SKILL_FILE_BYTES) {
      throw new Error("SKILL.md ใหญ่กว่า 512 KB");
    }
    const markdown = await readText(skillFile.download_url);
    if (Buffer.byteLength(markdown, "utf8") > MAX_SKILL_FILE_BYTES) throw new Error("SKILL.md ใหญ่กว่า 512 KB");
    return markdown;
  }
}
