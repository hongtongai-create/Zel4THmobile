import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Config } from "../config.js";
import type { Logger } from "../log.js";
import type { Tool, ToolRegistry } from "../tools/index.js";
import type { ApprovalAction } from "./approvals.js";
import { HubClient, describeEntry } from "./hub.js";
import { loadMcpConfig, startMcpServers, type McpRuntime } from "./mcp.js";
import { loadPlugins } from "./plugins.js";
import { loadSkills } from "./skills.js";
import type { ExtensionDiagnostic, InstalledEntry, LoadedPlugin, Skill } from "./types.js";

export type ExtensionSummary = {
  skills: string[];
  plugins: string[];
  mcp: string[];
  registry: string | null;
  /** Tool names each plugin contributes, so the board can offer per-tool rules. */
  pluginTools: Record<string, string[]>;
};

/**
 * Owns everything the agent can grow into: markdown skills, JS plugins and
 * MCP servers. `reload()` re-reads them from disk, so an install takes effect
 * without restarting the gateway.
 */
export class ExtensionManager {
  private skills: Skill[] = [];
  private plugins: LoadedPlugin[] = [];
  private mcp: McpRuntime[] = [];
  private owned = new Set<string>();
  /** Tool instances we registered, so we never unregister someone else's tool. */
  private registered = new Map<string, Tool>();
  private registry: ToolRegistry | null = null;
  private pluginDiagnostics: ExtensionDiagnostic[] = [];
  private toolDiagnostics: ExtensionDiagnostic[] = [];
  private readonly allowOverride: boolean;
  /** Operator-switched-off capabilities, by name; persisted under dataDir. */
  private disabled = new Set<string>();
  private disabledLoaded = false;
  private readonly stateFile: string;

  readonly hub: HubClient;
  readonly dir: string;

  constructor(
    config: Config,
    private readonly log: Logger,
  ) {
    this.dir = config.extensionsDir;
    this.hub = new HubClient(config.clawhubUrl, config.extensionsDir, log);
    this.allowOverride = config.allowToolOverride;
    this.stateFile = path.join(config.dataDir, "extensions-state.json");
  }

  get skillList(): Skill[] {
    return this.skills;
  }

  get pluginList(): LoadedPlugin[] {
    return this.plugins;
  }

  async init(): Promise<void> {
    await this.loadDisabled();
    this.skills = await loadSkills(path.join(this.dir, "skills"));
    const loaded = await loadPlugins(path.join(this.dir, "plugins"), this.log);
    this.plugins = loaded.plugins;
    this.pluginDiagnostics = loaded.diagnostics;
    this.toolDiagnostics = [];

    const servers = await loadMcpConfig(path.join(this.dir, "mcp.json"));
    this.mcp = await startMcpServers(servers, this.log);

    this.log.info(
      `extensions: ${this.skills.length} skill(s), ${this.plugins.length} plugin(s), ${this.mcp.length} mcp server(s)`,
    );
  }

  private async loadDisabled(): Promise<void> {
    if (this.disabledLoaded) return;
    this.disabledLoaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.stateFile, "utf8")) as { disabled?: unknown };
      if (Array.isArray(parsed.disabled)) {
        this.disabled = new Set(parsed.disabled.filter((item): item is string => typeof item === "string"));
      }
    } catch {
      this.disabled = new Set();
    }
  }

  /** True unless the operator switched this capability off on the board. */
  enabled(name: string): boolean {
    return !this.disabled.has(name);
  }

  disabledNames(): string[] {
    return [...this.disabled];
  }

  /** Switches capabilities off or on, persists the choice and re-registers tools. */
  async setDisabled(names: string[]): Promise<void> {
    this.disabledLoaded = true;
    this.disabled = new Set(
      names.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim()),
    );
    try {
      await mkdir(path.dirname(this.stateFile), { recursive: true });
      await writeFile(
        this.stateFile,
        `${JSON.stringify({ version: 1, disabled: [...this.disabled] }, null, 2)}\n`,
        "utf8",
      );
    } catch (error) {
      this.log.warn(`could not persist the disabled capability list: ${(error as Error).message}`);
    }
    this.refresh();
  }

  /** Tool names a running MCP server contributes, or [] when it is not up. */
  mcpServerTools(name: string): string[] {
    const runtime = this.mcp.find((entry) => entry.name === name);
    return runtime ? runtime.tools.map((tool) => tool.name) : [];
  }

  /** Re-registers extension tools after a capability was switched on or off. */
  refresh(): void {
    if (this.registry) this.register(this.registry);
  }

  summary(): ExtensionSummary {
    return {
      skills: this.skills.filter((skill) => this.enabled(skill.name)).map((skill) => skill.name),
      plugins: this.plugins.filter((plugin) => this.enabled(plugin.name)).map((plugin) => plugin.name),
      mcp: this.mcp.filter((runtime) => this.enabled(runtime.name)).map((runtime) => runtime.name),
      registry: this.hub.registryUrl,
      pluginTools: Object.fromEntries(
        this.plugins
          .filter((plugin) => this.enabled(plugin.name))
          .map((plugin) => [plugin.name, plugin.tools.map((tool) => tool.name)]),
      ),
    };
  }

  /** Tool names this manager registered (plugins + MCP), so a caller can hide some. */
  ownedToolNames(): Set<string> {
    return new Set(this.owned);
  }

  /**
   * Extension tools an agent profile may not use. An empty set means "no
   * filtering": the profile allows everything it has installed.
   */
  blockedTools(selection: {
    plugins: string[] | null;
    mcp: string[] | null;
    /** Named extension tools this caller may never invoke, whatever else it allows. */
    denyTools?: string[] | null;
  }): Set<string> {
    const blocked = new Set<string>();
    for (const name of selection.denyTools ?? []) if (this.owned.has(name)) blocked.add(name);
    if (selection.plugins === null && selection.mcp === null) return blocked;

    const allowed = new Set<string>();
    for (const plugin of this.plugins) {
      if (selection.plugins === null || selection.plugins.includes(plugin.name)) {
        for (const tool of plugin.tools) allowed.add(tool.name);
      }
    }
    for (const runtime of this.mcp) {
      if (selection.mcp === null || selection.mcp.includes(runtime.name)) {
        for (const tool of runtime.tools) allowed.add(tool.name);
      }
    }
    for (const name of this.owned) if (!allowed.has(name)) blocked.add(name);
    return blocked;
  }

  /** Skill bodies and plugin prompts, rendered into the system prompt. */
  promptSections(selection?: { skills: string[] | null; plugins: string[] | null } | null): string[] {
    const sections: string[] = [];
    const skills = this.skills.filter(
      (skill) =>
        this.enabled(skill.name) &&
        (!selection || selection.skills === null || selection.skills.includes(skill.name)),
    );
    if (skills.length > 0) {
      sections.push(
        "Skills (automatically select the relevant authorized skill for each request, without waiting for the operator to name it; follow the instructions within your tool permissions):",
        ...skills.map((skill) => `## Skill: ${skill.name}\nWhen relevant: ${skill.description}\n${skill.body}`),
      );
    }
    for (const plugin of this.plugins) {
      if (!plugin.prompt || !this.enabled(plugin.name)) continue;
      if (selection && selection.plugins !== null && !selection.plugins.includes(plugin.name)) continue;
      sections.push(`## Plugin: ${plugin.name}\n${plugin.prompt}`);
    }
    return sections;
  }

  /** Extra tools contributed by plugins and MCP servers. */
  extensionTools() {
    return [
      ...this.plugins.filter((plugin) => this.enabled(plugin.name)).flatMap((plugin) => plugin.tools),
      ...this.mcp.filter((runtime) => this.enabled(runtime.name)).flatMap((runtime) => runtime.tools),
    ];
  }

  /**
   * Read-only report of every extension directory plus any tool that was
   * refused because its name collides with an existing tool.
   */
  diagnostics(): ExtensionDiagnostic[] {
    return [...this.pluginDiagnostics, ...this.toolDiagnostics];
  }

  formatDiagnostics(): string {
    const lines = this.diagnostics().map((entry) => {
      const tools = entry.tools.length > 0 ? ` [${entry.tools.join(", ")}]` : "";
      return `${entry.status.padEnd(7)} ${entry.kind}:${entry.name}${tools} - ${entry.reason}`;
    });
    return lines.length > 0 ? lines.join("\n") : "no extension directories found";
  }

  register(registry: ToolRegistry): void {
    this.registry = registry;
    // Only remove what we put there: a built-in tool may share the name.
    for (const [name, tool] of this.registered) {
      if (registry.get(name) === tool) registry.unregister(name);
    }
    this.registered.clear();
    this.owned.clear();
    this.toolDiagnostics = [];

    for (const tool of this.extensionTools()) {
      const taken = registry.names().includes(tool.name) && !this.owned.has(tool.name);
      if (taken && !this.allowOverride) {
        const kind = this.plugins.some((plugin) => plugin.tools.includes(tool)) ? "plugin" : "mcp";
        this.log.warn(
          `extension tool "${tool.name}" conflicts with an existing tool, skipped (set EXTENSIONS_ALLOW_TOOL_OVERRIDE=1 to allow)`,
        );
        this.toolDiagnostics.push({
          kind,
          name: tool.name,
          status: "skipped",
          reason: "name conflicts with an existing tool",
          tools: [tool.name],
          entry: null,
        });
        continue;
      }
      if (taken) this.log.warn(`extension tool "${tool.name}" overrides an existing tool (allowed by config)`);
      registry.register(tool, "extension");
      this.owned.add(tool.name);
      this.registered.set(tool.name, tool);
    }
  }

  /** Runs an operator-approved extension change. Only the gateway calls this. */
  async applyApproved(input: {
    action: ApprovalAction;
    name: string;
    url?: string;
    /** Pasted SKILL.md body; installs a skill without any network access. */
    payload?: string;
    /** Spawn command for an MCP server picked from the MCP registry. */
    mcp?: { command: string; args?: string[]; env?: Record<string, string> };
  }): Promise<string> {
    if (input.action === "reload") {
      const summary = await this.reload();
      return `รีโหลด extension แล้ว\n${this.formatSummary(summary)}`;
    }
    if (input.action === "install") {
      if (!input.name) throw new Error("install needs a name");
      const installed = input.mcp
        ? await this.hub.install({
            name: input.name,
            kind: "mcp",
            command: input.mcp.command,
            args: input.mcp.args,
            env: input.mcp.env,
          })
        : input.payload
          ? await this.hub.installSkillMarkdown(input.name, input.payload)
          : await this.hub.installByName(input.name, input.url);
      const summary = await this.reload();
      return `ติดตั้ง ${installed.kind} "${installed.name}" แล้ว\n${this.formatSummary(summary)}`;
    }
    if (!input.name) throw new Error("remove needs a name");
    const kind = await this.hub.remove(input.name);
    const summary = await this.reload();
    return `ถอน ${kind} "${input.name}" แล้ว\n${this.formatSummary(summary)}`;
  }

  /** Re-reads skills, plugins and MCP servers, then re-registers their tools. */
  async reload(): Promise<ExtensionSummary> {
    for (const runtime of this.mcp) await runtime.client.close().catch(() => undefined);
    this.mcp = [];
    this.skills = [];
    this.plugins = [];
    await this.init();
    if (this.registry) this.register(this.registry);
    return this.summary();
  }

  async installed(): Promise<InstalledEntry[]> {
    return this.hub.installed();
  }

  async close(): Promise<void> {
    for (const runtime of this.mcp) await runtime.client.close().catch(() => undefined);
    this.mcp = [];
  }

  formatSummary(summary: ExtensionSummary): string {
    const line = (label: string, items: string[]) => `${label}: ${items.length > 0 ? items.join(", ") : "none"}`;
    return [
      line("skills", summary.skills),
      line("plugins", summary.plugins),
      line("mcp", summary.mcp),
      `registry: ${summary.registry ?? "not configured"}`,
    ].join("\n");
  }

  formatEntries(entries: InstalledEntry[] | { name: string; kind: string; version?: string | null; description?: string | null }[]): string {
    if (entries.length === 0) return "nothing installed";
    return entries
      .map((entry) => describeEntry({ name: entry.name, kind: entry.kind as "skill" | "plugin" | "mcp", version: entry.version ?? undefined, description: entry.description ?? undefined }))
      .join("\n");
  }
}
