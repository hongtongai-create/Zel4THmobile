import assert from "node:assert/strict";
import {mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir, userInfo} from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {createRemoteShellTools, isLocalTarget} from "../extensions/plugins/.shared/remote-shell.mjs";
import {parseClawHubSkillLink, resolveClawHubSkill} from "../dist/extensions/clawhub.js";
import {HubClient} from "../dist/extensions/hub.js";
import {createLogger} from "../dist/log.js";
import {WebSocket} from "ws";
import {loadConfig} from "../dist/config.js";
import {AgentHarness} from "../dist/agent.js";
import {AgentRegistry} from "../dist/agents.js";
import {ModelCatalog} from "../dist/models.js";
import {SessionStore} from "../dist/store.js";
import {createToolRegistry} from "../dist/tools/index.js";
import {ExtensionManager} from "../dist/extensions/index.js";
import {ApprovalQueue} from "../dist/extensions/approvals.js";
import {createGateway} from "../dist/gateway/server.js";
const link = "https://clawhub.ai/pskoett/skills/self-improving-agent";
const temp = await mkdtemp(path.join(tmpdir(), "zel4th-routing-"));
const prior = process.env.ZEL4TH_LOCAL_TARGET;
try {
  delete process.env.ZEL4TH_LOCAL_TARGET;
  const user = userInfo().username;
  assert.equal(isLocalTarget({prefix:"vivo", host:"127.0.0.1", user}), true);
  assert.equal(isLocalTarget({prefix:"vivo", host:"127.0.0.1", user:"not-the-runtime-user"}), false);
  assert.equal(isLocalTarget({prefix:"vivo", host:"192.0.2.123", user}), false);
  // A target created from the board is named t100_..., so identity has to come
  // from what the machine reports about itself, not from the plugin name.
  const probe = (list) => () => new Set(list);
  // TEST-NET addresses, so the check reads the stub even when this script runs on
  // the device that really owns the board's own address.
  assert.equal(isLocalTarget({prefix:"t100_192_0_2_10", host:"192.0.2.10", user}, {}, probe(["192.0.2.10"])), true);
  assert.equal(isLocalTarget({prefix:"t100_192_0_2_10", host:"192.0.2.10", user}, {}, probe(["192.168.1.5"])), false);
  assert.equal(isLocalTarget({prefix:"t100_192_0_2_10", host:"192.0.2.10", user:"someone-else"}, {}, probe(["192.0.2.10"])), false);
  assert.equal(isLocalTarget({prefix:"mac", host:"192.0.2.10"}, {}, () => { throw new Error("no address tool"); }), false);
  console.log("PASS local identity uses the machine's own addresses, and unproven hosts still go over SSH");
  const local = createRemoteShellTools({toolPrefix:"vivo", host:"127.0.0.1", user});
  assert.match(local[0].description, /local gateway shell \(no SSH\)/);
  assert.match(await local[0].handler({command:"printf 'local-route'"}), /exit: 0[\s\S]*local-route/);
  const file = path.join(temp, "with space.txt");
  assert.match(await local[2].handler({path:file, content:"verified"}), /เขียนแล้ว/);
  assert.equal(await readFile(file, "utf8"), "verified");
  assert.match(await local[1].handler({path:file}), /verified/);
  assert.match(await local[0].handler({command:"reboot"}), /ปฏิเสธ/);
  const remote = createRemoteShellTools({toolPrefix:"mac", host:"192.0.2.123"});
  assert.match(remote[0].description, /SSH to/);
  // A machine configured by address must still reach its own key: a ~/.ssh/config
  // Host block written for the name does not match an IP, so the login is refused.
  const fakeBin = path.join(temp, "bin");
  await mkdir(fakeBin, {recursive:true});
  await writeFile(path.join(fakeBin, "ssh"), "#!/bin/sh\nprintf '%s\\n' \"$*\"\n", {mode:0o755});
  const priorPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${priorPath}`;
  try {
    const keyed = createRemoteShellTools({toolPrefix:"smokekey", host:"192.0.2.123", port:8022, user:"u0_a218", identityFile:"~/.ssh/demo_key"});
    assert.match(keyed[0].description, /SSH to u0_a218@192\.0\.2\.123:8022/);
    const keyedOut = await keyed[0].handler({command:"echo hi"});
    assert.match(keyedOut, /-p 8022/);
    assert.match(keyedOut, /-i \/[^ ]*demo_key/);
    assert.match(keyedOut, /IdentitiesOnly=yes/);
    assert.match(keyedOut, /u0_a218@192\.0\.2\.123/);
    const aliased = createRemoteShellTools({toolPrefix:"smokealias", host:"192.0.2.123", port:8022, user:"u0_a218", hostAlias:"vivo-test"});
    assert.match(aliased[0].description, /~\/\.ssh\/config host/);
    const aliasOut = await aliased[0].handler({command:"echo hi"});
    assert.match(aliasOut, /u0_a218@vivo-test/);
    assert.doesNotMatch(aliasOut, /-p 8022/);
    assert.doesNotMatch(aliasOut, /-i /);
    process.env.SMOKEALIAS_HOST = "192.0.2.99";
    assert.match(createRemoteShellTools({toolPrefix:"smokealias", host:"192.0.2.123", hostAlias:"vivo-test"})[0].description, /192\.0\.2\.99/);
    delete process.env.SMOKEALIAS_HOST;
    console.log("PASS SSH key from config for an address target, alias leaves port/key to ssh config, env override wins");
  } finally {
    process.env.PATH = priorPath;
  }
  assert.equal(createRemoteShellTools({toolPrefix:"vivo", host:"127.0.0.1", user, tools:["read"]}).length, 1);
  process.env.ZEL4TH_LOCAL_TARGET = "vivo";
  assert.equal(isLocalTarget({prefix:"vivo",host:"192.0.2.123",user}), true);
  assert.equal(isLocalTarget({prefix:"mac",host:"192.0.2.123",user}), false);
  console.log("PASS local run/read/write, account boundary, remote description, tool selection, deny guard");

  assert.deepEqual(parseClawHubSkillLink(link), {owner:"pskoett",slug:"self-improving-agent"});
  assert.equal(parseClawHubSkillLink("https://clawhub.ai.evil.test/pskoett/skills/self-improving-agent"), null);
  assert.equal(parseClawHubSkillLink("https://clawhub.ai/pskoett/plugins/self-improving-agent"), null);
  const body = "# Demo skill\nUse automatically when relevant.";
  const bytes = Buffer.from(body);
  const metadata = {skill:{slug:"self-improving-agent",summary:"test"}, owner:{handle:"pskoett"},latestVersion:{version:"1.0.0"}};
  const release = {version:{version:"1.0.0", security:{status:"clean",hasScanResult:true,hasWarnings:false}, files:[{path:"SKILL.md",size:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")}]}};
  function mock(overrides = {}) {
    return async (url) => {
      const u = new URL(url);
      assert.equal(u.origin, "https://clawhub.ai");
      assert.equal(u.searchParams.get("ownerHandle"), "pskoett");
      if(u.pathname.includes("/versions/")) return Response.json(overrides.release ?? release);
      if(u.pathname.endsWith("/file")) {
        assert.equal(u.searchParams.get("version"), "1.0.0");
        return new Response(overrides.file ?? body);
      }
      return Response.json(overrides.metadata ?? metadata);
    };
  }
  const entry = await resolveClawHubSkill(link, mock());
  assert.equal(entry.files["SKILL.md"], body);
  await assert.rejects(resolveClawHubSkill(link, mock({metadata:{...metadata,owner:{handle:"other"}}})), /mismatch/);
  await assert.rejects(resolveClawHubSkill(link, mock({release:{version:{...release.version,security:{status:"clean",hasScanResult:true,hasWarnings:true}}}})), /security check/);
  await assert.rejects(resolveClawHubSkill(link, mock({file:body.replace("Demo","Fake")})), /checksum mismatch/);
  await assert.rejects(resolveClawHubSkill(link, mock({release:{version:{...release.version,files:[{...release.version.files[0],path:"../escape"}]}}})), /Unsafe/);
  console.log("PASS ClawHub URL, owner/version validation, pinned file hash, warning gate, unsafe path rejection");

  const extensionRoot = path.join(temp,"extensions");
  await mkdir(path.join(extensionRoot,"plugins",".shared"),{recursive:true});
  const hub = new HubClient(null, extensionRoot, createLogger("test"));
  await hub.install(entry);
  assert.equal((await hub.installed()).some(item => item.name === ".shared"), false);
  assert.equal(await readFile(path.join(extensionRoot,"skills","self-improving-agent","SKILL.md"),"utf8"),body);
  console.log("PASS installs skill as files, hidden shared directory not counted");

  // Board action uses the actual authenticated WS gateway, not a model turn.
  const cfg = loadConfig({...process.env, GATEWAY_TOKEN:"routing-test-token", DATA_DIR:path.join(temp,"data"), EXTENSIONS_DIR:path.join(temp,"board-extensions"), CLAWHUB_URL:"off"});
  const log = createLogger("routing-test");
  const manager = new ExtensionManager(cfg, log);
  await manager.init();
  const tools = createToolRegistry(cfg);
  manager.register(tools);
  const agents = new AgentRegistry(cfg.dataDir);
  const harness = new AgentHarness({config:cfg, store:new SessionStore(cfg.dataDir), catalog:new ModelCatalog(cfg.providers,cfg.defaultModel),tools,log,extensions:manager,agents});
  const approvals = new ApprovalQueue();
  const gateway = createGateway({config:cfg,harness,log,agents,approvals});
  const port = await gateway.start(0,"127.0.0.1");
  const socket = new WebSocket("ws://127.0.0.1:"+port+"/ws?token=routing-test-token");
  const inbox = [];
  socket.on("message", data => inbox.push(JSON.parse(String(data))));
  async function waitFor(predicate) {
    for(let i=0;i<100;i++){const found=inbox.find(predicate);if(found)return found;await new Promise(r=>setTimeout(r,25));}
    throw new Error("Expected WS frame not received");
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock();
  try {
    await waitFor(f=>f.type==="ready");
    socket.send(JSON.stringify({type:"extension.install.request",source:link}));
    const queued = await waitFor(f=>f.type==="approvals.state" && f.requests?.some(r=>r.url===link));
    const req = queued.requests[0];
    assert.equal(req.name,"self-improving-agent");
    assert.equal((await manager.installed()).length,0);
    socket.send(JSON.stringify({type:"approval.approve",id:req.id}));
    const result = await waitFor(f=>f.type==="approval.result" && f.id===req.id);
    assert.equal(result.ok,true,result.message);
    await waitFor(f=>f.type==="agents.state" && f.extensions?.skills?.includes("self-improving-agent"));
    assert.match(manager.promptSections().join("\n"), /Demo skill/);
    assert.equal((await manager.installed())[0].version,"1.0.0");
    await assert.rejects(manager.hub.installByName(link), /already exists/);
    console.log("PASS Board URL request → approval → verified file install → reload → live agents.state, no model call");
  } finally {
    globalThis.fetch=originalFetch;
    socket.terminate();
    await gateway.stop();
    await manager.close();
  }
} finally {
  if (prior === undefined) delete process.env.ZEL4TH_LOCAL_TARGET; else process.env.ZEL4TH_LOCAL_TARGET=prior;
  await rm(temp,{recursive:true,force:true});
}
