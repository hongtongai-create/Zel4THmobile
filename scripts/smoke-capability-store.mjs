import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { loadConfig } from "../dist/config.js";
import { createLogger } from "../dist/log.js";
import { AgentHarness } from "../dist/agent.js";
import { AgentRegistry } from "../dist/agents.js";
import { ModelCatalog } from "../dist/models.js";
import { SessionStore } from "../dist/store.js";
import { createToolRegistry } from "../dist/tools/index.js";
import { ExtensionManager } from "../dist/extensions/index.js";
import { ApprovalQueue } from "../dist/extensions/approvals.js";
import { skillLinkCandidates } from "../dist/extensions/skill-link.js";
import { createExtensionsTool } from "../dist/tools/extensions.js";
import { createGateway } from "../dist/gateway/server.js";

/**
 * End-to-end proof of the Capability Store over the real authenticated gateway:
 * merged discover → import (approval) → install → test → assign → toggle →
 * uninstall, plus a pasted SKILL.md and a second agent whose grants stay put.
 * Everything runs against a temporary data dir, a local registry file, a local
 * skills center and a local MCP registry: no network is involved.
 */

const temp = await mkdtemp(path.join(tmpdir(), "zel4th-store-"));
const skillBody = "---\nname: note-taker\ndescription: จดโน้ตสั้น ๆ ให้ผู้ใช้\n---\n\n# Note taker\n\nWhen the user asks to remember something, write it down with one short line.\n";
const pluginEntry = `export const tools = [
  {
    name: "current_time",
    description: "Return the current date and time (test plugin)",
    parameters: { type: "object", properties: {} },
    handler: async () => new Date().toISOString(),
  },
];
`;
const registry = {
  name: "store-smoke",
  version: 1,
  entries: [
    { name: "note-taker", kind: "skill", version: "1.0.0", description: "จดโน้ตให้ผู้ใช้", files: { "SKILL.md": skillBody } },
    {
      name: "clock",
      kind: "plugin",
      version: "1.0.0",
      description: "Adds a current_time tool",
      files: {
        "plugin.json": JSON.stringify({ name: "clock", description: "Current time", entry: "index.mjs" }, null, 2),
        "index.mjs": pluginEntry,
      },
    },
  ],
};

const registryFile = path.join(temp, "index.json");
await writeFile(registryFile, JSON.stringify(registry, null, 2));

// A skills center and an MCP registry, in the shapes the real ones return, kept
// on disk so the discover list never depends on the network.
const demoSkill = "---\nname: demo-skill\ndescription: สกิลตัวอย่างจาก skills center\n---\n\n# Demo\n\nSay hello once.\n";
const skillsCenter = path.join(temp, "skills-center");
await mkdir(path.join(skillsCenter, "demo-skill"), { recursive: true });
await writeFile(path.join(skillsCenter, "demo-skill", "SKILL.md"), demoSkill);
const demoListing = path.join(skillsCenter, "demo-skill", "listing.json");
await writeFile(
  demoListing,
  JSON.stringify([
    {
      name: "SKILL.md",
      type: "file",
      size: Buffer.byteLength(demoSkill),
      download_url: path.join(skillsCenter, "demo-skill", "SKILL.md"),
    },
  ]),
);
const skillsContents = path.join(skillsCenter, "contents.json");
await writeFile(skillsContents, JSON.stringify([{ name: "demo-skill", type: "dir", url: demoListing }]));

const mcpCenter = path.join(temp, "mcp-center.json");
await writeFile(
  mcpCenter,
  JSON.stringify({
    servers: [
      {
        server: {
          name: "smoke-echo",
          description: "Echo server used by the smoke test",
          version: "1.2.3",
          packages: [
            {
              registryType: "pypi",
              identifier: "smoke-echo",
              transport: { type: "stdio" },
              environmentVariables: [{ name: "ECHO_KEY", isRequired: true }],
            },
          ],
        },
      },
      {
        server: {
          name: "remote-only",
          description: "Streamable HTTP only",
          packages: [{ registryType: "npm", identifier: "remote-only", transport: { type: "streamable-http" } }],
        },
      },
    ],
    metadata: {},
  }),
);

// A tiny local server stands in for GitHub: the link resolver only reads
// markdown over http(s), so this proves the pasted-link path without the network.
const linkedSkill =
  "---\nname: linked-skill\ndescription: สกิลที่ดึงมาจากลิงก์\n---\n\n# Linked\n\nAnswer with one short line.\n";
const agentLinkedSkill =
  "---\nname: agent-linked-skill\ndescription: สกิลที่ agent ติดตั้งเองจากลิงก์\n---\n\n# Agent linked\n\nKeep replies short.\n";
const linkServer = createServer((request, response) => {
  if (request.url === "/skill/SKILL.md") {
    response.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    response.end(linkedSkill);
    return;
  }
  if (request.url === "/agent/SKILL.md") {
    response.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    response.end(agentLinkedSkill);
    return;
  }
  response.writeHead(404, { "content-type": "text/plain" });
  response.end("not found");
});
await new Promise((resolve) => linkServer.listen(0, "127.0.0.1", resolve));
const linkBase = `http://127.0.0.1:${linkServer.address().port}`;

const config = loadConfig({
  ...process.env,
  GATEWAY_TOKEN: "store-smoke-token",
  HOST: "127.0.0.1",
  PORT: "0",
  DATA_DIR: path.join(temp, "data"),
  EXTENSIONS_DIR: path.join(temp, "extensions"),
  BOARD_DIR: path.join(temp, "board"),
  CLAWHUB_URL: registryFile,
  SKILLS_CENTER_URL: skillsContents,
  MCP_CENTER_URL: mcpCenter,
  EXTENSION_INDEX_URLS: "",
});
await mkdir(config.boardDir, { recursive: true });

const log = createLogger("store-smoke");
const manager = new ExtensionManager(config, log);
await manager.init();
const tools = createToolRegistry(config);
manager.register(tools);
const agents = new AgentRegistry(config.dataDir);
await agents.create({ name: "Second" });
const harness = new AgentHarness({
  config,
  store: new SessionStore(config.dataDir),
  catalog: new ModelCatalog(config.providers, config.defaultModel),
  tools,
  log,
  extensions: manager,
  agents,
});
const approvals = new ApprovalQueue();
const gateway = createGateway({ config, harness, log, agents, approvals });
const port = await gateway.start(0, "127.0.0.1");

const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=store-smoke-token`);
const inbox = [];
socket.on("message", (data) => inbox.push({ ...JSON.parse(String(data)), at: Date.now() }));

function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      for (let index = inbox.length - 1; index >= 0; index -= 1) {
        if (predicate(inbox[index])) return resolve(inbox[index]);
      }
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting for a frame"));
      setTimeout(tick, 25);
    };
    tick();
  });
}

function send(frame) {
  socket.send(JSON.stringify(frame));
}

async function cards() {
  const at = Date.now();
  send({ type: "extensions.cards" });
  return (await waitFor((frame) => frame.type === "capabilities.state" && frame.at >= at)).capabilities;
}

async function card(id) {
  return (await cards()).find((entry) => entry.id === id) ?? null;
}

async function approveLatest() {
  const listedAt = Date.now();
  send({ type: "approvals.list" });
  const pending = await waitFor(
    (frame) =>
      frame.type === "approvals.state" &&
      frame.at >= listedAt &&
      (frame.requests ?? []).some((entry) => entry.status === "pending"),
  );
  const request = pending.requests.filter((entry) => entry.status === "pending").at(-1);
  const at = Date.now();
  send({ type: "approval.approve", id: request.id });
  const result = await waitFor((frame) => frame.type === "approval.result" && frame.at >= at, 20000);
  assert.equal(result.ok, true, result.message);
  return result;
}

try {
  const ready = await waitFor((frame) => frame.type === "ready");
  assert.equal(ready.agent, "Zel4THmobile");
  assert.deepEqual(ready.capabilities, []);
  console.log("PASS fresh gateway reports an empty capability list");

  send({ type: "extensions.catalog", query: "" });
  const catalog = await waitFor((frame) => frame.type === "extensions.catalog");
  assert.equal(catalog.error, null, catalog.error);
  assert.deepEqual(catalog.entries.map((entry) => entry.name).sort(), [
    "clock",
    "demo-skill",
    "note-taker",
    "smoke-echo",
  ]);
  assert.deepEqual(catalog.entries.map((entry) => entry.id).sort(), [
    "clawhub:clock",
    "clawhub:note-taker",
    "mcp:smoke-echo",
    "skills:demo-skill",
  ]);
  assert.ok(catalog.entries.every((entry) => entry.installed === false));
  assert.ok(catalog.entries.every((entry) => entry.sourceLabel.length > 0));
  assert.equal(
    catalog.entries.find((entry) => entry.id === "mcp:smoke-echo").note,
    "ต้องใส่ ECHO_KEY ใน extensions/mcp.json",
  );
  assert.equal(
    catalog.entries.some((entry) => entry.name === "remote-only"),
    false,
    "HTTP-only MCP servers cannot be spawned and must not be listed",
  );
  console.log("PASS discover merges registry, skills center and MCP registry into one list");

  send({ type: "extensions.catalog", query: "demo" });
  const filtered = await waitFor(
    (frame) => frame.type === "extensions.catalog" && frame.query === "demo",
  );
  assert.deepEqual(filtered.entries.map((entry) => entry.id), ["skills:demo-skill"]);
  console.log("PASS search filters the merged list");

  assert.deepEqual(skillLinkCandidates("https://github.com/acme/skills"), [
    "https://raw.githubusercontent.com/acme/skills/HEAD/SKILL.md",
    "https://raw.githubusercontent.com/acme/skills/main/SKILL.md",
    "https://raw.githubusercontent.com/acme/skills/master/SKILL.md",
  ]);
  assert.deepEqual(skillLinkCandidates("https://github.com/acme/skills/tree/main/pdf"), [
    "https://raw.githubusercontent.com/acme/skills/main/pdf/SKILL.md",
  ]);
  assert.deepEqual(skillLinkCandidates("https://github.com/acme/skills/blob/main/pdf/SKILL.md"), [
    "https://raw.githubusercontent.com/acme/skills/main/pdf/SKILL.md",
  ]);
  assert.deepEqual(skillLinkCandidates("https://raw.githubusercontent.com/acme/skills/main/pdf/SKILL.md"), [
    "https://raw.githubusercontent.com/acme/skills/main/pdf/SKILL.md",
  ]);
  assert.equal(skillLinkCandidates("https://example.com/about"), null);
  console.log("PASS GitHub repo, folder and file links map to the SKILL.md they name");

  send({ type: "extensions.preview", source: "https://example.com/about" });
  const unsupported = await waitFor(
    (frame) => frame.type === "extensions.preview" && /ยังไม่รองรับ/.test(frame.preview?.detail ?? ""),
  );
  assert.equal(unsupported.preview.installable, false);
  console.log("PASS a link with no SKILL.md is refused with a reason, not a fake success");


  send({ type: "extensions.preview", source: "note-taker" });
  const preview = await waitFor(
    (frame) => frame.type === "extensions.preview" && frame.preview?.name === "note-taker",
  );
  assert.equal(preview.preview.kind, "skill");
  assert.equal(preview.preview.installable, true);

  send({ type: "extensions.install", source: "note-taker" });
  await waitFor((frame) => frame.type === "extensions.install.queued" && frame.requestId);
  const waiting = await card("waiting:note-taker");
  assert.equal(waiting.status, "WAITING APPROVAL");
  assert.equal((await manager.installed()).length, 0);
  console.log("PASS import queues an approval and touches no file before it");

  await approveLatest();
  const installed = await card("skill:note-taker");
  assert.equal(installed.status, "INSTALLED");
  assert.match(await readFile(path.join(config.extensionsDir, "skills", "note-taker", "SKILL.md"), "utf8"), /Note taker/);
  console.log("PASS approval installs the skill and the card reflects real disk state");

  send({ type: "extensions.test", id: "skill:note-taker", agentId: "main" });
  const tested = await waitFor((frame) => frame.type === "extensions.test" && frame.id === "skill:note-taker");
  assert.equal(tested.ok, true, tested.message);
  assert.equal((await card("skill:note-taker")).status, "READY");
  console.log("PASS test verifies the skill reaches a real agent prompt and marks READY");

  send({ type: "extensions.assign", id: "skill:note-taker", agentId: "main", granted: false });
  await waitFor((frame) => frame.type === "extensions.result" && /ถอน/.test(frame.message ?? ""));
  const main = await agents.get("main");
  assert.deepEqual(main.skills, []);
  assert.equal((await agents.get("second")).skills, null);
  send({ type: "extensions.assign", id: "skill:note-taker", agentId: "main", granted: true });
  await waitFor((frame) => frame.type === "extensions.result" && /ให้/.test(frame.message ?? ""));
  assert.deepEqual((await agents.get("main")).skills, ["note-taker"]);
  console.log("PASS assign/revoke changes only the chosen agent's grants");

  send({ type: "extensions.install", source: "clock" });
  await waitFor((frame) => frame.type === "extensions.install.queued" && frame.requestId);
  await approveLatest();
  assert.ok(harness.tools.names().includes("current_time"));
  send({ type: "extensions.test", id: "plugin:clock" });
  const pluginTest = await waitFor((frame) => frame.type === "extensions.test" && frame.id === "plugin:clock");
  assert.equal(pluginTest.ok, true, pluginTest.message);
  console.log("PASS plugin install registers its tool and passes the runtime test");

  send({ type: "extensions.toggle", id: "plugin:clock", enabled: false });
  await waitFor((frame) => frame.type === "extensions.result" && /ปิดใช้งาน/.test(frame.message ?? ""));
  assert.equal(harness.tools.names().includes("current_time"), false);
  assert.equal((await card("plugin:clock")).status, "DISABLED");
  const stateFile = JSON.parse(await readFile(path.join(config.dataDir, "extensions-state.json"), "utf8"));
  assert.deepEqual(stateFile.disabled, ["clock"]);
  send({ type: "extensions.toggle", id: "plugin:clock", enabled: true });
  await waitFor((frame) => frame.type === "extensions.result" && /เปิดใช้งาน/.test(frame.message ?? ""));
  assert.ok(harness.tools.names().includes("current_time"));
  console.log("PASS disabling removes the tool for real and survives a persisted state file");

  const pasted = "---\nname: pasted-skill\ndescription: สกิลที่วางเข้ามา\n---\n\n# Pasted\n\nFollow the operator's notes.\n";
  send({ type: "extensions.preview", source: pasted });
  const pastedPreview = await waitFor((frame) => frame.type === "extensions.preview" && frame.preview?.name === "pasted-skill");
  assert.equal(pastedPreview.preview.installable, true);
  send({ type: "extensions.install", source: pasted });
  await waitFor((frame) => frame.type === "extensions.install.queued" && frame.requestId);
  await approveLatest();
  assert.equal((await card("skill:pasted-skill")).status, "INSTALLED");
  console.log("PASS pasted SKILL.md installs through the same approval path");

  send({ type: "extensions.remove", id: "skill:note-taker" });
  await waitFor((frame) => frame.type === "extensions.install.queued" && frame.requestId);
  await approveLatest();
  assert.equal(await card("skill:note-taker"), null);
  assert.equal((await agents.get("main")).skills.includes("note-taker"), false);
  console.log("PASS uninstall is approval-gated and disappears from real state");

  // The board's discover cards send the item name, so a name the merged list
  // showed must install from that list — not only from CLAWHUB_URL.
  send({ type: "extensions.install", source: "demo-skill" });
  await waitFor((frame) => frame.type === "extensions.install.queued" && frame.requestId);
  await approveLatest();
  assert.match(
    await readFile(path.join(config.extensionsDir, "skills", "demo-skill", "SKILL.md"), "utf8"),
    /Demo/,
  );
  console.log("PASS a skills-center item installs its SKILL.md through the approval path");

  send({ type: "extensions.install", source: "mcp:smoke-echo" });
  await waitFor((frame) => frame.type === "extensions.install.queued" && frame.requestId);
  await approveLatest();
  const mcpFile = JSON.parse(await readFile(path.join(config.extensionsDir, "mcp.json"), "utf8"));
  assert.equal(mcpFile.mcpServers["smoke-echo"].command, "uvx");
  assert.deepEqual(mcpFile.mcpServers["smoke-echo"].args, ["smoke-echo"]);
  console.log("PASS an MCP-registry item writes its spawn command into extensions/mcp.json");

  send({ type: "extensions.preview", source: `${linkBase}/skill/SKILL.md` });
  const linkPreview = await waitFor(
    (frame) => frame.type === "extensions.preview" && frame.preview?.name === "linked-skill",
  );
  assert.equal(linkPreview.preview.installable, true);
  assert.equal(linkPreview.preview.kind, "skill");
  assert.equal(linkPreview.preview.description, "สกิลที่ดึงมาจากลิงก์");

  send({ type: "extensions.install", source: `${linkBase}/skill/SKILL.md` });
  await waitFor((frame) => frame.type === "extensions.install.queued" && frame.requestId);
  const linkWaiting = await card("waiting:linked-skill");
  assert.equal(linkWaiting.status, "WAITING APPROVAL");
  assert.equal(
    (await manager.installed()).some((entry) => entry.name === "linked-skill"),
    false,
    "a link must not write files before approval",
  );
  await approveLatest();
  assert.equal(
    await readFile(path.join(config.extensionsDir, "skills", "linked-skill", "SKILL.md"), "utf8"),
    linkedSkill,
  );
  console.log("PASS a pasted link installs the SKILL.md it points at, through approval");

  const extensionsTool = createExtensionsTool(manager, { approvals });
  const queuedFromLink = await extensionsTool.handler(
    { action: "install", name: `${linkBase}/agent/SKILL.md` },
    { sessionId: "smoke", log, agentId: "main" },
  );
  assert.match(queuedFromLink, /Approval required: install "agent-linked-skill"/);
  await approveLatest();
  assert.equal(
    await readFile(path.join(config.extensionsDir, "skills", "agent-linked-skill", "SKILL.md"), "utf8"),
    agentLinkedSkill,
  );
  console.log("PASS the agent installs a link it was given, after operator approval");
} finally {
  socket.terminate();
  await gateway.stop();
  await manager.close();
  await new Promise((resolve) => linkServer.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
