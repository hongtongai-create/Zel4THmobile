import type { KnowledgeVault } from "../knowledge.js";
import type { Tool } from "./index.js";

/**
 * The office library: facts the whole team must agree on (`shared/`) and the
 * notes a single character keeps for itself (`me/`). Reading is cheap and does
 * not change the prompt, so a large business vault stays out of the context.
 */
export function createKnowledgeTool(vault: KnowledgeVault): Tool {
  return {
    name: "knowledge",
    description:
      "The office knowledge base. Read the notes the team must agree on (prices, services, brand voice, offers) and keep your own notes. " +
      'Paths start with "shared/" (readable by every agent) or "me/" (only you). ' +
      'Use list first when you do not know the file name, then read one note at a time. ' +
      'Write what you learn into "me/..." notes; only the main agent may write "shared/...".',
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "read", "write", "append"],
          description:
            "list every note you may read; read one note; write replaces a note; append adds to the end of a note.",
        },
        path: {
          type: "string",
          description:
            'Note path, for example "shared/b-mem.md" or "me/lessons.md". Required for read, write and append.',
        },
        text: {
          type: "string",
          description: "Markdown to store. Required for write and append.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
      const notePath = typeof args.path === "string" ? args.path.trim() : "";
      const text = typeof args.text === "string" ? args.text : "";
      const agentId = ctx.agentId ?? null;

      if (action === "list") {
        const notes = await vault.list(agentId);
        if (notes.length === 0) {
          return "The knowledge base is empty. Write a note with action=write and path=me/first-note.md";
        }
        return notes
          .map((note) => `${note.path} — ${note.title} (${note.chars} B)`)
          .join("\n");
      }
      if (!notePath) throw new Error(`"path" is required for ${action}.`);

      if (action === "read") {
        const { note, text: body } = await vault.read(agentId, notePath);
        return `${note.path}\n\n${body}`;
      }
      if (action === "write" || action === "append") {
        if (!text.trim()) throw new Error(`"text" is required for ${action}.`);
        const result = await vault.write(agentId, notePath, text, {
          append: action === "append",
        });
        const verb = action === "append" ? "appended to" : result.created ? "created" : "replaced";
        return `${verb} ${result.note.path} (${result.chars} chars)`;
      }
      throw new Error(`Unknown action "${action}". Use list, read, write or append.`);
    },
  };
}
