/**
 * Configuration schema, validation, and atomic 0600 persistence for User Channel.
 *
 * Safe by default: `enabled: false`, `scope: "self"`, and credentials are kept
 * strictly in a private `0600` file (never embedded in `config.json` or echoed).
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEFAULT_SUFFIX, DM_MENTION, MENTION_KEYWORD, compileRules, RuleError } from "./rules.js";
import { validateCredentialsObject } from "./client.js";

export const APP_ID_RE = /^cli_[a-zA-Z0-9]{4,64}$/;
// An alias is a display label and a JSON key, not a command or a Bot ID.
export const AGENT_NAME_RE = /^(?!__proto__$)[^\p{C}\p{Zl}\p{Zp}]{1,64}$/u;
export const RULE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const ALLOWED_REGIONS = new Set(["feishu", "lark"]);
export const ALLOWED_EFFORTS = new Set(["", "low", "medium", "high", "xhigh", "max", "ultra"]);

export const DEFAULTS = Object.freeze({
  enabled: false,
  region: "feishu",
  ownerId: "",
  credentialsPath: "",
  contextMessages: 8,
  quoteFooter: "🤖 AI Reply",
  suffix: DEFAULT_SUFFIX,
  editProgressText: "",
  agents: {},
  rules: [],
});

export function normalizeAgentName(value) {
  return typeof value === "string" ? value.trim() : "";
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function uniqueStrings(raw, maxLen = 128) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const val = String(item ?? "").trim().slice(0, maxLen);
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

export function normalizeAgentSpec(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const effort = String(src.reasoningEffort ?? src.reasoning_effort ?? "").trim().toLowerCase();
  return {
    botId: String(src.botId ?? src.bot_id ?? "").trim(),
    workingDir: String(src.workingDir ?? src.working_dir ?? "").trim().slice(0, 512),
    model: String(src.model ?? "").trim().slice(0, 128),
    reasoningEffort: ALLOWED_EFFORTS.has(effort) ? effort : "",
    timeoutSeconds: clampInt(src.timeoutSeconds ?? src.timeout_seconds, 600, 30, 3600),
    badgeReaction: String(src.badgeReaction ?? src.badge_reaction ?? "").trim().slice(0, 64),
  };
}

function normalizeAgents(rawAgents) {
  if (!rawAgents || typeof rawAgents !== "object" || Array.isArray(rawAgents)) return {};
  const entries = Object.entries(rawAgents).map(([name, spec]) => [name, normalizeAgentSpec(spec)]);
  const trimmed = entries.map(([name, spec]) => [normalizeAgentName(name), spec]);
  // Keep colliding raw keys for validation instead of silently selecting a different Bot.
  const unique = new Set(trimmed.map(([name]) => name)).size === trimmed.length;
  return Object.fromEntries(unique ? trimmed : entries);
}

export function normalizeRuleEntry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const on = src.on && typeof src.on === "object" && !Array.isArray(src.on) ? { ...src.on } : {};
  // Keep invalid types for compileRule to reject rather than changing the filter.
  const dmKeyword = typeof src.dmKeyword === "string" ? src.dmKeyword.trim() : src.dmKeyword;
  const { ownerSkipsKeyword } = src;
  return {
    name: String(src.name ?? "").trim().slice(0, 64),
    agent: normalizeAgentName(src.agent),
    on,
    ...(dmKeyword === undefined || dmKeyword === "" ? {} : { dmKeyword }),
    ...(ownerSkipsKeyword === undefined || ownerSkipsKeyword === false ? {} : { ownerSkipsKeyword }),
    scope: String(src.scope || (Object.hasOwn(on, DM_MENTION) ? "any" : "self")).trim(),
    reply: String(src.reply || "send").trim(),
    chats: uniqueStrings(src.chats),
    senders: uniqueStrings(src.senders),
    description: String(src.description ?? "").trim().slice(0, 200),
  };
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const regionRaw = String(src.region ?? DEFAULTS.region).trim().toLowerCase();
  const region = ALLOWED_REGIONS.has(regionRaw) ? regionRaw : DEFAULTS.region;
  const rawRules = Array.isArray(src.rules) ? src.rules.filter((r) => r && typeof r === "object") : [];

  return {
    enabled: Boolean(src.enabled),
    region,
    ownerId: String(src.ownerId ?? src.owner ?? "").trim().slice(0, 128),
    credentialsPath: String(src.credentialsPath ?? src.credentials ?? "").trim().slice(0, 512),
    contextMessages: clampInt(src.contextMessages ?? src.context_messages, DEFAULTS.contextMessages, 0, 50),
    quoteFooter: String(src.quoteFooter ?? src.quote_footer ?? DEFAULTS.quoteFooter).trim().slice(0, 160),
    suffix: String(src.suffix ?? DEFAULTS.suffix).slice(0, 200),
    editProgressText: String(src.editProgressText ?? src.edit_progress_text ?? "").trim().slice(0, 200),
    agents: normalizeAgents(src.agents),
    rules: rawRules.map(normalizeRuleEntry),
  };
}

export function validateConfig(cfg) {
  const errors = [];
  if (!ALLOWED_REGIONS.has(cfg.region)) {
    errors.push(`unsupported region: ${cfg.region}`);
  }
  const agentNames = Object.keys(cfg.agents || {});
  for (const [name, spec] of Object.entries(cfg.agents || {})) {
    if (!AGENT_NAME_RE.test(name) || name !== normalizeAgentName(name)) {
      errors.push(`agent ${JSON.stringify(name)}: alias must be a unique single-line label of 1–64 printable characters (excluding "__proto__")`);
    }
    if (!APP_ID_RE.test(spec.botId || "")) {
      errors.push(`agent "${name}": botId must match cli_...`);
    }
  }
  try {
    const compiled = compileRules(cfg);
    for (const r of compiled) {
      if (!RULE_NAME_RE.test(r.name)) {
        errors.push(`rule "${r.name}": invalid rule name`);
      }
      if (!Object.hasOwn(cfg.agents || {}, r.agent)) {
        errors.push(`rule "${r.name}": unknown agent "${r.agent}"`);
      }
    }
  } catch (err) {
    errors.push(err instanceof RuleError ? err.message : String(err?.message || err));
  }

  if (cfg.enabled) {
    if (agentNames.length === 0) {
      errors.push("at least one agent must be configured when enabled=true");
    }
    if ((cfg.rules || []).length === 0) {
      errors.push("at least one trigger rule must be configured when enabled=true");
    }
  }
  return errors;
}

// Missing login identity only blocks strict mentions; legacy rules still work.
export function getRuleWarnings(cfg, loginOwnerId) {
  if (String(loginOwnerId || "").trim()) return [];
  return [[DM_MENTION, "私聊 @我"], [MENTION_KEYWORD, "@我 + 关键词"]]
    .filter(([kind]) => cfg.rules.some((r) => Object.hasOwn(r.on, kind)))
    .map(([kind, label]) => ({
      code: `${kind}_missing_user_id`,
      message: `${label}（${kind}）缺少当前登录账号的 user_id，暂不触发。请扫码登录或导入包含 user_id 的有效凭据。`,
    }));
}

export function defaultCredentialsPath(pluginHome) {
  return join(pluginHome, "private", "creds.json");
}

export function resolveCredentialsPath(cfg, pluginHome) {
  const explicit = String(cfg?.credentialsPath || "").trim();
  return explicit || defaultCredentialsPath(pluginHome);
}

export async function inspectCredentialsFile(filePath) {
  if (!filePath) return { exists: false, valid: false, reason: "path_empty" };
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return { exists: false, valid: false, reason: "not_a_file" };
  } catch {
    return { exists: false, valid: false, reason: "missing" };
  }
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    const err = validateCredentialsObject(parsed);
    if (err) return { exists: true, valid: false, reason: err };
    return {
      exists: true,
      valid: true,
      region: String(parsed.region || "feishu"),
      hasUserId: Boolean(parsed.user_id),
      userId: String(parsed.user_id || ""),
      userName: String(parsed.user_name || ""),
      tenantName: String(parsed.tenant_name || ""),
      loggedInAt: String(parsed.logged_in_at || ""),
    };
  } catch {
    return { exists: true, valid: false, reason: "invalid_json" };
  }
}

export async function removeCredentialsFile(filePath) {
  if (!filePath) return false;
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new Error("refusing_to_remove_symlink_credentials");
    }
    await unlink(filePath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

export async function installCredentialsFile(pluginHome, rawData) {
  const err = validateCredentialsObject(rawData);
  if (err) {
    throw new Error(`invalid_credentials:${err}`);
  }
  const privateDir = join(pluginHome, "private");
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  const target = join(privateDir, "creds.json");
  try {
    const st = await lstat(target);
    if (st.isSymbolicLink()) {
      throw new Error("refusing_to_write_symlink_credentials");
    }
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  const tmp = `${target}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(rawData, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await rename(tmp, target);
  return target;
}

export async function readConfigFile(configPath, { createIfMissing = false } = {}) {
  try {
    const raw = JSON.parse(await readFile(configPath, "utf8"));
    return normalizeConfig(raw);
  } catch (err) {
    if (err && err.code === "ENOENT" && createIfMissing) {
      const initial = normalizeConfig(DEFAULTS);
      await writeConfigFile(configPath, initial);
      return initial;
    }
    return normalizeConfig(DEFAULTS);
  }
}

export async function writeConfigFile(configPath, cfg) {
  const normalized = normalizeConfig(cfg);
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(normalized, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await rename(tmp, configPath);
  return normalized;
}
