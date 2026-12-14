/**
 * Host service for Botmux User Channel plugin.
 *
 * Exposes loopback-only HTTP endpoints on `127.0.0.1:9364` (overridable via `PORT`):
 *   GET  /health      -> minimal liveness & state (no secrets)
 *   GET  /status      -> redacted config summary, link state, and counters (fail-closed Bearer auth)
 *   POST /reload      -> hot-reload `config.json` and reconcile listener (fail-closed Bearer auth)
 *   POST /test-match  -> dry-run trigger rule matcher without hitting network (fail-closed Bearer auth)
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1`.
 * - Validates `Host` (loopback only) and rejects any `Origin` header on privileged routes.
 * - Fails closed (`503 auth_token_unconfigured`) when `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` is absent,
 *   and compares Bearer tokens with `crypto.timingSafeEqual`.
 * - Enforces a single active WebSocket listener per plugin home via `user-channel.lock`.
 */
import { timingSafeEqual } from "node:crypto";
import { watch } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectCredentialsFile,
  readConfigFile,
  resolveCredentialsPath,
  validateConfig,
} from "../core/config.js";
import { acquireInstanceLock, MessageLedger } from "../core/ledger.js";
import { compileRules, DEFAULT_SUFFIX, matchMessage } from "../core/rules.js";
import { UserChannelEngine } from "../core/channel.js";

const PORT = Number(process.env.PORT || 9364);
const TOKEN = process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN || "";
const HOME = process.env.BOTMUX_PLUGIN_HOME || ".";
const CONFIG_PATH = join(HOME, "config.json");
const LEDGER_PATH = join(HOME, "ledger.json");
const LOCK_PATH = join(HOME, "user-channel.lock");

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const MAX_BODY_BYTES = 32 * 1024;

function log(event, fields = {}) {
  process.stdout.write(
    JSON.stringify({ ts: new Date().toISOString(), plugin: "user-channel", event, ...fields }) + "\n"
  );
}

function sendJson(res, code, body) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function tokensEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAllowedLoopbackHost(hostHeader) {
  if (!hostHeader) return true;
  return LOOPBACK_HOST_RE.test(String(hostHeader).trim());
}

function parseBearerToken(authHeader) {
  const raw = String(authHeader || "");
  if (!raw.startsWith("Bearer ")) return "";
  return raw.slice(7);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("body_too_large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("invalid_json"), { statusCode: 400 });
  }
}

export function createUserChannelServer({
  pluginHome = HOME,
  configPath = CONFIG_PATH,
  ledgerPath = LEDGER_PATH,
  lockPath = LOCK_PATH,
  token = TOKEN,
  engineFactory = null,
  autoStart = true,
} = {}) {
  const expectedToken = String(token || "").trim();
  const ledger = new MessageLedger(ledgerPath);
  const runtime = {
    state: "idle",
    linkState: "down",
    credentialsReady: false,
    lastError: "",
  };

  let engine = null;
  let instanceLock = null;
  let configWatcher = null;
  let watchDebounce = null;
  let stopped = false;
  let reconcileInFlight = Promise.resolve();

  async function stopEngine() {
    if (engine) {
      engine.stop();
      engine = null;
    }
    if (instanceLock) {
      await instanceLock.release();
      instanceLock = null;
    }
    runtime.linkState = "down";
  }

  async function _reconcileNow() {
    const cfg = await readConfigFile(configPath, { createIfMissing: true });
    const credsPath = resolveCredentialsPath(cfg, pluginHome);
    const credsInfo = await inspectCredentialsFile(credsPath);
    runtime.credentialsReady = Boolean(credsInfo.valid);

    if (!cfg.enabled) {
      await stopEngine();
      runtime.state = "paused";
      runtime.lastError = "";
      return { ok: true, state: runtime.state };
    }

    const errors = validateConfig(cfg);
    if (errors.length) {
      await stopEngine();
      runtime.state = "misconfigured";
      runtime.lastError = errors.join("; ");
      return { ok: false, state: runtime.state, reason: runtime.lastError };
    }

    if (!credsInfo.valid) {
      await stopEngine();
      runtime.state = "credentials_missing";
      runtime.lastError = `credentials_not_ready:${credsInfo.reason}`;
      return { ok: false, state: runtime.state, reason: runtime.lastError };
    }

    await stopEngine();
    instanceLock = await acquireInstanceLock(lockPath);
    if (!instanceLock) {
      runtime.state = "lock_held_elsewhere";
      runtime.lastError = "another instance owns the user-channel session";
      log("lock_busy", { lockPath });
      return { ok: false, state: runtime.state, reason: runtime.lastError };
    }

    const nextEngine = engineFactory
      ? engineFactory({ config: cfg, credentialsPath: credsPath, ledger, logFn: log })
      : new UserChannelEngine({ config: cfg, credentialsPath: credsPath, ledger, logFn: log });
    engine = nextEngine;
    runtime.state = "running";
    runtime.lastError = "";

    nextEngine.runLoop().catch((err) => {
      if (engine === nextEngine) {
        runtime.lastError = `${err?.name || "Error"}:${String(err?.message || err).slice(0, 140)}`;
        runtime.state = "error";
      }
    });
    return { ok: true, state: runtime.state };
  }

  function reconcile() {
    reconcileInFlight = reconcileInFlight.then(
      () => (stopped ? { ok: false, state: "stopped" } : _reconcileNow()),
      () => (stopped ? { ok: false, state: "stopped" } : _reconcileNow())
    );
    return reconcileInFlight;
  }

  function startConfigWatcher() {
    if (!autoStart || configWatcher) return;
    const targetName = basename(configPath);
    try {
      configWatcher = watch(dirname(configPath), (_eventType, filename) => {
        if (stopped) return;
        if (filename && String(filename) !== targetName) return;
        if (watchDebounce) clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => {
          watchDebounce = null;
          reconcile().catch(() => {});
        }, 250);
        watchDebounce.unref?.();
      });
      configWatcher.on?.("error", () => {});
    } catch {
      configWatcher = null;
    }
  }

  const server = createServer(async (req, res) => {
    if (!isAllowedLoopbackHost(req.headers.host)) {
      return sendJson(res, 403, { error: "forbidden_host" });
    }

    let url;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      return sendJson(res, 400, { error: "invalid_url" });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const cfg = await readConfigFile(configPath, { createIfMissing: true });
      return sendJson(res, 200, {
        ok: true,
        enabled: cfg.enabled,
        state: runtime.state,
        linkState: engine?.linkState || runtime.linkState,
        credentialsReady: runtime.credentialsReady,
        authConfigured: Boolean(expectedToken),
        lastError: engine?.lastError || runtime.lastError || null,
      });
    }

    if (req.headers.origin) {
      return sendJson(res, 403, { error: "forbidden_origin" });
    }

    if (!expectedToken) {
      return sendJson(res, 503, { error: "auth_token_unconfigured" });
    }

    if (!tokensEqual(parseBearerToken(req.headers.authorization), expectedToken)) {
      return sendJson(res, 401, { error: "unauthorized" });
    }

    if (req.method === "GET" && url.pathname === "/status") {
      const cfg = await readConfigFile(configPath, { createIfMissing: true });
      const credsPath = resolveCredentialsPath(cfg, pluginHome);
      const credsInfo = await inspectCredentialsFile(credsPath);
      return sendJson(res, 200, {
        ok: true,
        runtime: {
          state: runtime.state,
          linkState: engine?.linkState || runtime.linkState,
          lastError: engine?.lastError || runtime.lastError || null,
          stats: engine?.stats || { messagesObserved: 0, matched: 0, replied: 0, failed: 0 },
          recentEvents: engine?.recentEvents?.slice(-10) || [],
        },
        credentials: {
          configured: credsInfo.exists,
          valid: credsInfo.valid,
          region: credsInfo.region || cfg.region,
          reason: credsInfo.valid ? null : credsInfo.reason,
        },
        config: {
          enabled: cfg.enabled,
          region: cfg.region,
          ownerId: cfg.ownerId || "(from-credentials)",
          contextMessages: cfg.contextMessages,
          quoteFooter: cfg.quoteFooter,
          agentsCount: Object.keys(cfg.agents).length,
          agents: Object.fromEntries(
            Object.entries(cfg.agents).map(([k, v]) => [
              k,
              { botId: v.botId, model: v.model, timeoutSeconds: v.timeoutSeconds, badgeReaction: v.badgeReaction },
            ])
          ),
          rulesCount: cfg.rules.length,
          rules: cfg.rules,
        },
        ledgerSize: await ledger.size(),
      });
    }

    if (req.method === "POST" && url.pathname === "/reload") {
      const outcome = await reconcile();
      return sendJson(res, outcome.ok ? 200 : 400, outcome);
    }

    if (req.method === "POST" && url.pathname === "/test-match") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const cfg = await readConfigFile(configPath, { createIfMissing: true });
      let rules;
      try {
        rules = compileRules(cfg);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
      const owner = String(body.owner || cfg.ownerId || "owner_self");
      const msg = {
        id: "dry_run_msg",
        type: "TEXT",
        text: String(body.text || ""),
        sender: String(body.sender ?? owner),
        chat: String(body.chat || ""),
        mentions: Array.isArray(body.mentions) ? body.mentions : [],
        atMe: Boolean(body.atMe),
      };
      const tails = cfg.quoteFooter ? [cfg.suffix || DEFAULT_SUFFIX, cfg.quoteFooter] : [cfg.suffix || DEFAULT_SUFFIX];
      const plan = matchMessage(msg, rules, owner, tails);
      return sendJson(res, 200, { ok: true, matched: Boolean(plan), plan });
    }

    return sendJson(res, 404, { error: "not_found" });
  });

  async function startService() {
    if (!autoStart || stopped) return;
    await reconcile();
    startConfigWatcher();
  }

  async function stopService() {
    stopped = true;
    if (watchDebounce) {
      clearTimeout(watchDebounce);
      watchDebounce = null;
    }
    if (configWatcher) {
      try {
        configWatcher.close();
      } catch {
        // Ignore watcher close errors.
      }
      configWatcher = null;
    }
    await stopEngine();
  }

  return { server, ledger, reconcile, startService, stopService };
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, startService, stopService } = createUserChannelServer();
  const shutdown = (sig) => {
    log("shutdown_signal", { signal: sig });
    stopService()
      .catch(() => {})
      .finally(() => server.close(() => process.exit(0)));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  server.listen(PORT, "127.0.0.1", () => {
    log("listening", { host: "127.0.0.1", port: PORT });
    startService().catch((err) => log("start_error", { error: String(err?.message || err) }));
  });
}
