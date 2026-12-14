import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import cliCommands from "../src/cli/index.js";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_RUNTIME = join(PLUGIN_ROOT, "dist", "user-channel", "dist");

async function dispatchHostCli(mod, homeDir, api, commandName, args = []) {
  const exported = mod.default ?? mod;
  const handler = exported?.[commandName];
  const handlerCtx = {
    runtime: "cli",
    pluginId: "user-channel",
    pluginDir: join(homeDir, "dist"),
    packageName: "@yeyitech/botmux-plugin-user-channel",
    version: "0.1.2",
    manifest: { schemaVersion: 1, id: "user-channel" },
    args,
    api,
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
  assert.equal(manifest.commands.length, 9);
  for (const entry of manifest.commands) {
    const handler = exported[entry.name];
    const valid = typeof handler === "function" || (handler && typeof handler.run === "function");
    assert.equal(valid, true, `command ${entry.name} must export function or { run(ctx, api) }`);
  }
});

test("all 9 CLI commands run via host contract, resolve pluginHome from pluginDir/settingsPath, and install 0600 creds", async (t) => {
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
  const run = (cmd, args = []) => dispatchHostCli({ default: cliCommands }, pluginHome, api, cmd, args);

  // Import credentials securely into pluginHome/private/creds.json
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

  // Add agent & rules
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

  // Dry-run test-match
  const matchRes = JSON.parse(await run("user-channel:test-match", ["--text", "/coder fix bug"]));
  assert.equal(matchRes.matched, true);
  assert.equal(matchRes.plan.agent, "coder");
  assert.equal(matchRes.plan.prompt, "fix bug");

  // Status & rules never echo secrets
  const statusStr = await run("user-channel:status");
  assert.equal(statusStr.includes("opaque_secret"), false);
  const status = JSON.parse(statusStr);
  assert.equal(status.config.enabled, true);
  assert.equal(status.credentials.valid, true);

  const rulesOut = JSON.parse(await run("user-channel:rules"));
  assert.equal(rulesOut.rules.length, 1);

  // Remove rule & agent
  assert.match(await run("user-channel:rule-remove", ["r1"]), /已删除规则 r1/);
  assert.match(await run("user-channel:agent-remove", ["coder"]), /已移除 Agent coder/);
});
