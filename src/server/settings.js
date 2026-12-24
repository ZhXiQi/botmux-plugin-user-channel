/**
 * Botmux Dashboard settings adapter for User Channel plugin.
 *
 * Security invariant: never reads or echoes credential cookies/tokens back to the UI.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { validateCredentialsObject } from "../core/client.js";
import {
  AGENT_NAME_RE,
  ALLOWED_EFFORTS,
  ALLOWED_REGIONS,
  APP_ID_RE,
  RULE_NAME_RE,
  defaultCredentialsPath,
  getRuleWarnings,
  normalizeAgentName,
  normalizeAgentSpec,
  normalizeConfig,
  normalizeRuleEntry,
  resolveCredentialsPath,
  validateConfig,
} from "../core/config.js";
import { COMMAND_RE, DM_MENTION, MENTION_KEYWORD, SCOPES, REPLY_MODES, isKeywordTrigger, isMentionTrigger } from "../core/rules.js";

function readRaw(api) {
  return normalizeConfig(api.config.get() || {});
}

function resolvePluginHome(api) {
  if (api?.settingsPath) return dirname(String(api.settingsPath));
  if (process.env.BOTMUX_PLUGIN_HOME) return String(process.env.BOTMUX_PLUGIN_HOME);
  return join(homedir(), ".botmux", "plugins", "user-channel");
}

function inspectCredentialsSync(filePath) {
  if (!filePath) return { configured: false, valid: false, reason: "path_empty" };
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return { configured: false, valid: false, reason: "not_a_file" };
  } catch {
    return { configured: false, valid: false, reason: "missing" };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const err = validateCredentialsObject(parsed);
    if (err) return { configured: true, valid: false, reason: err };
    return {
      configured: true,
      valid: true,
      region: String(parsed.region || "feishu"),
      user_id: String(parsed.user_id || ""),
      user_name: String(parsed.user_name || ""),
      tenant_name: String(parsed.tenant_name || ""),
      logged_in_at: String(parsed.logged_in_at || ""),
      reason: null,
    };
  } catch {
    return { configured: true, valid: false, reason: "invalid_json" };
  }
}

function parseLines(raw) {
  if (Array.isArray(raw)) {
    return raw.map((l) => String(l ?? "").trim()).filter((l) => l && !l.startsWith("#"));
  }
  return String(raw ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

function serializeAgents(agents) {
  return Object.entries(agents || {}).map(([name, spec]) => ({
    name,
    bot_id: spec.botId || "",
    working_dir: spec.workingDir || "",
    model: spec.model || "",
    reasoning_effort: spec.reasoningEffort || "",
    timeout_seconds: spec.timeoutSeconds ?? 600,
    badge_reaction: spec.badgeReaction || "",
  }));
}

function serializeRules(rules) {
  return (rules || []).map((r) => {
    const entries = Object.entries(r.on || {});
    const [triggerKind = "command", triggerValue = ""] = entries[0] || [];
    const { dmKeyword = "", ownerSkipsKeyword = false } = r;
    return {
      name: r.name,
      agent: r.agent,
      trigger_kind: triggerKind,
      trigger_value: isMentionTrigger(triggerKind) ? "me" : String(triggerValue || ""),
      ...(triggerKind === DM_MENTION ? { dm_keyword: typeof dmKeyword === "string" ? dmKeyword : null } : {}),
      ...(triggerKind === MENTION_KEYWORD
        ? { owner_skips_keyword: typeof ownerSkipsKeyword === "boolean" ? ownerSkipsKeyword : null } : {}),
      scope: r.scope || (triggerKind === DM_MENTION ? "any" : "self"),
      reply: r.reply || "send",
      chats: (r.chats || []).join("\n"),
      senders: (r.senders || []).join("\n"),
      description: r.description || "",
    };
  });
}

export function getSettings(api) {
  const cfg = readRaw(api);
  const pluginHome = resolvePluginHome(api);
  const credsPath = resolveCredentialsPath(cfg, pluginHome);
  const credentials = inspectCredentialsSync(credsPath);
  return {
    enabled: cfg.enabled,
    region: cfg.region,
    owner_id: cfg.ownerId,
    credentials_path: cfg.credentialsPath,
    default_credentials_path: pluginHome ? defaultCredentialsPath(pluginHome) : "",
    credentials_status: credentials,
    warnings: getRuleWarnings(cfg, credentials.user_id),
    context_messages: cfg.contextMessages,
    quote_footer: cfg.quoteFooter,
    suffix: cfg.suffix,
    edit_progress_text: cfg.editProgressText,
    agents: serializeAgents(cfg.agents),
    rules: serializeRules(cfg.rules),
  };
}

function parseIncomingAgents(rawAgents, currentAgents, rejected) {
  if (rawAgents === undefined) return currentAgents;
  if (!Array.isArray(rawAgents)) {
    rejected.push("agents must be an array");
    return currentAgents;
  }
  const out = Object.create(null);
  const seenNames = new Set();
  for (let i = 0; i < rawAgents.length; i += 1) {
    const item = rawAgents[i];
    if (!item || typeof item !== "object") {
      rejected.push(`agent[${i}]: must be an object`);
      continue;
    }
    const name = normalizeAgentName(item.name);
    if (!AGENT_NAME_RE.test(name)) {
      rejected.push(`第 ${i + 1} 个 Agent 的别名无效：请输入 1–64 个单行可见字符，不能使用 "__proto__"。`);
      return null;
    }
    if (seenNames.has(name)) {
      rejected.push(`Agent 别名重复：${JSON.stringify(name)}。`);
      return null;
    }
    seenNames.add(name);
    const botId = String(item.bot_id ?? item.botId ?? "").trim();
    if (!APP_ID_RE.test(botId)) {
      rejected.push(`agent "${name}": invalid bot_id "${botId}"`);
      continue;
    }
    const effort = String(item.reasoning_effort ?? item.reasoningEffort ?? "").trim().toLowerCase();
    if (!ALLOWED_EFFORTS.has(effort)) {
      rejected.push(`agent "${name}": invalid reasoning_effort "${effort}"`);
    }
    out[name] = normalizeAgentSpec({
      botId,
      workingDir: item.working_dir ?? item.workingDir ?? "",
      model: item.model ?? "",
      reasoningEffort: ALLOWED_EFFORTS.has(effort) ? effort : "",
      timeoutSeconds: item.timeout_seconds ?? item.timeoutSeconds ?? 600,
      badgeReaction: item.badge_reaction ?? item.badgeReaction ?? "",
    });
  }
  return out;
}

function parseIncomingRules(rawRules, currentRules, validAgents, rejected) {
  if (rawRules === undefined) return currentRules;
  if (!Array.isArray(rawRules)) {
    rejected.push("rules must be an array");
    return currentRules;
  }
  const out = [];
  const seenNames = new Set();
  for (let i = 0; i < rawRules.length; i += 1) {
    const item = rawRules[i];
    if (!item || typeof item !== "object") {
      rejected.push(`rule[${i}]: must be an object`);
      continue;
    }
    const name = String(item.name ?? "").trim();
    if (!RULE_NAME_RE.test(name)) {
      rejected.push(`rule[${i}]: invalid name "${name}"`);
      continue;
    }
    if (seenNames.has(name)) {
      rejected.push(`rule "${name}": duplicate name`);
      continue;
    }
    const agent = normalizeAgentName(item.agent);
    if (!Object.hasOwn(validAgents, agent)) {
      rejected.push(`rule "${name}": unknown agent "${agent}"`);
      continue;
    }
    const kind = String(item.trigger_kind ?? "command").trim();
    const rawDmKeyword = item.dm_keyword;
    if (rawDmKeyword !== undefined && typeof rawDmKeyword !== "string") {
      rejected.push(`rule "${name}": dm_keyword must be a string`);
      return null;
    }
    if (kind !== DM_MENTION && rawDmKeyword?.trim()) {
      rejected.push(`rule "${name}": dm_keyword is only valid for dm_mention`);
      return null;
    }
    const rawOwnerSkipsKeyword = item.owner_skips_keyword;
    if (rawOwnerSkipsKeyword !== undefined && typeof rawOwnerSkipsKeyword !== "boolean") {
      rejected.push(`rule "${name}": owner_skips_keyword must be a boolean`);
      return null;
    }
    if (rawOwnerSkipsKeyword && kind !== MENTION_KEYWORD) {
      rejected.push(`rule "${name}": owner_skips_keyword is only valid for mention_keyword`);
      return null;
    }
    // Older clients may omit these fields. Explicit blank/false clears them.
    const current = currentRules.find((r) => r.name === name && Object.hasOwn(r.on, kind));
    const dmKeyword = kind === DM_MENTION
      ? rawDmKeyword ?? current?.dmKeyword
      : undefined;
    const ownerSkipsKeyword = kind === MENTION_KEYWORD
      ? rawOwnerSkipsKeyword ?? current?.ownerSkipsKeyword
      : undefined;
    const rawVal = String(item.trigger_value ?? "").trim();
    let on;
    if (kind === "command") {
      if (!COMMAND_RE.test(rawVal)) {
        rejected.push(`rule "${name}": invalid command "${rawVal}"`);
        continue;
      }
      on = { command: rawVal };
    } else if (isKeywordTrigger(kind)) {
      if (!rawVal || (kind === MENTION_KEYWORD && typeof item.trigger_value !== "string")) {
        const error = kind === MENTION_KEYWORD ? "mention_keyword requires a non-empty keyword string" : "keyword cannot be empty";
        rejected.push(`rule "${name}": ${error}`);
        continue;
      }
      on = { [kind]: rawVal };
    } else if (isMentionTrigger(kind)) {
      on = { [kind]: "me" };
    } else {
      rejected.push(`rule "${name}": unknown trigger_kind "${kind}"`);
      continue;
    }

    const defaultScope = kind === DM_MENTION ? "any" : "self";
    const rawScope = String(item.scope || defaultScope);
    const rawReply = String(item.reply || "send");
    if (kind === DM_MENTION && (rawScope !== "any" || rawReply !== "send")) {
      rejected.push(`rule "${name}": dm_mention requires scope=any and reply=send`);
      continue;
    }
    const scope = SCOPES.includes(rawScope) ? rawScope : defaultScope;
    const reply = REPLY_MODES.includes(rawReply) ? rawReply : "send";

    seenNames.add(name);
    out.push(
      normalizeRuleEntry({
        name,
        agent,
        on,
        dmKeyword,
        ownerSkipsKeyword,
        scope,
        reply,
        chats: parseLines(item.chats ?? ""),
        senders: parseLines(item.senders ?? ""),
        description: item.description ?? "",
      })
    );
  }
  return out;
}

export function saveSettings(api, value) {
  const input = value && typeof value === "object" ? value : {};
  const current = readRaw(api);
  const rejected = [];

  const rawRegion = String(input.region ?? current.region).trim().toLowerCase();
  const region = ALLOWED_REGIONS.has(rawRegion) ? rawRegion : current.region;
  if (!ALLOWED_REGIONS.has(rawRegion)) {
    rejected.push(`invalid region: ${rawRegion}`);
  }

  const agents = parseIncomingAgents(input.agents, current.agents, rejected);
  // Invalid/duplicate aliases must not replace a configured Agent or drop its rules.
  if (agents === null) return { ...getSettings(api), saved: false, rejected };
  const rules = parseIncomingRules(input.rules, current.rules, agents, rejected);
  // Do not partially apply a save that would drop a rule with invalid options.
  if (rules === null) return { ...getSettings(api), saved: false, rejected };

  const next = normalizeConfig({
    ...current,
    enabled: Boolean(input.enabled),
    region,
    ownerId: String(input.owner_id ?? current.ownerId).trim(),
    credentialsPath: String(input.credentials_path ?? current.credentialsPath).trim(),
    contextMessages: input.context_messages ?? current.contextMessages,
    quoteFooter: String(input.quote_footer ?? current.quoteFooter).trim(),
    suffix: String(input.suffix ?? current.suffix),
    editProgressText: String(input.edit_progress_text ?? current.editProgressText).trim(),
    agents,
    rules,
  });

  const errors = validateConfig(next);
  if (errors.length) {
    next.enabled = false;
    rejected.push(...errors);
  }

  api.config.replace(next);
  const saved = getSettings(api);
  return rejected.length ? { ...saved, rejected } : saved;
}
