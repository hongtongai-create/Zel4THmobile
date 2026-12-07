import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentRegistry } from "../agents.js";
import type { ApprovalQueue, ApprovalRequest } from "./approvals.js";
import { CATALOG_ID_PATTERN, CapabilityCatalog, type CatalogItem, type CatalogTarget } from "./catalog.js";
import { parseClawHubSkillLink, resolveClawHubSkill } from "./clawhub.js";
import { descriptionFromMarkdown, looksLikeMarkdown, nameFromMarkdown } from "./markdown.js";
import { cachedSkillLink, resolveSkillLink, skillLinkCandidates } from "./skill-link.js";
import type { ExtensionManager } from "./index.js";
import type { ExtensionKind, InstalledEntry } from "./types.js";

/**
 * The Capability Store: a read/write view over the Extension Manager that the
 * board can render without a model call. Everything here reflects real state
 * (installed folders, load diagnostics, the approval queue, the tool registry),
 * never a placeholder, so a card that says READY was actually checked.
 */

export type CapabilityStatus =
  | "NOT INSTALLED"
  | "WAITING APPROVAL"
  | "INSTALLING"
  | "NEED CONFIG"
  | "INSTALLED"
  | "READY"
  | "ERROR"
  | "DISABLED";

export type CapabilityAgent = {
  id: string;
  name: string;
  emoji: string;
  sprite: string | null;
  color: string;
  granted: boolean;
};

export type CapabilityCard = {
  /** `kind:name` for installed items, `waiting:name` for a queued install. */
  id: string;
  kind: ExtensionKind | "unknown";
  name: string;
  version: string | null;
  description: string;
  kindLabel: string;
  tools: string[];
  status: CapabilityStatus;
  detail: string;
  disabled: boolean;
  verifiedAt: string | null;
  agents: CapabilityAgent[];
};

export type CatalogEntry = {
  /** `source:name`; the board sends this back to install the exact item. */
  id: string;
  name: string;
  kind: ExtensionKind;
  version: string | null;
  description: string;
  /** Which source the item came from (clawhub index, skills center, MCP registry). */
  source: string;
  sourceLabel: string;
  /** Extra install hint, for example required environment variables. */
  note: string | null;
  installed: boolean;
};

export type ImportPreview = {
  ok: boolean;
  installable: boolean;
  source: "clawhub" | "registry" | "markdown" | "unsupported";
  kind: ExtensionKind | "unknown";
  name: string | null;
  version: string | null;
  description: string;
  detail: string;
  alreadyInstalled: boolean;
};

export type TestResult = { ok: boolean; message: string; status: CapabilityStatus };

const KIND_LABEL: Record<ExtensionKind | "unknown", string> = {
  skill: "สกิล · คำแนะนำ",
  plugin: "ปลั๊กอิน · เครื่องมือ",
  mcp: "MCP · เชื่อมต่อภายนอก",
  unknown: "ไม่ทราบประเภท",
};

const KIND_HELP: Record<ExtensionKind | "unknown", string> = {
  skill: "คำแนะนำการทำงานที่ agent อ่านแล้วทำตามเองเมื่อตรงกับงาน",
  plugin: "เพิ่มเครื่องมือใหม่ที่ agent เรียกใช้ได้",
  mcp: "เชื่อมต่อเครื่องมือหรือข้อมูลจากภายนอกผ่าน MCP",
  unknown: "ระบบยังตรวจประเภทไม่ได้",
};

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

type StoredState = { version: 1; verified: Record<string, string> };

function parseId(id: string): { kind: ExtensionKind | "unknown"; name: string } {
  const colon = id.indexOf(":");
  if (colon <= 0) throw new Error(`ไม่รู้จักรายการ "${id}"`);
  const rawKind = id.slice(0, colon);
  const kind: ExtensionKind | "unknown" =
    rawKind === "skill" || rawKind === "plugin" || rawKind === "mcp" ? rawKind : "unknown";
  return { kind, name: id.slice(colon + 1) };
}

export { nameFromMarkdown };

export type CapabilityStoreDeps = {
  manager: ExtensionManager;
  agents: AgentRegistry;
  approvals: ApprovalQueue | null;
  /** Merged skill/plugin/MCP sources the discover tab lists from. */
  catalog: CapabilityCatalog;
  /** Live tool names from the registry, for the READY check. */
  tools: () => string[];
  dataDir: string;
};

export class CapabilityStore {
  private readonly stateFile: string;
  private verified: Record<string, string> = {};
  private verifiedLoaded = false;
  private installing = new Set<string>();

  constructor(private readonly deps: CapabilityStoreDeps) {
    this.stateFile = path.join(deps.dataDir, "capabilities.json");
  }

  private async loadState(): Promise<void> {
    if (this.verifiedLoaded) return;
    this.verifiedLoaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.stateFile, "utf8")) as Partial<StoredState>;
      if (parsed && typeof parsed.verified === "object" && parsed.verified) {
        this.verified = Object.fromEntries(
          Object.entries(parsed.verified).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
      }
    } catch {
      this.verified = {};
    }
  }

  private async saveState(): Promise<void> {
    try {
      await mkdir(path.dirname(this.stateFile), { recursive: true });
      const state: StoredState = { version: 1, verified: this.verified };
      await writeFile(this.stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    } catch {
      // Verification is a convenience; a read-only data dir must not break the board.
    }
  }

  /** Marks an approved install as running so the card can show INSTALLING. */
  beginInstall(name: string): void {
    if (name) this.installing.add(name);
  }

  endInstall(name: string): void {
    this.installing.delete(name);
  }

  private async isInstalled(name: string, kind: ExtensionKind): Promise<boolean> {
    const installed = await this.deps.manager.installed();
    return installed.some((entry) => entry.name === name && entry.kind === kind);
  }

  /** The name an agent profile stores when this capability is granted. */
  private grantName(entry: InstalledEntry): string {
    if (entry.kind === "skill") {
      const skill = this.deps.manager.skillList.find(
        (item) => path.basename(item.dir) === entry.name || item.name === entry.name,
      );
      return skill?.name ?? entry.name;
    }
    if (entry.kind === "plugin") {
      const plugin = this.deps.manager.pluginList.find(
        (item) => path.basename(item.dir) === entry.name || item.name === entry.name,
      );
      return plugin?.name ?? entry.name;
    }
    return entry.name;
  }

  private description(entry: InstalledEntry): string {
    if (entry.kind === "skill") {
      const skill = this.deps.manager.skillList.find(
        (item) => path.basename(item.dir) === entry.name || item.name === entry.name,
      );
      if (skill?.description) return skill.description;
    }
    if (entry.kind === "plugin") {
      const plugin = this.deps.manager.pluginList.find(
        (item) => path.basename(item.dir) === entry.name || item.name === entry.name,
      );
      if (plugin?.description) return plugin.description;
    }
    return entry.description ?? "";
  }

  private toolsOf(entry: InstalledEntry): string[] {
    const summary = this.deps.manager.summary();
    if (entry.kind === "plugin") {
      const key = Object.keys(summary.pluginTools).find(
        (name) => name === entry.name || name === this.grantName(entry),
      );
      return key ? summary.pluginTools[key] ?? [] : [];
    }
    if (entry.kind === "mcp") {
      const runtime = this.deps.manager.mcpServerTools(entry.name);
      return runtime;
    }
    return [];
  }

  private agentCards(entry: InstalledEntry, agents: Awaited<ReturnType<AgentRegistry["list"]>>): CapabilityAgent[] {
    const grant = this.grantName(entry);
    const field = entry.kind === "skill" ? "skills" : entry.kind === "plugin" ? "plugins" : "mcp";
    return agents.map((agent) => {
      const selection = agent[field];
      return {
        id: agent.id,
        name: agent.name,
        emoji: agent.emoji,
        sprite: agent.sprite,
        color: agent.color,
        granted: selection === null || selection.includes(grant),
      };
    });
  }

  async cards(): Promise<CapabilityCard[]> {
    await this.loadState();
    const manager = this.deps.manager;
    const [installed, agents] = await Promise.all([manager.installed(), this.deps.agents.list()]);
    const summary = manager.summary();
    const diagnostics = manager.diagnostics();
    const pending = this.deps.approvals?.list() ?? [];
    const cards: CapabilityCard[] = [];

    for (const entry of installed) {
      const id = `${entry.kind}:${entry.name}`;
      const grant = this.grantName(entry);
      const issue = diagnostics.find(
        (item) => item.name === entry.name || item.name === grant,
      );
      const tools = this.toolsOf(entry);
      const disabled = !manager.enabled(grant) && !manager.enabled(entry.name);

      let status: CapabilityStatus = "INSTALLED";
      let detail = "ติดตั้งแล้ว — กดทดสอบเพื่อยืนยันว่า agent ใช้งานได้จริง";

      if (disabled) {
        status = "DISABLED";
        detail = "ปิดใช้งานอยู่ — agent จะไม่ได้รับสกิลหรือเครื่องมือนี้";
      } else if (this.installing.has(entry.name) || this.installing.has(grant)) {
        status = "INSTALLING";
        detail = "กำลังติดตั้งและโหลดใหม่…";
      } else if (issue?.status === "failed") {
        status = "ERROR";
        detail = `โหลดไม่สำเร็จ: ${issue.reason}`;
      } else if (entry.kind === "mcp" && !summary.mcp.includes(entry.name)) {
        status = "NEED CONFIG";
        detail = "เซิร์ฟเวอร์ MCP ยังไม่ทำงาน — ตรวจ command/args/env ใน extensions/mcp.json";
      } else if (entry.kind === "plugin" && tools.length === 0) {
        status = "ERROR";
        detail = issue?.reason ?? "ปลั๊กอินไม่ส่งเครื่องมือออกมา (ตรวจ entry ใน plugin.json)";
      } else if (entry.kind === "skill" && !manager.skillList.some((skill) => skill.name === grant)) {
        status = "ERROR";
        detail = "อ่าน SKILL.md ไม่ได้ หรือเนื้อหาว่าง";
      } else if (this.verified[id]) {
        status = "READY";
        detail = `ทดสอบผ่านเมื่อ ${new Date(this.verified[id]!).toLocaleString("th-TH")}`;
      }

      cards.push({
        id,
        kind: entry.kind,
        name: entry.name,
        version: entry.version,
        description: this.description(entry) || KIND_HELP[entry.kind],
        kindLabel: KIND_LABEL[entry.kind],
        tools,
        status,
        detail,
        disabled,
        verifiedAt: this.verified[id] ?? null,
        agents: this.agentCards(entry, agents),
      });
    }

    const seen = new Set(cards.map((card) => card.name));
    for (const request of pending) {
      if (request.action !== "install" || !request.name || seen.has(request.name)) continue;
      const kind =
        request.kind === "skill" || request.kind === "plugin" || request.kind === "mcp"
          ? request.kind
          : "unknown";
      cards.push({
        id: `waiting:${request.name}`,
        kind,
        name: request.name,
        version: null,
        description: KIND_HELP[kind],
        kindLabel: KIND_LABEL[kind],
        tools: [],
        status: "WAITING APPROVAL",
        detail: "รออนุมัติจากคุณ — ยังไม่มีอะไรถูกติดตั้งลงเครื่อง",
        disabled: false,
        verifiedAt: null,
        agents: [],
      });
    }

    return cards.sort((a, b) => a.status.localeCompare(b.status) || a.name.localeCompare(b.name));
  }

  /**
   * Every installable skill, plugin and MCP server from every configured source,
   * merged into one list, each with its real installed state. A source that
   * cannot be read is named in `error` while the other sources still show.
   */
  async catalog(query: string): Promise<{ entries: CatalogEntry[]; error: string | null }> {
    try {
      const [installed, listing] = await Promise.all([
        this.deps.manager.installed(),
        this.deps.catalog.list(query),
      ]);
      const failed = listing.sources.filter((source) => source.error);
      const unreadable = failed.map((source) => `${source.label} (${source.error})`).join("; ");
      // A source that fails is always named, so a short list is explained
      // instead of looking like the whole store only has a few items.
      const error =
        failed.length === 0
          ? null
          : listing.items.length === 0
            ? `โหลดแหล่งข้อมูลไม่ได้: ${unreadable}`
            : `อ่านแหล่งนี้ไม่ได้: ${unreadable} — แสดง ${listing.items.length} รายการจากแหล่งที่เหลือ`;
      return {
        entries: listing.items.map((item) => ({
          id: item.id,
          name: item.name,
          kind: item.kind,
          version: item.version,
          description: item.description,
          source: item.source,
          sourceLabel: item.sourceLabel,
          note: item.note,
          installed: installed.some((entry) => entry.name === item.name && entry.kind === item.kind),
        })),
        error,
      };
    } catch (error) {
      return { entries: [], error: (error as Error).message };
    }
  }

  /**
   * The catalog item behind a board id (`skills:pdf`), or behind a plain name the
   * discover list showed: the board sends the name, and it resolves to the same
   * material the operator saw on screen.
   */
  private async catalogItem(source: string): Promise<{ item: CatalogItem; target: CatalogTarget } | null> {
    if (CATALOG_ID_PATTERN.test(source)) return this.deps.catalog.resolve(source);
    if (!NAME_PATTERN.test(source)) return null;
    const listing = await this.deps.catalog.list("");
    const match = listing.items.find((item) => item.name === source);
    return match ? this.deps.catalog.resolve(match.id) : null;
  }

  /** One preview shape for anything the discover list offered. */
  private async previewOfCatalog(found: { item: CatalogItem; target: CatalogTarget }): Promise<ImportPreview> {
    const { item, target } = found;
    const installed = await this.isInstalled(target.name, target.kind);
    return {
      ok: true,
      installable: !installed,
      source: target.markdown ? "markdown" : "registry",
      kind: target.kind,
      name: target.name,
      version: item.version,
      description: item.description,
      detail: installed
        ? "ติดตั้งอยู่แล้ว — ถอนก่อนจึงจะติดตั้งซ้ำได้"
        : `ตรวจแล้ว: พร้อมติดตั้งจาก ${item.sourceLabel}${item.note ? ` (${item.note})` : ""}`,
      alreadyInstalled: installed,
    };
  }

  /** Detects what a pasted link or document is, before anything is changed. */
  async preview(rawSource: string): Promise<ImportPreview> {
    const source = rawSource.trim();
    const empty: ImportPreview = {
      ok: false,
      installable: false,
      source: "unsupported",
      kind: "unknown",
      name: null,
      version: null,
      description: "",
      detail: "วางลิงก์หรือ SKILL.md ก่อน",
      alreadyInstalled: false,
    };
    if (!source) return empty;

    const link = parseClawHubSkillLink(source);
    if (link) {
      try {
        const entry = await resolveClawHubSkill(source);
        const installed = (await this.deps.manager.installed()).some(
          (item) => item.name === entry.name && item.kind === "skill",
        );
        return {
          ok: true,
          installable: !installed,
          source: "clawhub",
          kind: "skill",
          name: entry.name,
          version: entry.version ?? null,
          description: entry.description ?? "",
          detail: installed
            ? "สกิลนี้ติดตั้งอยู่แล้ว — ถอนก่อนจึงจะติดตั้งซ้ำได้"
            : "ตรวจแล้ว: ลิงก์ ClawHub ถูกต้อง ผ่านการสแกนความปลอดภัย และ checksum ตรงทุกไฟล์",
          alreadyInstalled: installed,
        };
      } catch (error) {
        return {
          ...empty,
          source: "clawhub",
          name: link.slug,
          detail: `ยังติดตั้งไม่ได้: ${(error as Error).message}`,
        };
      }
    }

    if (/\.(zip|gz|tgz)$/i.test(source) || /\.(zip|gz|tgz)\?/i.test(source)) {
      return {
        ...empty,
        detail: "ยังไม่รองรับไฟล์ ZIP/TAR — ระบบไม่แตกแพ็กเกจที่มาพร้อมสคริปต์ติดตั้ง ใช้ลิงก์ SKILL.md แทน",
      };
    }

    // A GitHub/.md link is read as SKILL.md text, so nothing but markdown is
    // installed and the operator approves exactly the content that was shown.
    if (skillLinkCandidates(source)) {
      try {
        const link = await resolveSkillLink(source);
        const installed = (await this.deps.manager.installed()).some(
          (item) => item.name === link.name && item.kind === "skill",
        );
        return {
          ok: true,
          installable: !installed,
          source: "markdown",
          kind: "skill",
          name: link.name,
          version: null,
          description: link.description,
          detail: installed
            ? "สกิลนี้ติดตั้งอยู่แล้ว — ถอนก่อนจึงจะติดตั้งซ้ำได้"
            : `ตรวจแล้ว: อ่าน SKILL.md จากลิงก์ได้ (${Buffer.byteLength(link.markdown, "utf8")} ไบต์) — สคริปต์ในรีโปจะไม่ถูกติดตั้งหรือรัน`,
          alreadyInstalled: installed,
        };
      } catch (error) {
        return { ...empty, detail: `ยังติดตั้งไม่ได้: ${(error as Error).message}` };
      }
    }

    if (/^(https?|git):\/\//i.test(source)) {
      return {
        ...empty,
        detail:
          "ลิงก์นี้ยังไม่รองรับ — ใช้ลิงก์ GitHub ที่มี SKILL.md (repo, โฟลเดอร์ หรือไฟล์), ลิงก์ไฟล์ .md, ลิงก์ ClawHub หรือวางเนื้อหา SKILL.md",
      };
    }

    if (CATALOG_ID_PATTERN.test(source)) {
      const fromCatalog = await this.catalogItem(source).catch(() => null);
      if (fromCatalog) return this.previewOfCatalog(fromCatalog);
    }

    if (looksLikeMarkdown(source)) {
      const name = nameFromMarkdown(source);
      const installed = name
        ? (await this.deps.manager.installed()).some((item) => item.name === name && item.kind === "skill")
        : false;
      return {
        ok: Boolean(name),
        installable: Boolean(name) && !installed,
        source: name ? "markdown" : "unsupported",
        kind: name ? "skill" : "unknown",
        name,
        version: null,
        description: descriptionFromMarkdown(source),
        detail: !name
          ? "อ่านชื่อสกิลไม่ได้ — ใส่ name: ใน frontmatter หรือขึ้นต้นด้วย # ชื่อสกิล"
          : installed
            ? "มีสกิลชื่อนี้อยู่แล้ว — ถอนก่อนจึงจะติดตั้งซ้ำได้"
            : "ตรวจแล้ว: เนื้อหา SKILL.md พร้อมติดตั้ง (ไม่ต้องต่อเน็ต)",
        alreadyInstalled: installed,
      };
    }

    if (NAME_PATTERN.test(source)) {
      try {
        const entry = await this.deps.manager.hub.find(source);
        const installed = (await this.deps.manager.installed()).some(
          (item) => item.name === entry.name && item.kind === entry.kind,
        );
        return {
          ok: true,
          installable: !installed,
          source: "registry",
          kind: entry.kind,
          name: entry.name,
          version: entry.version ?? null,
          description: entry.description ?? "",
          detail: installed
            ? "ติดตั้งอยู่แล้ว — ถอนก่อนจึงจะติดตั้งซ้ำได้"
            : `พบใน registry: ${KIND_LABEL[entry.kind]}`,
          alreadyInstalled: installed,
        };
      } catch (error) {
        // The name may come from the skills center or the MCP registry instead.
        const fromCatalog = await this.catalogItem(source).catch(() => null);
        if (fromCatalog) return this.previewOfCatalog(fromCatalog);
        return { ...empty, source: "registry", name: source, detail: (error as Error).message };
      }
    }

    return {
      ...empty,
      detail:
        "ยังไม่รู้จักรูปแบบนี้ — รองรับลิงก์ ClawHub, ชื่อใน registry และเนื้อหา SKILL.md",
    };
  }

  /** Queues an install for operator approval; nothing touches the disk before that. */
  async install(rawSource: string): Promise<{ preview: ImportPreview; request: ApprovalRequest }> {
    const source = rawSource.trim();
    const preview = await this.preview(source);
    if (!preview.ok || !preview.installable || !preview.name) {
      throw new Error(preview.detail || "รูปแบบนี้ยังติดตั้งไม่ได้");
    }
    const approvals = this.deps.approvals;
    if (!approvals) throw new Error("ระบบอนุมัติไม่พร้อมใช้งาน");

    // An item picked from the discover list carries its own install material, so
    // the approval installs exactly what the operator saw — no re-lookup by name.
    const found = await this.catalogItem(source);
    const target = found?.target ?? null;
    let payload = target?.markdown;
    if (!payload && preview.source === "markdown") {
      // Pasted text installs as is; a link installs the SKILL.md fetched at
      // preview time, so the approved bytes are the ones the operator saw.
      payload = looksLikeMarkdown(source)
        ? source
        : (cachedSkillLink(source)?.markdown ?? (await resolveSkillLink(source)).markdown);
    }
    const request = approvals.request({
      action: "install",
      name: preview.name,
      kind: preview.kind,
      url: target?.url ?? (preview.source === "clawhub" ? source : undefined),
      payload,
      mcp: target?.mcp,
      sessionId: "board:operator",
    });
    return { preview, request };
  }

  /** Uninstall also needs approval, because it deletes files on this machine. */
  async remove(id: string): Promise<ApprovalRequest> {
    const { kind, name } = parseId(id);
    const installed = await this.deps.manager.installed();
    const entry = installed.find(
      (item) => item.name === name && (kind === "unknown" || item.kind === kind),
    );
    if (!entry) throw new Error(`ไม่พบ "${name}" ที่ติดตั้งอยู่`);
    const approvals = this.deps.approvals;
    if (!approvals) throw new Error("ระบบอนุมัติไม่พร้อมใช้งาน");
    return approvals.request({
      action: "remove",
      name: entry.name,
      kind: entry.kind,
      sessionId: "board:operator",
    });
  }

  /**
   * Drops a removed capability from explicit agent allowlists so the board does
   * not keep showing a grant that can never load. "All installed" stays as is.
   */
  async pruneGrants(name: string): Promise<void> {
    const agents = await this.deps.agents.list();
    for (const agent of agents) {
      for (const field of ["skills", "plugins", "mcp"] as const) {
        const selection = agent[field];
        if (Array.isArray(selection) && selection.includes(name)) {
          await this.deps.agents.update(agent.id, {
            [field]: selection.filter((item) => item !== name),
          });
        }
      }
    }
  }

  /**
   * Grants or revokes one capability for one agent. Other agents are untouched:
   * "all installed" becomes an explicit list of everything else.
   */
  async assign(id: string, agentId: string, granted: boolean): Promise<string> {
    const { kind, name } = parseId(id);
    const installed = await this.deps.manager.installed();
    const entry = installed.find(
      (item) => item.name === name && (kind === "unknown" || item.kind === kind),
    );
    if (!entry) throw new Error(`ไม่พบ "${name}" ที่ติดตั้งอยู่`);
    const agent = await this.deps.agents.get(agentId);
    if (!agent) throw new Error("ไม่พบ agent นี้");
    const field = entry.kind === "skill" ? "skills" : entry.kind === "plugin" ? "plugins" : "mcp";
    const grant = this.grantName(entry);
    const current = agent[field] as string[] | null;

    let next: string[];
    if (granted) {
      if (current === null) return `${agent.name} ใช้ ${entry.name} อยู่แล้ว`;
      next = [...new Set([...current, grant])];
    } else if (current === null) {
      const siblings = installed
        .filter((item) => item.kind === entry.kind)
        .map((item) => this.grantName(item))
        .filter((item) => item !== grant);
      next = [...new Set(siblings)];
    } else {
      next = current.filter((item) => item !== grant);
    }

    await this.deps.agents.update(agentId, { [field]: next });
    return granted
      ? `ให้ ${agent.name} ใช้ ${entry.name} แล้ว`
      : `ถอน ${entry.name} ออกจาก ${agent.name} แล้ว`;
  }

  /** Enables or disables a capability for every agent at once. */
  async toggle(id: string, enabled: boolean): Promise<string> {
    const { name } = parseId(id);
    const installed = await this.deps.manager.installed();
    const entry = installed.find((item) => item.name === name);
    if (!entry) throw new Error(`ไม่พบ "${name}" ที่ติดตั้งอยู่`);
    const grant = this.grantName(entry);
    const manager = this.deps.manager;
    const next = new Set(manager.disabledNames());
    if (enabled) {
      next.delete(grant);
      next.delete(entry.name);
    } else {
      next.add(grant);
    }
    await manager.setDisabled([...next]);
    return enabled ? `เปิดใช้งาน ${entry.name} แล้ว` : `ปิดใช้งาน ${entry.name} แล้ว`;
  }

  /**
   * Checks a capability against the running system. A pass here is what turns
   * INSTALLED into READY, and it is only recorded when the check really ran.
   */
  async test(id: string, agentId?: string): Promise<TestResult> {
    await this.loadState();
    const { kind, name } = parseId(id);
    const installed = await this.deps.manager.installed();
    const entry = installed.find(
      (item) => item.name === name && (kind === "unknown" || item.kind === kind),
    );
    if (!entry) {
      return { ok: false, status: "ERROR", message: `ไม่พบ "${name}" ที่ติดตั้งอยู่` };
    }
    const manager = this.deps.manager;
    const grant = this.grantName(entry);
    if (!manager.enabled(grant) && !manager.enabled(entry.name)) {
      return { ok: false, status: "DISABLED", message: "ปิดใช้งานอยู่ — เปิดก่อนแล้วทดสอบอีกครั้ง" };
    }
    const agent = agentId ? await this.deps.agents.get(agentId) : null;
    if (agentId && !agent) {
      return { ok: false, status: "ERROR", message: "ไม่พบ agent นี้" };
    }

    const fail = (message: string, status: CapabilityStatus = "ERROR"): TestResult => ({
      ok: false,
      status,
      message,
    });

    if (entry.kind === "skill") {
      const skill = manager.skillList.find(
        (item) => path.basename(item.dir) === entry.name || item.name === entry.name,
      );
      if (!skill) return fail("อ่าน SKILL.md ไม่ได้ หรือเนื้อหาว่าง");
      if (agent && agent.skills !== null && !agent.skills.includes(skill.name)) {
        return fail(`${agent.name} ยังไม่ได้รับสกิลนี้ — กดปุ่ม agent เพื่อมอบหมายก่อน`);
      }
      const prompt = manager
        .promptSections(agent ? { skills: agent.skills, plugins: agent.plugins } : null)
        .join("\n");
      if (agent && !prompt.includes(`## Skill: ${skill.name}`)) {
        return fail(`สกิลยังไม่ถูกใส่ใน prompt ของ ${agent.name}`);
      }
      const evidence = agent
        ? `โหลดแล้ว (${skill.body.length} ตัวอักษร) และอยู่ใน prompt ของ ${agent.name}`
        : `โหลดแล้ว (${skill.body.length} ตัวอักษร) — agent ทุกตัวที่ได้รับสิทธิ์จะอ่านสกิลนี้`;
      this.verified[`${entry.kind}:${entry.name}`] = new Date().toISOString();
      await this.saveState();
      return { ok: true, status: "READY", message: evidence };
    }

    if (entry.kind === "plugin") {
      const tools = this.toolsOf(entry);
      if (tools.length === 0) {
        const issue = manager
          .diagnostics()
          .find((item) => item.name === entry.name || item.name === grant);
        return fail(issue?.reason ?? "ปลั๊กอินไม่ส่งเครื่องมือออกมา");
      }
      if (agent) {
        if (agent.plugins !== null && !agent.plugins.includes(grant)) {
          return fail(`${agent.name} ยังไม่ได้รับปลั๊กอินนี้ — กดปุ่ม agent เพื่อมอบหมายก่อน`);
        }
        const blocked = new Set(agent.denyTools);
        const usable = tools.filter((tool) => !blocked.has(tool));
        if (usable.length === 0) {
          return fail(`${agent.name} ปิดเครื่องมือของปลั๊กอินนี้ไว้ทั้งหมด (denyTools)`);
        }
      }
      const registered = new Set(this.deps.tools());
      const missing = tools.filter((tool) => !registered.has(tool));
      if (missing.length > 0) {
        return fail(`เครื่องมือยังไม่ถูกโหลดเข้าระบบ: ${missing.join(", ")}`);
      }
      this.verified[`${entry.kind}:${entry.name}`] = new Date().toISOString();
      await this.saveState();
      return {
        ok: true,
        status: "READY",
        message: `พร้อมใช้ ${tools.length} เครื่องมือ: ${tools.join(", ")}${agent ? ` · ${agent.name} เรียกได้` : ""}`,
      };
    }

    if (entry.kind === "mcp") {
      if (!manager.summary().mcp.includes(entry.name)) {
        return fail("เซิร์ฟเวอร์ MCP ยังไม่ทำงาน — ตรวจ command/args/env ใน extensions/mcp.json", "NEED CONFIG");
      }
      const tools = this.toolsOf(entry);
      if (tools.length === 0) return fail("เซิร์ฟเวอร์ MCP ต่อได้แต่ไม่ส่งเครื่องมือออกมา");
      if (agent && agent.mcp !== null && !agent.mcp.includes(entry.name)) {
        return fail(`${agent.name} ยังไม่ได้รับ MCP นี้`);
      }
      this.verified[`${entry.kind}:${entry.name}`] = new Date().toISOString();
      await this.saveState();
      return { ok: true, status: "READY", message: `พร้อมใช้ ${tools.length} เครื่องมือผ่าน MCP` };
    }

    return fail("ประเภทนี้ยังทดสอบไม่ได้");
  }
}
