#!/usr/bin/env node
/**
 * The office knowledge base: shared notes every agent reads, one private
 * folder per agent, path safety, and the tool surface the model calls.
 *
 *   npm run build && npm run smoke:knowledge
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { KnowledgeVault, parseNotePath } from "../dist/knowledge.js";
import { createKnowledgeTool } from "../dist/tools/knowledge.js";

let checks = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      checks += 1;
      console.log(`  ✓ ${name}`);
    })
    .catch((error) => {
      console.log(`  ✗ ${name}\n    ${error.message}`);
      throw error;
    });
}

const root = await mkdtemp(path.join(tmpdir(), "zel4th-knowledge-"));

try {
  console.log("knowledge vault");

  await ok("paths normalize to .md inside a scope", () => {
    assert.deepEqual(parseNotePath("shared/b-mem"), { scope: "shared", name: "b-mem.md", path: "shared/b-mem.md" });
    assert.deepEqual(parseNotePath(" me/lessons "), { scope: "me", name: "lessons.md", path: "me/lessons.md" });
  });

  await ok("paths that escape or lack a scope are refused", () => {
    for (const bad of ["", "b-mem.md", "shared/", "shared/../x.md", "me/../../etc/passwd", "/etc/passwd", "shared/.hidden.md"]) {
      assert.throws(() => parseNotePath(bad), undefined, `should reject ${JSON.stringify(bad)}`);
    }
  });

  await ok("traversal cannot read outside the vault", async () => {
    await mkdir(path.join(root, "shared"), { recursive: true });
    await writeFile(path.join(root, "secret.md"), "nope", "utf8");
    const vault = new KnowledgeVault(root);
    await assert.rejects(() => vault.read("main", "shared/../secret.md"));
  });

  const vault = new KnowledgeVault(root);
  await ok("main writes shared, an agent keeps its own notes", async () => {
    await vault.write("main", "shared/b-mem.md", "# B-MEM\n\nอู่ช่างเบนซ์ ประชาอุทิศ 90");
    const mine = await vault.write("writer", "me/lessons.md", "โพสต้องปิดด้วย CTA");
    assert.equal(mine.created, true);
    const notes = await vault.list("writer");
    assert.deepEqual(notes.map((note) => note.path), ["shared/b-mem.md", "me/lessons.md"]);
  });

  await ok("one agent cannot read another agent's notes", async () => {
    const other = await vault.list("designer");
    assert.deepEqual(other.map((note) => note.path), ["shared/b-mem.md"]);
    await assert.rejects(() => vault.read("designer", "me/lessons.md"), /No note at me\/lessons.md/);
  });

  await ok("only the main agent writes shared notes", async () => {
    await assert.rejects(() => vault.write("writer", "shared/b-mem.md", "x"), /read-only/);
  });

  await ok("append keeps what was already there", async () => {
    await vault.write("writer", "me/lessons.md", "บรรทัดที่สอง", { append: true });
    const stored = await readFile(path.join(root, "agents/writer/lessons.md"), "utf8");
    assert.match(stored, /โพสต้องปิดด้วย CTA/);
    assert.match(stored, /บรรทัดที่สอง/);
  });

  await ok("the prompt index lists names and titles only", async () => {
    const index = vault.indexSync("writer");
    assert.equal(index.length, 2);
    assert.match(index[0], /^shared\/b-mem\.md — B-MEM/);
    assert.match(index[1], /^me\/lessons\.md — /);
    assert.ok(index.every((line) => !line.includes("อู่ช่างเบนซ์")), "note bodies must stay out of the index");
  });

  const tool = createKnowledgeTool(vault);
  const ctx = (agentId) => ({ sessionId: "smoke", agentId, log: { info() {}, warn() {}, error() {} } });

  await ok("tool lists, reads, writes and appends", async () => {
    const listed = await tool.handler({ action: "list" }, ctx("writer"));
    assert.match(listed, /shared\/b-mem\.md/);
    const read = await tool.handler({ action: "read", path: "shared/b-mem.md" }, ctx("writer"));
    assert.match(read, /อู่ช่างเบนซ์/);
    const written = await tool.handler({ action: "write", path: "me/todo", text: "เช็ก CTA" }, ctx("writer"));
    assert.match(written, /created me\/todo\.md/);
    const appended = await tool.handler({ action: "append", path: "me/todo.md", text: "เพิ่ม" }, ctx("writer"));
    assert.match(appended, /appended to me\/todo\.md/);
  });

  await ok("tool refuses unknown actions and missing text", async () => {
    await assert.rejects(() => tool.handler({ action: "delete", path: "me/todo.md" }, ctx("writer")), /Unknown action/);
    await assert.rejects(() => tool.handler({ action: "write", path: "me/todo.md" }, ctx("writer")), /"text" is required/);
    await assert.rejects(() => tool.handler({ action: "read", path: "shared/nope.md" }, ctx("writer")), /Available:/);
  });

  console.log(`\n${checks} checks passed`);
} finally {
  await rm(root, { recursive: true, force: true });
}
