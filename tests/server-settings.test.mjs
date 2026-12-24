import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installCredentialsFile, normalizeConfig, readConfigFile, validateConfig, writeConfigFile } from "../src/core/config.js";
import { UserChannelEngine } from "../src/core/channel.js";
import { getSettings, saveSettings } from "../src/server/settings.js";
import { createUserChannelServer } from "../src/service/server.js";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_PKG = join(PLUGIN_ROOT, "dist", "user-channel");

test("build output contains Botmux installable layout and manifest", () => {
  assert.equal(existsSync(join(DIST_PKG, "package.json")), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "cli", "commands.json")), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "service", "index.js")), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "service", "server.js")), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "server", "settings.js")), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "dashboard", "index.js")), true);

  const pkg = JSON.parse(readFileSync(join(DIST_PKG, "package.json"), "utf8"));
  assert.equal(pkg.botmux.id, "user-channel");
  assert.equal(pkg.botmux.schemaVersion, 1);
});

test("installed service starts when launched through an aliased runtime path", { timeout: 5_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-launch-"));
  const link = join(dir, "alias");
  symlinkSync(join(DIST_PKG, "dist"), link, "junction");
  const child = spawn(process.execPath, [join(link, "service", "server.js")], {
    cwd: dir,
    env: { ...process.env, BOTMUX_PLUGIN_HOME: dir, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    try {
      child.kill("SIGKILL");
      await exited;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const listening = new Promise((resolve) => {
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes('"event":"listening"')) resolve("listening");
    });
  });
  const result = await Promise.race([
    listening,
    exited.then(([code, signal]) => `exited (${code ?? signal}): ${stderr}`),
  ]);
  assert.equal(result, "listening");
});

test("built settings adapter works after a hot upgrade with the old rule module cached", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-hot-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = join(DIST_PKG, "dist");
  const live = join(dir, "dist");
  cpSync(built, live, { recursive: true });

  // Mimic the old Dashboard: settings has a versioned URL, but its helper does not.
  writeFileSync(join(live, "core/rules.js"), 'export const SCOPES = ["self", "any"];\n');
  writeFileSync(join(live, "server/settings.js"),
    'import { SCOPES } from "../core/rules.js";\nexport const getSettings = () => SCOPES;\n');
  const entry = pathToFileURL(join(live, "server/settings.js")).href;
  assert.deepEqual((await import(`${entry}?v=old`)).getSettings(), ["self", "any"]);
  cpSync(built, live, { recursive: true });

  const adapter = await import(`${entry}?v=new`);
  let config = {
    enabled: true,
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [{ name: "group-mention", agent: "coder", on: { mention: "me" }, chats: ["7000000000000000001"] }],
  };
  const api = {
    settingsPath: join(dir, "settings.json"),
    config: { get: () => config, replace: (value) => { config = value; } },
  };
  const settings = adapter.getSettings(api);
  assert.equal(settings.rules[0].trigger_kind, "mention");
  const saved = adapter.saveSettings(api, {
    ...settings,
    rules: [
      ...settings.rules,
      { name: "private-mention", agent: "coder", trigger_kind: "dm_mention", dm_keyword: " 私聊限定 " },
      { name: "follow-up", agent: "coder", trigger_kind: "mention_keyword", trigger_value: " 待跟进 ", owner_skips_keyword: true },
      { name: "invalid-follow-up", agent: "coder", trigger_kind: "mention_keyword", trigger_value: " " },
    ],
  });
  assert.equal(saved.rejected.length, 1);
  assert.match(saved.rejected[0], /invalid-follow-up.*non-empty keyword/);
  assert.deepEqual(saved.rules.map((r) => r.trigger_kind), ["mention", "dm_mention", "mention_keyword"]);
  assert.deepEqual(config.rules.map((r) => r.on), [
    { mention: "me" }, { dm_mention: "me" }, { mention_keyword: "待跟进" },
  ]);
  assert.equal(config.rules[1].dmKeyword, "私聊限定");
  assert.equal(saved.rules[1].dm_keyword, "私聊限定");
  assert.equal(saved.rules[2].trigger_value, "待跟进");
  assert.equal(saved.rules[2].owner_skips_keyword, true);
  assert.equal(config.rules[2].ownerSkipsKeyword, true);
  assert.equal(saved.rules[2].scope, "self");
  assert.deepEqual(saved.warnings.map((w) => w.code), [
    "dm_mention_missing_user_id", "mention_keyword_missing_user_id",
  ]);
  assert.equal(saved.enabled, true, "the warning does not disable the existing group rule");

  await installCredentialsFile(dir, { cookies: { session: "fixture" }, device_id: "dev", user_id: "owner" });
  assert.deepEqual(adapter.getSettings(api).warnings, []);
});

test("Dashboard settings validates agents/rules, disables invalid enabled config, and never exposes secrets", () => {
  let state = {};
  const api = {
    settingsPath: "/tmp/plugins/user-channel/settings.json",
    config: {
      get: () => state,
      replace: (next) => {
        state = next;
      },
    },
  };

  const initial = getSettings(api);
  assert.equal(initial.enabled, false);
  assert.equal(initial.region, "feishu");

  const saved = saveSettings(api, {
    enabled: true,
    region: "lark",
    owner_id: "u_123",
    context_messages: 99,
    agents: [
      { name: "coder", bot_id: "cli_a1b2c3d4e5f60001", timeout_seconds: 300 },
      { name: "bad", bot_id: "not-a-cli-id" },
    ],
    rules: [
      { name: "r1", agent: "coder", trigger_kind: "command", trigger_value: "/coder", scope: "self", reply: "send" },
      { name: "r2", agent: "unknown", trigger_kind: "command", trigger_value: "/bad" },
      { name: "private", agent: "coder", trigger_kind: "dm_mention" },
      { name: "private-invalid", agent: "coder", trigger_kind: "dm_mention", reply: "edit" },
    ],
  });

  assert.equal(saved.enabled, true);
  assert.equal(saved.region, "lark");
  assert.equal(saved.context_messages, 50);
  assert.equal(saved.agents.length, 1);
  assert.equal(saved.rules.length, 2);
  assert.equal(saved.rules[1].trigger_kind, "dm_mention");
  assert.equal(saved.rules[1].scope, "any");
  assert.equal(saved.rules[1].reply, "send");
  assert.deepEqual(state.rules[1].on, { dm_mention: "me" });
  assert.ok(saved.rejected.some((r) => r.includes("invalid bot_id")));
  assert.ok(saved.rejected.some((r) => r.includes("unknown agent")));
  assert.ok(saved.rejected.some((r) => r.includes("private-invalid")));

  // Enabling with zero rules auto-disables
  const disabled = saveSettings(api, { enabled: true, agents: [], rules: [] });
  assert.equal(disabled.enabled, false);
  assert.ok(disabled.rejected.length > 0);
});

test("Agent aliases round-trip through settings and config without truncation or accidental overwrite", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-alias-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let config = {};
  const api = {
    settingsPath: join(dir, "settings.json"),
    config: { get: () => config, replace: (next) => { config = next; } },
  };
  const bot_id = "cli_a1b2c3d4e5f60001";
  const aliases = ["zhxiqi's cli", '研发 "助手"（珠海）', "💡".repeat(64), "constructor"];
  const saved = saveSettings(api, {
    enabled: true,
    agents: aliases.map((name) => ({ name: ` ${name} `, bot_id })),
    rules: aliases.map((agent, i) => ({
      name: `r${i}`, agent: ` ${agent} `, trigger_kind: "command", trigger_value: `/r${i}`,
    })),
  });
  assert.equal(saved.rejected, undefined);
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.agents.map((a) => a.name), aliases);
  assert.deepEqual(saved.rules.map((r) => r.agent), aliases);
  assert.deepEqual(validateConfig(config), []);
  const configPath = join(dir, "config.json");
  await writeConfigFile(configPath, config);
  assert.deepEqual(await readConfigFile(configPath), config);
  assert.deepEqual(getSettings(api), saved);

  const original = config;
  for (const name of [undefined, 123, "  ", "bad\nalias", "bad\u0000alias", "💡".repeat(65), "__proto__"]) {
    const denied = saveSettings(api, { ...saved, agents: [...saved.agents, { name, bot_id }] });
    assert.equal(denied.saved, false);
    assert.match(denied.rejected[0], /别名无效/);
    assert.strictEqual(config, original);
  }
  const duplicate = saveSettings(api, {
    ...saved,
    agents: [...saved.agents, { name: " zhxiqi's cli ", bot_id: "cli_a1b2c3d4e5f60002" }],
  });
  assert.equal(duplicate.saved, false);
  assert.match(duplicate.rejected[0], /别名重复/);
  assert.strictEqual(config, original);

  const collidingKeys = normalizeConfig({
    ...config,
    agents: { ...config.agents, " zhxiqi's cli ": { botId: "cli_a1b2c3d4e5f60002" } },
  });
  assert.match(validateConfig(collidingKeys).join("; "), /alias must be a unique/);
  assert.equal(collidingKeys.agents["zhxiqi's cli"].botId, bot_id, "normalization does not silently change the routed Bot");
});

test("Dashboard settings round-trip an optional DM keyword and reject invalid edits without widening the rule", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-dm-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let config = {
    enabled: true,
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [{
      name: "private", agent: "coder", on: { dm_mention: "me" }, chats: ["c1"], senders: ["peer"],
    }],
  };
  const api = {
    settingsPath: join(dir, "settings.json"),
    config: { get: () => config, replace: (next) => { config = next; } },
  };
  const edit = (patch) => {
    const settings = getSettings(api);
    return saveSettings(api, { ...settings, rules: [{ ...settings.rules[0], ...patch }] });
  };
  assert.equal(getSettings(api).rules[0].dm_keyword, "");
  assert.equal(Object.hasOwn(config.rules[0], "dmKeyword"), false);
  for (const text of [" OPS ", "\t待跟进", " \t"]) {
    const saved = edit({ dm_keyword: text });
    assert.equal(saved.rejected, undefined);
    assert.equal(saved.enabled, true);
    assert.equal(saved.rules[0].dm_keyword, text.trim());
    assert.equal(saved.rules[0].trigger_value, "me");
    assert.deepEqual(config.rules[0].on, { dm_mention: "me" });
    assert.equal(config.rules[0].dmKeyword, text.trim() || undefined);
    assert.deepEqual(config.rules[0].chats, ["c1"]);
    assert.deepEqual(config.rules[0].senders, ["peer"]);
    assert.deepEqual(getSettings(api), saved);
  }
  assert.equal(Object.hasOwn(config.rules[0], "dmKeyword"), false, "clear removes the config field");

  edit({ dm_keyword: "OPS" });
  const settings = getSettings(api);
  const { dm_keyword, ...legacyRule } = settings.rules[0];
  const preserved = saveSettings(api, { ...settings, rules: [{ ...legacyRule, description: "edited by old UI" }] });
  assert.equal(preserved.rules[0].dm_keyword, dm_keyword);
  assert.equal(preserved.rules[0].description, "edited by old UI");
  for (const invalid of [null, false, 123, [], {}]) {
    const before = config;
    const next = edit({ dm_keyword: invalid });
    assert.equal(next.saved, false);
    assert.match(next.rejected[0], /dm_keyword must be a string/);
    assert.strictEqual(config, before);
    assert.equal(next.rules[0].dm_keyword, "OPS");
  }
  const incompatible = edit({ trigger_kind: "mention_keyword", trigger_value: "待跟进" });
  assert.equal(incompatible.saved, false);
  assert.match(incompatible.rejected[0], /only valid for dm_mention/);
  assert.equal(config.rules[0].dmKeyword, "OPS");
  const switched = edit({ trigger_kind: "mention_keyword", trigger_value: "待跟进", dm_keyword: undefined });
  assert.deepEqual(config.rules[0].on, { mention_keyword: "待跟进" });
  assert.equal(Object.hasOwn(switched.rules[0], "dm_keyword"), false);
  assert.equal(Object.hasOwn(config.rules[0], "dmKeyword"), false);
});

test("Dashboard settings keep the owner keyword exception off by default and round-trip explicit changes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-owner-keyword-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let config = {
    enabled: true,
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [{
      name: "follow-up", agent: "coder", on: { mention_keyword: "OPS" },
      scope: "any", chats: ["c1"], senders: ["peer", "owner"],
    }],
  };
  const api = {
    settingsPath: join(dir, "settings.json"),
    config: { get: () => config, replace: (next) => { config = next; } },
  };
  const edit = (patch) => {
    const settings = getSettings(api);
    return saveSettings(api, { ...settings, rules: [{ ...settings.rules[0], ...patch }] });
  };
  assert.equal(getSettings(api).rules[0].owner_skips_keyword, false);
  const enabled = edit({ owner_skips_keyword: true });
  assert.equal(enabled.rejected, undefined);
  assert.equal(enabled.rules[0].owner_skips_keyword, true);
  assert.equal(config.rules[0].ownerSkipsKeyword, true);
  assert.deepEqual(config.rules[0].on, { mention_keyword: "OPS" });
  assert.deepEqual(config.rules[0].chats, ["c1"]);
  assert.deepEqual(config.rules[0].senders, ["peer", "owner"]);
  assert.deepEqual(getSettings(api), enabled);

  assert.equal(edit({ owner_skips_keyword: undefined, description: "older client" }).rules[0].owner_skips_keyword, true);
  const before = config;
  for (const value of ["false", "true", 1, null, {}]) {
    const rejected = edit({ owner_skips_keyword: value });
    assert.equal(rejected.saved, false);
    assert.match(rejected.rejected[0], /owner_skips_keyword must be a boolean/);
    assert.strictEqual(config, before);
  }
  const wrongKind = edit({ trigger_kind: "mention" });
  assert.equal(wrongKind.saved, false);
  assert.match(wrongKind.rejected[0], /only valid for mention_keyword/);
  assert.strictEqual(config, before);

  const disabled = edit({ owner_skips_keyword: false });
  assert.equal(disabled.rules[0].owner_skips_keyword, false);
  assert.equal(Object.hasOwn(config.rules[0], "ownerSkipsKeyword"), false);
  edit({ owner_skips_keyword: true });
  const switched = edit({ trigger_kind: "mention", owner_skips_keyword: undefined });
  assert.deepEqual(config.rules[0].on, { mention: "me" });
  assert.equal(Object.hasOwn(config.rules[0], "ownerSkipsKeyword"), false);
  assert.equal(Object.hasOwn(switched.rules[0], "owner_skips_keyword"), false);
});

test("HTTP host service enforces fail-closed Bearer auth, rejects cross-origin, and serves /health /status /reload /test-match", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-srv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const configPath = join(dir, "config.json");
  const ledgerPath = join(dir, "ledger.json");
  const lockPath = join(dir, "user-channel.lock");

  // 1. Missing token -> fail-closed 503 on /status and /reload
  const noTok = createUserChannelServer({
    pluginHome: dir,
    configPath,
    ledgerPath,
    lockPath,
    token: "",
    autoStart: false,
  });
  await new Promise((res) => noTok.server.listen(0, "127.0.0.1", res));
  t.after(async () => {
    await noTok.stopService();
    noTok.server.closeAllConnections?.();
    await new Promise((res) => noTok.server.close(res));
  });
  const baseNoTok = `http://127.0.0.1:${noTok.server.address().port}`;
  const hNoTok = await fetch(`${baseNoTok}/health`).then((r) => r.json());
  assert.equal(hNoTok.ok, true);
  assert.equal(hNoTok.authConfigured, false);
  assert.equal((await fetch(`${baseNoTok}/status`)).status, 503);
  assert.equal((await fetch(`${baseNoTok}/activity`)).status, 503);
  assert.equal((await fetch(`${baseNoTok}/reload`, { method: "POST" })).status, 503);

  // 2. Configured token -> full auth + reload + dry-run match
  let startedCount = 0;
  const fakeEngineFactory = () => ({
    linkState: "up",
    lastError: "",
    stats: { messagesObserved: 0, matched: 0, replied: 0, failed: 0 },
    recentEvents: [],
    async runLoop() {
      startedCount += 1;
    },
    stop() {},
  });

  const srv = createUserChannelServer({
    pluginHome: dir,
    configPath,
    ledgerPath,
    lockPath,
    token: "loopback-secret",
    engineFactory: fakeEngineFactory,
    autoStart: false,
  });
  await new Promise((res) => srv.server.listen(0, "127.0.0.1", res));
  t.after(async () => {
    await srv.stopService();
    srv.server.closeAllConnections?.();
    await new Promise((res) => srv.server.close(res));
  });
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const auth = { authorization: "Bearer loopback-secret" };

  assert.equal((await fetch(`${base}/status`)).status, 401);
  assert.equal(
    (await fetch(`${base}/status`, { headers: { ...auth, origin: "https://evil.example" } })).status,
    403
  );

  const credentials = {
    region: "feishu",
    cookies: { session: "secret_cookie_val" },
    device_id: "dev_9",
  };
  await installCredentialsFile(dir, credentials);
  await writeConfigFile(configPath, {
    enabled: true,
    ownerId: "legacy_alias",
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [
      { name: "r1", agent: "coder", on: { command: "/coder" }, scope: "self", reply: "send" },
      { name: "dm-at", agent: "coder", on: { dm_mention: "me" }, dmKeyword: "请确认" },
      { name: "follow-up", agent: "coder", on: { mention_keyword: "待跟进" }, scope: "any", ownerSkipsKeyword: true },
    ],
  });

  const rel = await fetch(`${base}/reload`, { method: "POST", headers: auth }).then((r) => r.json());
  assert.equal(rel.ok, true);
  assert.equal(rel.state, "running");
  assert.equal(startedCount, 1);

  const stText = await fetch(`${base}/status`, { headers: auth }).then((r) => r.text());
  assert.equal(stText.includes("secret_cookie_val"), false);
  const st = JSON.parse(stText);
  assert.equal(st.credentials.valid, true);
  assert.equal(st.runtime.linkState, "up");
  assert.equal(st.warnings[0].code, "dm_mention_missing_user_id");

  const tm = await fetch(`${base}/test-match`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ text: "/coder inspect" }),
  }).then((r) => r.json());
  assert.equal(tm.ok, true);
  assert.equal(tm.matched, true);
  assert.equal(tm.plan.prompt, "inspect");

  const dmTest = (data) => fetch(`${base}/test-match`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ text: "请确认一下", ...data }),
  }).then((r) => r.json());
  const missing = await dmTest({ chatType: "p2p", atMe: true, owner: "legacy_alias" });
  assert.equal(missing.matched, false);
  assert.equal(missing.plan, null);
  assert.deepEqual(missing.warnings, st.warnings);
  assert.equal((await dmTest({ chatType: "group", atMe: true, senderRole: "login_owner" })).matched, false);

  await installCredentialsFile(dir, { ...credentials, user_id: "u_9" });
  const recovered = await fetch(`${base}/reload`, { method: "POST", headers: auth }).then((r) => r.json());
  assert.equal(recovered.state, "running");
  const ready = await dmTest({ chatType: "p2p", atMe: true, sender: "u_9" });
  assert.equal(ready.plan.rule, "dm-at");
  assert.deepEqual(ready.warnings, []);
  assert.deepEqual((await fetch(`${base}/status`, { headers: auth }).then((r) => r.json())).warnings, []);
  assert.equal((await dmTest({ chatType: "p2p", mentions: [{ id: "legacy_alias" }] })).matched, false);
  assert.equal((await dmTest({ chatType: "p2p", mentions: [{ id: "u_9" }] })).plan.rule, "dm-at");
  assert.equal((await dmTest({ chatType: "p2p", atMe: true, text: "看一下" })).matched, false);
  assert.equal((await dmTest({ chatType: "p2p", atMe: false })).matched, false);
  assert.equal((await dmTest({ chatType: "group", atMe: true })).matched, false);
  assert.equal((await dmTest({ chatType: "group", atMe: true, senderRole: "login_owner" })).plan.rule, "follow-up");
  assert.equal((await dmTest({ chatType: "group", atMe: true, senderRole: "peer" })).matched, false);
  assert.equal((await dmTest({ chatType: "group", senderRole: "login_owner" })).matched, false);
  assert.equal((await dmTest({ chatType: "topic_group", atMe: true, text: "待跟进" })).plan.rule, "follow-up");
  assert.equal((await dmTest({ chatType: "topic_group", text: "待跟进" })).matched, false);

  // Observed chats endpoint
  srv.observedChats.record("7000000000000000042", { isOwner: true, ts: 1700000000000, chatType: "p2p" });
  const ch = await fetch(`${base}/chats`, { headers: auth }).then((r) => r.json());
  assert.equal(ch.ok, true);
  assert.equal(ch.chats[0].chatId, "7000000000000000042");
  assert.equal(ch.chats[0].chatType, "p2p");

  // Logout removes private creds and transitions state
  const lo = await fetch(`${base}/logout`, { method: "POST", headers: auth }).then((r) => r.json());
  assert.equal(lo.ok, true);
  assert.equal(lo.removed, true);
  assert.equal(existsSync(join(dir, "private", "creds.json")), false);
  const stAfter = await fetch(`${base}/status`, { headers: auth }).then((r) => r.json());
  assert.equal(stAfter.credentials.valid, false);
});

test("the activity endpoint is authenticated, non-cacheable, and the only status route with message previews", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-activity-"));
  const configPath = join(dir, "config.json");
  const alias = "zhxiqi's cli";
  const botId = "cli_a1b2c3d4e5f60001";
  let engine;
  const srv = createUserChannelServer({
    pluginHome: dir,
    configPath,
    ledgerPath: join(dir, "ledger.json"),
    lockPath: join(dir, "user-channel.lock"),
    token: "test-host-token",
    autoStart: false,
    engineFactory(opts) {
      engine = new UserChannelEngine({
        ...opts,
        logFn() {},
        client: { async react() {}, async unreact() {}, async sendText() { return "reply-id"; } },
        executor: async (spec) => spec.botId === botId ? "fixture reply body" : "",
      });
      engine.runLoop = async () => {};
      return engine;
    },
  });
  t.after(async () => {
    await srv.stopService();
    srv.server.closeAllConnections?.();
    await new Promise((resolve) => srv.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) =>
    srv.server.once("error", reject).listen(0, "127.0.0.1", resolve)
  );
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const headers = { authorization: "Bearer test-host-token" };
  const getActivity = () => fetch(`${base}/activity`, { headers });
  assert.deepEqual(await (await getActivity()).json(), { ok: true, records: [] });

  await installCredentialsFile(dir, { cookies: { session: "fixture-private-cookie" }, device_id: "test-device" });
  await writeConfigFile(configPath, {
    enabled: true,
    ownerId: "owner",
    agents: { [alias]: { botId } },
    rules: [{ name: "test-rule", agent: alias, on: { command: "/test" } }],
  });
  assert.equal((await srv.reconcile()).ok, true);
  await engine.onMessages([
    { type: "TEXT", id: "irrelevant", chat: "chat-1", sender: "other", text: "unrelated text" },
    { type: "TEXT", id: "trigger-id", chat: "chat-1", chatType: "group", sender: "owner", text: "/test fixture prompt" },
  ]);
  await engine.waitIdle();

  const denied = await fetch(`${base}/activity`);
  assert.equal(denied.status, 401);
  assert.doesNotMatch(await denied.text(), /fixture prompt|fixture reply body/);
  assert.equal((await fetch(`${base}/activity`, { headers: { ...headers, origin: "https://evil.example" } })).status, 403);
  const allowed = await getActivity();
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("cache-control"), "no-store");
  const text = await allowed.text();
  assert.doesNotMatch(text, /fixture-private-cookie|unrelated text|test-host-token/);
  const { records } = JSON.parse(text);
  assert.equal(records.length, 1);
  assert.equal(records[0].rule, "test-rule");
  assert.equal(records[0].agent, alias);
  assert.equal(records[0].chatId, "chat-1");
  assert.equal(records[0].status, "replied");
  assert.equal(records[0].messagePreview, "/test fixture prompt");
  assert.equal(records[0].replyPreview, "fixture reply body");
  for (const route of ["/health", "/status"]) {
    const res = await fetch(`${base}${route}`, { headers });
    assert.equal(res.status, 200);
    assert.doesNotMatch(await res.text(), /fixture prompt|fixture reply body/);
  }
  assert.equal((await srv.reconcile()).ok, true);
  assert.deepEqual(await (await getActivity()).json(), { ok: true, records: [] }, "config reload clears in-memory records");
});

test("authenticated status enriches observed group names in the background without persisting them", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-group-names-"));
  const configPath = join(dir, "config.json");
  const groupId = "7000000000000000001";
  const peerId = "7000000000000000002";
  let engine;
  let finishLookup;
  const pending = new Promise((resolve) => { finishLookup = resolve; });
  const lookups = [];
  const srv = createUserChannelServer({
    pluginHome: dir,
    configPath,
    ledgerPath: join(dir, "ledger.json"),
    lockPath: join(dir, "user-channel.lock"),
    token: "group-test-token",
    autoStart: false,
    engineFactory(opts) {
      engine = new UserChannelEngine({
        ...opts,
        client: { async getGroupName(_creds, id) { lookups.push(id); return pending; } },
      });
      engine.runLoop = async () => {
        engine.linkState = "up";
        engine._credentials = { user_id: "fixture" };
      };
      return engine;
    },
  });
  t.after(async () => {
    finishLookup("");
    await srv.stopService();
    srv.server.closeAllConnections?.();
    if (srv.server.listening) await new Promise((resolve) => srv.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) =>
    srv.server.once("error", reject).listen(0, "127.0.0.1", resolve)
  );
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const headers = { authorization: "Bearer group-test-token" };
  const read = (route) => fetch(`${base}${route}`, { headers }).then((res) => res.json());
  await installCredentialsFile(dir, { cookies: { session: "fixture" }, device_id: "fixture", user_id: "fixture" });
  await writeConfigFile(configPath, {
    enabled: true,
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [{ name: "test-rule", agent: "coder", on: { command: "/test" } }],
  });
  assert.equal((await srv.reconcile()).ok, true);
  srv.observedChats.record(groupId, { chatType: "group", ts: 200 });
  srv.observedChats.record(peerId, { chatType: "p2p", ts: 100 });

  assert.equal((await fetch(`${base}/status`)).status, 401);
  await read("/health");
  const before = (await read("/chats")).chats;
  assert.deepEqual(lookups, [], "unauthenticated status, health and cache-only chats cannot start a group lookup");

  const first = await read("/status");
  assert.deepEqual(first.observedChats, before, "status does not block on the remote group lookup");
  assert.deepEqual(lookups, [groupId]);
  finishLookup("Fixture group title");
  await engine._groupNames._inFlight;
  const after = (await read("/status")).observedChats;
  assert.deepEqual(after, [{ ...before[0], chatName: "Fixture group title" }, before[1]]);
  assert.deepEqual((await read("/chats")).chats, after);
  assert.deepEqual(lookups, [groupId], "subsequent polls use the cache");

  await srv.observedChats.flush();
  const stored = JSON.parse(readFileSync(join(dir, "observed-chats.json"), "utf8"));
  assert.deepEqual(stored.chats, before, "group names are display-only metadata, not saved observations");
  engine.stop();
  assert.deepEqual((await read("/chats")).chats, before, "a stopped engine does not expose cached names");
});

test("HTTP host service drives QR login endpoints (/login/start, /login/select-tenant, /login/cancel) with fail-closed auth", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-srv-login-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let state = { status: "idle", region: "feishu", qrDataUrl: "", tenants: [], account: null, error: null };
  let capturedConfirm = null;

  const srv = createUserChannelServer({
    pluginHome: dir,
    configPath: join(dir, "config.json"),
    ledgerPath: join(dir, "ledger.json"),
    lockPath: join(dir, "user-channel.lock"),
    token: "login-token",
    autoStart: false,
    loginManagerFactory: ({ onConfirmed }) => {
      capturedConfirm = onConfirmed;
      return {
        getState: () => state,
        async start({ region }) {
          state = {
            status: "choose_tenant",
            region,
            qrDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            tenants: [{ userId: "u_t1", tenantName: "Org 1", userName: "Alice" }],
            account: null,
            error: null,
          };
          return state;
        },
        selectTenant(userId) {
          state = {
            status: "confirmed",
            region: state.region,
            qrDataUrl: "",
            tenants: [],
            account: { region: state.region, userId, userName: "Alice", tenantName: "Org 1" },
            error: null,
          };
          return { ok: true, userId, tenantName: "Org 1" };
        },
        cancel() {
          state = { status: "cancelled", region: state.region, qrDataUrl: "", tenants: [], account: null, error: null };
          return state;
        },
        stop() {},
      };
    },
  });
  await new Promise((res) => srv.server.listen(0, "127.0.0.1", res));
  t.after(async () => {
    await srv.stopService();
    srv.server.closeAllConnections?.();
    await new Promise((res) => srv.server.close(res));
  });

  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const auth = { authorization: "Bearer login-token", "content-type": "application/json" };

  // Unauthenticated login start rejected
  assert.equal((await fetch(`${base}/login/start`, { method: "POST" })).status, 401);

  const started = await fetch(`${base}/login/start`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ region: "lark" }),
  }).then((r) => r.json());
  assert.equal(started.ok, true);
  assert.equal(started.login.region, "lark");

  const picked = await fetch(`${base}/login/select-tenant`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ userId: "u_t1" }),
  }).then((r) => r.json());
  assert.equal(picked.ok, true);
  assert.equal(picked.login.status, "confirmed");

  await capturedConfirm({ region: "lark", userId: "u_t1", userName: "Alice", tenantName: "Org 1" });
  const cfgOnDisk = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  assert.equal(cfgOnDisk.region, "lark");

  const cancelled = await fetch(`${base}/login/cancel`, { method: "POST", headers: auth }).then((r) => r.json());
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.login.status, "cancelled");
});
