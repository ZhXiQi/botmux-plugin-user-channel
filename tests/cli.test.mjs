import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import cliCommands from "../src/cli/index.js";
import { installCredentialsFile } from "../src/core/config.js";
import { ObservedChatsStore } from "../src/core/observed-chats.js";
import { renderQrSvgDataUrl } from "../src/core/qr.js";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_RUNTIME = join(PLUGIN_ROOT, "dist", "user-channel", "dist");

async function dispatchHostCli(mod, homeDir, api, commandName, args = [], extraCtx = {}) {
  const exported = mod.default ?? mod;
  const handler = exported?.[commandName];
  const handlerCtx = {
    runtime: "cli",
    pluginId: "user-channel",
    pluginDir: join(homeDir, "dist"),
    packageName: "@yeyitech/botmux-plugin-user-channel",
    version: "0.2.0",
    manifest: { schemaVersion: 1, id: "user-channel" },
    args,
    api,
    ...extraCtx,
  };
  if (typeof handler === "function") return handler(handlerCtx, api);
  if (handler && typeof handler.run === "function") return handler.run(handlerCtx, api);
  throw new Error(`plugin_cli_handler_not_found:user-channel:${commandName}`);
}

function makeHostApi(homeDir) {
  let cfg = {};
  return {
    runtime: "cli",
    settingsPath: join(homeDir, "settings.json"),
    config: {
      get: () => cfg,
      replace: (next) => {
        cfg = next;
      },
    },
  };
}

test("built CLI manifest and exports satisfy Botmux host run(ctx, api) contract", async () => {
  const manifest = JSON.parse(readFileSync(join(DIST_RUNTIME, "cli", "commands.json"), "utf8"));
  const builtMod = await import(pathToFileURL(join(DIST_RUNTIME, "cli", "index.js")).href);
  const exported = builtMod.default ?? builtMod;

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.commands.length, 12);
  for (const entry of manifest.commands) {
    const handler = exported[entry.name];
    const valid = typeof handler === "function" || (handler && typeof handler.run === "function");
    assert.equal(valid, true, `command ${entry.name} must export function or { run(ctx, api) }`);
  }
});

test("all 12 CLI commands run via host contract, including login, logout, chats, and 0600 creds", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "user-channel-cli-"));
  const pluginHome = join(sandbox, "plugins", "user-channel");
  mkdirSync(join(pluginHome, "dist"), { recursive: true });
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const prevEnvHome = process.env.BOTMUX_PLUGIN_HOME;
  delete process.env.BOTMUX_PLUGIN_HOME;
  t.after(() => {
    if (prevEnvHome === undefined) delete process.env.BOTMUX_PLUGIN_HOME;
    else process.env.BOTMUX_PLUGIN_HOME = prevEnvHome;
  });

  const api = makeHostApi(pluginHome);
  const run = (cmd, args = [], extraCtx = {}) =>
    dispatchHostCli({ default: cliCommands }, pluginHome, api, cmd, args, extraCtx);

  // 1. Built-in QR login with mocked session (multi-tenant selected via --tenant)
  let printed = "";
  let selectedTenantId = "";
  const loginOut = await run("user-channel:login", ["--region", "lark", "--tenant", "2"], {
    _write: (s) => {
      printed += s;
    },
    _loginSessionFactory: ({ pluginHome: h, region, onStateChange }) => ({
      async init() {
        return {
          status: "waiting",
          region,
          qrDataUrl: renderQrSvgDataUrl('{"qrlogin":{"token":"mock_tok"}}'),
        };
      },
      renderTerminalQr() {
        return "██ MOCK QR ██";
      },
      selectTenant(uid) {
        selectedTenantId = uid;
      },
      async pollUntilDone() {
        onStateChange({ status: "scanned", scannedUser: { name: "Bob" } });
        onStateChange({
          status: "choose_tenant",
          tenants: [
            { userId: "u_1", tenantName: "Alpha" },
            { userId: "u_2", tenantName: "Beta" },
          ],
        });
        await installCredentialsFile(h, {
          region,
          cookies: { session: "cli_secret_cookie" },
          device_id: "dev_cli",
          user_id: selectedTenantId || "u_2",
          user_name: "Bob",
          tenant_name: "Beta",
        });
        return {
          status: "confirmed",
          account: { region, userId: selectedTenantId || "u_2", userName: "Bob", tenantName: "Beta" },
        };
      },
      cancel() {},
    }),
  });
  assert.match(printed, /MOCK QR/);
  assert.match(printed, /已扫码（Bob）/);
  assert.equal(selectedTenantId, "u_2");
  assert.match(loginOut, /登录成功：Bob @Beta \(u_2\)/);
  assert.equal(loginOut.includes("cli_secret_cookie"), false);
  // Temp login-qr.svg must be cleaned up after completion
  assert.equal(existsSync(join(pluginHome, "private", "login-qr.svg")), false);
  assert.equal(api.config.get().region, "lark");

  // 2. Logout clears private credentials
  const logoutOut = await run("user-channel:logout");
  assert.match(logoutOut, /已清除私有会话凭据/);
  assert.equal(existsSync(join(pluginHome, "private", "creds.json")), false);

  // 3. Import credentials securely into pluginHome/private/creds.json
  const srcCreds = join(sandbox, "import-creds.json");
  writeFileSync(
    srcCreds,
    JSON.stringify({ region: "feishu", cookies: { session: "opaque_secret" }, device_id: "dev_1", user_id: "u_1" }),
    "utf8"
  );
  const credsOut = await run("user-channel:creds-set", ["--file", srcCreds]);
  assert.match(credsOut, /已安全导入凭据/);
  assert.equal(credsOut.includes("opaque_secret"), false);
  const privateCreds = join(pluginHome, "private", "creds.json");
  assert.equal(existsSync(privateCreds), true);
  assert.equal(statSync(privateCreds).mode & 0o777, 0o600);

  // 4. Add agent & rules
  assert.match(
    await run("user-channel:agent-add", ["--name", "coder", "--bot", "cli_a1b2c3d4e5f60001", "--timeout", "300"]),
    /已新增 Agent coder/
  );
  assert.match(
    await run("user-channel:rule-add", ["--name", "r1", "--agent", "coder", "--command", "/coder", "--reply", "send"]),
    /已新增规则 r1/
  );
  assert.match(
    await run("user-channel:configure", ["--enable", "--owner", "u_1", "--context", "6"]),
    /enabled=true/
  );

  // 5. Observed chats discovery
  const chatStore = new ObservedChatsStore(join(pluginHome, "observed-chats.json"));
  chatStore.record("7000000000000000099", { isOwner: true, ts: 1700000000000 });
  await chatStore.flush();
  const chatsRes = JSON.parse(await run("user-channel:chats", ["--limit", "5"]));
  assert.equal(chatsRes.count, 1);
  assert.equal(chatsRes.chats[0].chatId, "7000000000000000099");

  // 6. Dry-run test-match
  const matchRes = JSON.parse(await run("user-channel:test-match", ["--text", "/coder fix bug"]));
  assert.equal(matchRes.matched, true);
  assert.equal(matchRes.plan.agent, "coder");
  assert.equal(matchRes.plan.prompt, "fix bug");

  assert.match(
    await run("user-channel:rule-add", ["--name", "dm-at", "--agent", "coder", "--dm-mention"]),
    /已新增规则 dm-at/
  );
  const dmTest = (args) => run("user-channel:test-match", ["--text", "@我 帮我检查", ...args]).then(JSON.parse);
  assert.equal((await dmTest(["--chat-type", "p2p", "--at-me"])).plan.rule, "dm-at");
  assert.equal((await dmTest(["--chat-type", "p2p"])).matched, false);
  assert.equal((await dmTest(["--chat-type", "group", "--at-me"])).matched, false);
  assert.equal((await dmTest(["--chat-type", "p2p", "--sender", "u_1", "--at-me"])).plan?.rule, "dm-at");
  assert.equal((await dmTest(["--chat-type", "p2p", "--sender", "u_1"])).matched, false);
  assert.match(
    await run("user-channel:rule-add", ["--name", "dm-edit", "--agent", "coder", "--dm-mention", "--reply", "edit"]),
    /dm_mention requires scope=any and reply=send/
  );

  // 7. Status & rules never echo secrets
  const statusStr = await run("user-channel:status");
  assert.equal(statusStr.includes("opaque_secret"), false);
  const status = JSON.parse(statusStr);
  assert.equal(status.config.enabled, true);
  assert.equal(status.credentials.valid, true);
  assert.equal(status.observedChatsCount, 1);

  const rulesOut = JSON.parse(await run("user-channel:rules"));
  assert.deepEqual(rulesOut.rules.map(({ on }) => on), [{ command: "/coder" }, { dm_mention: "me" }]);
  assert.deepEqual(rulesOut.rules[1].chats, []);
  assert.deepEqual(rulesOut.rules[1].senders, []);

  // 8. Remove rule & agent
  assert.match(await run("user-channel:rule-remove", ["r1"]), /已删除规则 r1/);
  assert.match(await run("user-channel:rule-remove", ["dm-at"]), /已删除规则 dm-at/);
  assert.match(await run("user-channel:agent-remove", ["coder"]), /已移除 Agent coder/);
});

test("CLI accepts a quoted alias for adding, updating, matching, and removing an Agent", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "user-channel-cli-alias-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const api = makeHostApi(home);
  const run = (cmd, args) => dispatchHostCli(cliCommands, home, api, `user-channel:${cmd}`, args);
  const alias = "zhxiqi's cli";
  const botId = "cli_a1b2c3d4e5f60001";

  assert.match(await run("agent-add", ["--name", "--bot", botId]), /无效或缺失 --name/);
  assert.match(await run("agent-add", ["--name", "__proto__", "--bot", botId]), /无效或缺失 --name/);
  assert.match(await run("agent-add", ["--name", alias, "--bot", alias]), /无效或缺失 --bot/);
  assert.match(await run("agent-add", ["--name", ` ${alias} `, "--bot", botId]), /已新增 Agent/);
  assert.match(await run("agent-add", [`--name=${alias}`, "--timeout", "300"]), /已更新 Agent/);
  assert.equal(api.config.get().agents[alias].botId, botId);
  assert.equal(api.config.get().agents[alias].timeoutSeconds, 300);

  const rule = ["--name", "alias-test", "--agent", alias];
  assert.match(await run("rule-add", [...rule, "--command", "/has space"]), /无效的 --command/);
  assert.match(await run("rule-add", [...rule, "--command", "/coder"]), /已新增规则/);
  const match = JSON.parse(await run("test-match", ["--text", "/coder verify"]));
  assert.equal(match.plan.agent, alias);
  assert.equal(match.plan.prompt, "verify");
  assert.match(await run("agent-remove", [alias]), /已移除 Agent/);
  assert.deepEqual(api.config.get().agents, {});
  assert.deepEqual(api.config.get().rules, []);
});

test("changing a DM mention to a legacy trigger requires an explicit opt-in to scope any", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "user-channel-rule-scope-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const api = makeHostApi(home);
  const run = (cmd, args) => dispatchHostCli(cliCommands, home, api, cmd, args, { pluginHome: home });
  const original = {
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [
      { name: "dm-at", agent: "coder", on: { dm_mention: "me" }, scope: "any", reply: "send" },
      { name: "other", agent: "coder", on: { command: "/other" }, scope: "any", chats: ["allowed"] },
    ],
  };

  for (const trigger of [["--command", "/inspect"], ["--mention"], ["--keyword", "inspect"]]) {
    api.config.replace(original);
    assert.match(await run("user-channel:rule-add", ["--name", "dm-at", ...trigger]), /已更新规则 dm-at/);
    assert.equal(api.config.get().rules[0].scope, "self");
    assert.equal(api.config.get().rules[1].name, "other", "rule order is unchanged");
  }
  api.config.replace(original);
  await run("user-channel:rule-add", ["--name", "dm-at", "--command", "/inspect", "--scope", "any"]);
  assert.equal(api.config.get().rules[0].scope, "any");
  await run("user-channel:rule-add", ["--name", "other", "--description", "updated"]);
  assert.equal(api.config.get().rules[1].scope, "any", "ordinary rule edits retain their scope");
  assert.deepEqual(api.config.get().rules[1].chats, ["allowed"]);
});

test("CLI warns when a DM mention has no login user ID and does not synthesize a successful match", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "user-channel-missing-id-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const api = makeHostApi(home);
  const run = (cmd, args) => dispatchHostCli(cliCommands, home, api, cmd, args, { pluginHome: home });
  api.config.replace({
    ownerId: "legacy_alias",
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [{ name: "legacy", agent: "coder", on: { command: "/legacy" } }],
  });
  const credentials = { cookies: { session: "fixture_secret" }, device_id: "fixture_device" };
  await installCredentialsFile(home, credentials);
  const added = await run("user-channel:rule-add", ["--name", "dm-at", "--agent", "coder", "--dm-mention"]);
  assert.match(added, /已新增规则 dm-at/);
  assert.match(added, /user_id/);
  const enabled = await run("user-channel:configure", ["--enable"]);
  assert.match(enabled, /enabled=true/);
  assert.match(enabled, /user_id/);

  const testDm = (args = []) =>
    run("user-channel:test-match", ["--chat-type", "p2p", "--at-me", "--text", "检查", ...args]).then(JSON.parse);
  const missing = await testDm();
  assert.equal(missing.matched, false);
  assert.equal(missing.plan, null);
  assert.equal(missing.warnings[0].code, "dm_mention_missing_user_id");
  assert.equal(JSON.stringify(missing).includes("fixture_secret"), false);
  const status = JSON.parse(await run("user-channel:status"));
  assert.equal(status.credentials.valid, true, "valid session is not invalidated by the missing ID");
  assert.deepEqual(status.warnings, missing.warnings);
  const legacy = JSON.parse(await run("user-channel:test-match", ["--text", "/legacy check"]));
  assert.equal(legacy.plan.rule, "legacy");

  await installCredentialsFile(home, { ...credentials, user_id: "  " });
  assert.equal((await testDm()).matched, false);
  await installCredentialsFile(home, { ...credentials, user_id: "login_owner" });
  const ready = await testDm(["--sender", "login_owner"]);
  assert.equal(ready.plan.rule, "dm-at");
  assert.deepEqual(ready.warnings, []);
});

test("CLI creates and dry-runs a combined mention and keyword rule as a single trigger", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "user-channel-mention-keyword-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const api = makeHostApi(home);
  const run = (cmd, args) => dispatchHostCli(cliCommands, home, api, cmd, args, { pluginHome: home });
  api.config.replace({ agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } } });
  const args = ["--name", "at-follow-up", "--agent", "coder", "--mention-keyword"];
  assert.match(await run("user-channel:rule-add", args), /非空关键词/);
  assert.match(await run("user-channel:rule-add", [...args, " 待跟进 ", "--mention"]), /只能指定一种触发器/);
  assert.equal(api.config.get().rules, undefined);
  assert.match(await run("user-channel:rule-add", [...args, " 待跟进 "]), /已新增规则 at-follow-up[\s\S]*user_id/);
  assert.deepEqual(api.config.get().rules[0].on, { mention_keyword: "待跟进" });
  assert.equal(api.config.get().rules[0].scope, "self");

  const trial = (text, ...flags) => run("user-channel:test-match",
    ["--chat-type", "group", "--text", text, ...flags]).then(JSON.parse);
  const missing = await trial("待跟进", "--at-me");
  assert.equal(missing.matched, false);
  assert.equal(missing.warnings[0].code, "mention_keyword_missing_user_id");
  await installCredentialsFile(home, { cookies: { session: "fixture" }, device_id: "dev", user_id: "self" });
  const matched = await trial("待跟进", "--at-me");
  assert.equal(matched.plan.rule, "at-follow-up");
  assert.deepEqual(matched.warnings, []);
  assert.equal((await trial("待跟进")).matched, false);
  assert.equal((await trial("普通消息", "--at-me")).matched, false);
  assert.equal((await trial("待跟进", "--at-me", "--sender", "peer")).matched, false);
  const edit = (...args) => run("user-channel:rule-add", ["--name", "at-follow-up", ...args]);
  await edit("--scope", "any");
  assert.equal((await trial("待跟进", "--at-me", "--sender", "peer")).plan.rule, "at-follow-up");

  const flag = "--owner-skips-keyword";
  const before = api.config.get();
  assert.match(await edit(`${flag}=yes`), /只接受 true 或 false/);
  assert.match(await edit("--dm-mention", flag), /仅适用于 mention_keyword/);
  assert.strictEqual(api.config.get(), before);
  assert.match(await edit(`${flag}=true`), /ownerSkipsKeyword=true/);
  assert.deepEqual(api.config.get().rules[0].on, { mention_keyword: "待跟进" });
  assert.equal((await trial("普通消息", "--at-me", "--sender-role", "login_owner")).plan.rule, "at-follow-up");
  assert.equal((await trial("普通消息", "--at-me", "--sender-role", "peer")).matched, false);
  assert.equal((await trial("普通消息", "--sender-role", "login_owner")).matched, false);
  await edit("--description", "keep the option");
  assert.equal(api.config.get().rules[0].ownerSkipsKeyword, true);
  assert.match(await edit(`${flag}=false`), /ownerSkipsKeyword=false/);
  assert.equal(Object.hasOwn(api.config.get().rules[0], "ownerSkipsKeyword"), false);
  assert.equal((await trial("普通消息", "--at-me", "--sender-role", "login_owner")).matched, false);

  assert.match(await edit(flag), /ownerSkipsKeyword=true/);
  assert.match(await edit("--dm-mention"), /已更新规则/);
  assert.equal(Object.hasOwn(api.config.get().rules[0], "ownerSkipsKeyword"), false);
});

test("CLI can add, update, preserve and explicitly clear the optional DM keyword", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "user-channel-dm-keyword-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const api = makeHostApi(home);
  api.config.replace({ agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } } });
  await installCredentialsFile(home, { cookies: { session: "fixture" }, device_id: "dev", user_id: "self" });
  const run = (cmd, args) => dispatchHostCli(cliCommands, home, api, cmd, args, { pluginHome: home });
  const edit = (...args) => run("user-channel:rule-add", ["--name", "dm-opt", ...args]);
  const rule = () => api.config.get().rules?.[0];
  const trial = (text, chatType, ...flags) => run("user-channel:test-match",
    ["--chat-type", chatType, "--text", text, ...flags]).then(JSON.parse);

  assert.match(await edit("--agent", "coder", "--dm-mention", "--dm-keyword"), /需要填写关键词/);
  assert.match(await edit("--agent", "coder", "--keyword", "OPS", "--dm-keyword", "OPS"), /仅适用于 dm_mention/);
  assert.equal(rule(), undefined);
  assert.match(await edit("--agent", "coder", "--dm-mention", "--dm-keyword", " OPS "), /已新增规则/);
  assert.deepEqual(rule().on, { dm_mention: "me" });
  assert.equal(rule().dmKeyword, "OPS");
  assert.equal((await trial("OPS 请确认", "p2p", "--at-me")).plan.rule, "dm-opt");
  assert.equal((await trial("请确认", "p2p", "--at-me")).matched, false);
  assert.equal((await trial("OPS 请确认", "p2p")).matched, false);
  assert.equal((await trial("OPS 请确认", "group", "--at-me")).matched, false);

  assert.match(await edit("--description", "keep keyword"), /已更新规则/);
  assert.equal(rule().dmKeyword, "OPS");
  assert.match(await edit("--dm-keyword", " 待跟进 "), /已更新规则/);
  assert.equal(rule().dmKeyword, "待跟进");
  assert.equal((await trial("OPS 请确认", "p2p", "--at-me")).matched, false);
  assert.equal((await trial("待跟进：请确认", "p2p", "--at-me")).plan.rule, "dm-opt");
  assert.match(await edit("--dm-keyword="), /已更新规则/);
  assert.equal(Object.hasOwn(rule(), "dmKeyword"), false);
  assert.equal((await trial("请确认", "p2p", "--at-me")).plan.rule, "dm-opt");

  await edit("--dm-keyword", "OPS");
  assert.match(await edit("--mention"), /已更新规则/);
  assert.deepEqual(rule().on, { mention: "me" });
  assert.equal(Object.hasOwn(rule(), "dmKeyword"), false);
});
