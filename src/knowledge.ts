import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * The office knowledge base: one folder of notes every agent may read
 * (`shared/`) and one private folder per agent (`me/`), so several characters
 * can work side by side without sharing their working notes.
 */
const MAX_NOTE_CHARS = 200_000;
const MAX_INDEX_NOTES = 80;
const MAX_DEPTH = 3;

export type NoteScope = "shared" | "me";

export type NoteRef = {
  scope: NoteScope;
  /** Path relative to the scope folder, always ending in `.md`. */
  name: string;
  /** What the agent types: `shared/b-mem.md` or `me/lessons.md`. */
  path: string;
};

export type NoteInfo = NoteRef & {
  title: string;
  chars: number;
};

/** Only the main agent (and the plain CLI, which has no character) writes shared notes. */
const SHARED_WRITERS = new Set(["main"]);

function sanitizeAgent(agentId: string | null): string {
  const cleaned = (agentId ?? "main").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return cleaned || "main";
}

function firstLine(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.replace(/^#+\s*/, "").trim();
    if (!trimmed || trimmed.startsWith("---")) continue;
    // Banners made only of =, -, * or # are decoration, not a title.
    if (/^[=\-*_#\s]{3,}$/.test(trimmed)) continue;
    return trimmed.slice(0, 160);
  }
  return "";
}

/** `shared/b-mem` and `Me\\lessons.md` both parse; anything escaping the folder never does. */
export function parseNotePath(raw: string): NoteRef {
  const text = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  const slash = text.indexOf("/");
  const scope = (slash === -1 ? "" : text.slice(0, slash)).toLowerCase();
  if (scope !== "shared" && scope !== "me") {
    throw new Error(
      `Note paths start with "shared/" (the whole office) or "me/" (your own notes), got "${raw}".`,
    );
  }
  if (scope === "shared" && text.length - slash - 1 === 0) {
    throw new Error("Give a note name after the folder, for example shared/b-mem.md");
  }
  let name = slash === -1 ? "" : text.slice(slash + 1);
  name = name.replace(/^\/+/, "");
  if (!name) throw new Error("Give a note name, for example me/lessons.md");
  const segments = name.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Note paths cannot be empty or contain "." / "..": "${raw}"`);
  }
  if (segments.some((segment) => segment.startsWith("."))) {
    throw new Error(`Note names cannot start with a dot: "${raw}"`);
  }
  if (!/\.md$/i.test(name)) name = `${name}.md`;
  if (name.length > 160) throw new Error("Note names are limited to 160 characters.");
  return { scope, name, path: `${scope}/${name}` };
}

export class KnowledgeVault {
  constructor(private readonly root: string) {}

  private scopeDir(scope: NoteScope, agentId: string | null): string {
    return scope === "shared"
      ? path.join(this.root, "shared")
      : path.join(this.root, "agents", sanitizeAgent(agentId));
  }

  private resolve(ref: NoteRef, agentId: string | null): string {
    const dir = this.scopeDir(ref.scope, agentId);
    const file = path.resolve(dir, ref.name);
    if (file !== dir && !file.startsWith(`${dir}${path.sep}`)) {
      throw new Error("That note is outside your knowledge folder.");
    }
    return file;
  }

  private async walk(dir: string, depth = 0): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const files: string[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) files.push(...(await this.walk(next, depth + 1)));
        continue;
      }
      if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(next);
    }
    return files;
  }

  private async describe(
    ref: NoteRef,
    file: string,
    dir: string,
  ): Promise<NoteInfo> {
    const info = await stat(file);
    const raw = await readFile(file, "utf8");
    return {
      ...ref,
      title: firstLine(raw) || path.basename(file, ".md"),
      chars: info.size,
      name: path.relative(dir, file).split(path.sep).join("/"),
      path: `${ref.scope}/${path.relative(dir, file).split(path.sep).join("/")}`,
    };
  }

  /** Every note this agent may read, shared first then its own. */
  async list(agentId: string | null): Promise<NoteInfo[]> {
    const notes: NoteInfo[] = [];
    for (const scope of ["shared", "me"] as const) {
      const dir = this.scopeDir(scope, agentId);
      for (const file of await this.walk(dir)) {
        const name = path.relative(dir, file).split(path.sep).join("/");
        if (!name || name.endsWith(".md") === false) continue;
        notes.push(await this.describe({ scope, name, path: `${scope}/${name}` }, file, dir));
      }
    }
    return notes;
  }

  /**
   * The list the system prompt carries: names and one-line titles only, so a
   * large business vault never eats the context window.
   */
  indexSync(agentId: string | null): string[] {
    const lines: string[] = [];
    for (const scope of ["shared", "me"] as const) {
      const dir = this.scopeDir(scope, agentId);
      let files: string[] = [];
      try {
        files = this.collectSync(dir, 0);
      } catch {
        files = [];
      }
      for (const file of files) {
        const name = path.relative(dir, file).split(path.sep).join("/");
        let title = "";
        let chars = 0;
        try {
          title = firstLine(readFileSync(file, "utf8"));
          chars = statSync(file).size;
        } catch {
          continue;
        }
        lines.push(`${scope}/${name} — ${title || name} (${chars} B)`);
        if (lines.length >= MAX_INDEX_NOTES) return lines;
      }
    }
    return lines;
  }

  private collectSync(dir: string, depth: number): string[] {
    const entries = readdirSync(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) files.push(...this.collectSync(next, depth + 1));
        continue;
      }
      if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(next);
    }
    return files;
  }

  async read(agentId: string | null, rawPath: string): Promise<{ note: NoteRef; text: string }> {
    const ref = parseNotePath(rawPath);
    const file = this.resolve(ref, agentId);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      const known = (await this.list(agentId)).map((note) => note.path);
      throw new Error(
        `No note at ${ref.path}. Available: ${known.length ? known.join(", ") : "(none yet)"}`,
      );
    }
    return { note: ref, text: text.slice(0, MAX_NOTE_CHARS) };
  }

  async write(
    agentId: string | null,
    rawPath: string,
    text: string,
    options: { append?: boolean } = {},
  ): Promise<{ note: NoteRef; chars: number; created: boolean }> {
    const ref = parseNotePath(rawPath);
    if (ref.scope === "shared" && !SHARED_WRITERS.has(sanitizeAgent(agentId))) {
      throw new Error(
        "Shared notes are read-only for you. Write to me/... instead, or ask the main agent to change shared/...",
      );
    }
    if (!text || !text.trim()) throw new Error("Give the text to keep in this note.");
    const body = text.length > MAX_NOTE_CHARS ? text.slice(0, MAX_NOTE_CHARS) : text;
    const file = this.resolve(ref, agentId);
    let created = false;
    if (options.append) {
      let previous = "";
      try {
        previous = await readFile(file, "utf8");
      } catch {
        created = true;
      }
      const joined = previous
        ? `${previous.replace(/\s+$/, "")}\n\n${body}\n`
        : `${body}\n`;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, joined, "utf8");
      return { note: ref, chars: joined.length, created };
    }
    try {
      await stat(file);
    } catch {
      created = true;
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body.endsWith("\n") ? body : `${body}\n`, "utf8");
    return { note: ref, chars: body.length, created };
  }
}
