import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { installCredentialsFile, writeConfigFile } from "../src/core/config.js";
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
    ],
  });

  assert.equal(saved.enabled, true);
  assert.equal(saved.region, "lark");
  assert.equal(saved.context_messages, 50);
  assert.equal(saved.agents.length, 1);
  assert.equal(saved.rules.length, 1);
  assert.ok(saved.rejected.some((r) => r.includes("invalid bot_id")));
  assert.ok(saved.rejected.some((r) => r.includes("unknown agent")));

  // Enabling with zero rules auto-disables
  const disabled = saveSettings(api, { enabled: true, agents: [], rules: [] });
  assert.equal(disabled.enabled, false);
  assert.ok(disabled.rejected.length > 0);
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

  await installCredentialsFile(dir, {
    region: "feishu",
    cookies: { session: "secret_cookie_val" },
    device_id: "dev_9",
    user_id: "u_9",
  });
  await writeConfigFile(configPath, {
    enabled: true,
    ownerId: "u_9",
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [{ name: "r1", agent: "coder", on: { command: "/coder" }, scope: "self", reply: "send" }],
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

  const tm = await fetch(`${base}/test-match`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ text: "/coder inspect" }),
  }).then((r) => r.json());
  assert.equal(tm.ok, true);
  assert.equal(tm.matched, true);
  assert.equal(tm.plan.prompt, "inspect");

  // Observed chats endpoint
  srv.observedChats.record("7000000000000000042", { isOwner: true, ts: 1700000000000 });
  const ch = await fetch(`${base}/chats`, { headers: auth }).then((r) => r.json());
  assert.equal(ch.ok, true);
  assert.equal(ch.chats[0].chatId, "7000000000000000042");

  // Logout removes private creds and transitions state
  const lo = await fetch(`${base}/logout`, { method: "POST", headers: auth }).then((r) => r.json());
  assert.equal(lo.ok, true);
  assert.equal(lo.removed, true);
  assert.equal(existsSync(join(dir, "private", "creds.json")), false);
  const stAfter = await fetch(`${base}/status`, { headers: auth }).then((r) => r.json());
  assert.equal(stAfter.credentials.valid, false);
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
