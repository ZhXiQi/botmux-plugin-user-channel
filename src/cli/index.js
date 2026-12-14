/**
 * Operational CLI subcommands for Botmux User Channel plugin.
 *
 * Conforms strictly to the Botmux host CLI contract:
 * each command exports `{ description, async run(ctx, api) }` and reads argv from `ctx.args`.
 */
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  AGENT_NAME_RE,
  ALLOWED_EFFORTS,
  ALLOWED_REGIONS,
  APP_ID_RE,
  RULE_NAME_RE,
  inspectCredentialsFile,
  installCredentialsFile,
  normalizeAgentSpec,
  normalizeConfig,
  normalizeRuleEntry,
  resolveCredentialsPath,
  validateConfig,
} from "../core/config.js";
import { MessageLedger } from "../core/ledger.js";
import { COMMAND_RE, compileRules, DEFAULT_SUFFIX, matchMessage } from "../core/rules.js";

export function resolvePluginHome(ctx, api = null) {
  if (ctx?.pluginHome) return String(ctx.pluginHome);
  if (process.env.BOTMUX_PLUGIN_HOME) return String(process.env.BOTMUX_PLUGIN_HOME);
  const settingsPath = ctx?.api?.settingsPath || api?.settingsPath;
  if (settingsPath) return dirname(String(settingsPath));
  if (ctx?.pluginDir) {
    const dir = String(ctx.pluginDir);
    return basename(dir) === "dist" ? dirname(dir) : dir;
  }
  return ".";
}

function resolveApi(ctx, api) {
  return ctx?.api || api;
}

function getArgs(ctx) {
  return Array.isArray(ctx?.args) ? ctx.args : [];
}

function getConfig(ctx, api) {
  return normalizeConfig(resolveApi(ctx, api).config.get() || {});
}

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i]);
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
        continue;
      }
      const key = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !String(next).startsWith("--")) {
        flags[key] = String(next);
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function splitCsv(raw) {
  if (raw === undefined || raw === true) return [];
  return String(raw)
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export default {
  "user-channel:status": {
    description: "查看 User Channel 配置摘要、凭据就绪状态、规则与已去重消息数",
    async run(ctx, api) {
      const home = resolvePluginHome(ctx, api);
      const cfg = getConfig(ctx, api);
      const credsPath = resolveCredentialsPath(cfg, home);
      const creds = await inspectCredentialsFile(credsPath);
      const ledger = new MessageLedger(join(home, "ledger.json"));
      return JSON.stringify(
        {
          config: {
            enabled: cfg.enabled,
            region: cfg.region,
            ownerId: cfg.ownerId || "(from-credentials)",
            contextMessages: cfg.contextMessages,
            quoteFooter: cfg.quoteFooter,
            agentsCount: Object.keys(cfg.agents).length,
            rulesCount: cfg.rules.length,
          },
          credentials: {
            configured: creds.exists,
            valid: creds.valid,
            region: creds.region || cfg.region,
            reason: creds.valid ? null : creds.reason,
          },
          ledgerSize: await ledger.size(),
        },
        null,
        2
      );
    },
  },

  "user-channel:configure": {
    description:
      "配置基础参数：user-channel:configure [--enable|--disable] [--region feishu|lark] [--owner <id>] [--credentials <path>] [--context 8] [--footer <text>] [--suffix <text>] [--edit-progress <text>]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const hostApi = resolveApi(ctx, api);
      const current = getConfig(ctx, api);
      const patch = { ...current };

      if (flags.region !== undefined) {
        const reg = String(flags.region).trim().toLowerCase();
        if (!ALLOWED_REGIONS.has(reg)) {
          return `无效的 --region（仅支持 feishu 或 lark）：${reg}`;
        }
        patch.region = reg;
      }
      if (flags.owner !== undefined) {
        patch.ownerId = String(flags.owner === true ? "" : flags.owner).trim();
      }
      if (flags.credentials !== undefined) {
        patch.credentialsPath = String(flags.credentials === true ? "" : flags.credentials).trim();
      }
      if (flags.context !== undefined) patch.contextMessages = Number(flags.context);
      if (flags.footer !== undefined) {
        patch.quoteFooter = String(flags.footer === true ? "" : flags.footer).trim();
      }
      if (flags.suffix !== undefined) {
        patch.suffix = String(flags.suffix === true ? "" : flags.suffix);
      }
      if (flags["edit-progress"] !== undefined) {
        patch.editProgressText = String(flags["edit-progress"] === true ? "" : flags["edit-progress"]).trim();
      }
      if (flags.enable) patch.enabled = true;
      if (flags.disable) patch.enabled = false;

      const normalized = normalizeConfig(patch);
      const errors = validateConfig(normalized);
      if (errors.length) {
        return `配置校验失败：${errors.join("；")}`;
      }
      hostApi.config.replace(normalized);
      return `已更新配置：enabled=${normalized.enabled}, region=${normalized.region}, agents=${Object.keys(normalized.agents).length}, rules=${normalized.rules.length}, context=${normalized.contextMessages}`;
    },
  },

  "user-channel:agent-add": {
    description:
      "新增或更新目标 Agent：user-channel:agent-add --name <name> --bot <cli_xxx> [--working-dir <dir>] [--model <m>] [--reasoning-effort <e>] [--timeout 600] [--badge <reaction>]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const hostApi = resolveApi(ctx, api);
      const name = String(flags.name || "").trim();
      if (!AGENT_NAME_RE.test(name)) {
        return "无效或缺失 --name（仅支持小写字母开头，含数字/_/-，最多 32 字符）";
      }
      const current = getConfig(ctx, api);
      const existing = current.agents[name];
      const botId = String(flags.bot || existing?.botId || "").trim();
      if (!APP_ID_RE.test(botId)) {
        return `无效或缺失 --bot（需为 cli_...）：${botId || "(empty)"}`;
      }
      if (flags["reasoning-effort"] !== undefined) {
        const eff = String(flags["reasoning-effort"] === true ? "" : flags["reasoning-effort"]).trim().toLowerCase();
        if (!ALLOWED_EFFORTS.has(eff)) {
          return `无效的 --reasoning-effort：${eff}`;
        }
      }

      const nextSpec = normalizeAgentSpec({
        ...(existing || {}),
        botId,
        workingDir: flags["working-dir"] !== undefined ? String(flags["working-dir"] === true ? "" : flags["working-dir"]) : existing?.workingDir,
        model: flags.model !== undefined ? String(flags.model === true ? "" : flags.model) : existing?.model,
        reasoningEffort:
          flags["reasoning-effort"] !== undefined
            ? String(flags["reasoning-effort"] === true ? "" : flags["reasoning-effort"])
            : existing?.reasoningEffort,
        timeoutSeconds: flags.timeout !== undefined ? Number(flags.timeout) : existing?.timeoutSeconds,
        badgeReaction: flags.badge !== undefined ? String(flags.badge === true ? "" : flags.badge) : existing?.badgeReaction,
      });

      const nextCfg = normalizeConfig({
        ...current,
        agents: { ...current.agents, [name]: nextSpec },
      });
      const errors = validateConfig(nextCfg);
      if (errors.length) {
        return `Agent 校验失败：${errors.join("；")}`;
      }
      hostApi.config.replace(nextCfg);
      return `已${existing ? "更新" : "新增"} Agent ${name} -> ${nextSpec.botId}（timeout=${nextSpec.timeoutSeconds}s）。`;
    },
  },

  "user-channel:agent-remove": {
    description: "移除目标 Agent：user-channel:agent-remove <name>",
    async run(ctx, api) {
      const { positional } = parseFlags(getArgs(ctx));
      const hostApi = resolveApi(ctx, api);
      const name = String(positional[0] || "").trim();
      if (!name) return "用法：user-channel:agent-remove <name>";
      const current = getConfig(ctx, api);
      if (!Object.prototype.hasOwnProperty.call(current.agents, name)) {
        return `未找到 Agent：${name}`;
      }
      const nextAgents = { ...current.agents };
      delete nextAgents[name];
      const nextRules = current.rules.filter((r) => r.agent !== name);
      const nextCfg = normalizeConfig({ ...current, agents: nextAgents, rules: nextRules });
      if (validateConfig(nextCfg).length) {
        nextCfg.enabled = false;
      }
      hostApi.config.replace(nextCfg);
      return `已移除 Agent ${name}（同步清理关联规则，剩余 Agent=${Object.keys(nextCfg.agents).length}，规则=${nextCfg.rules.length}，enabled=${nextCfg.enabled}）。`;
    },
  },

  "user-channel:rule-add": {
    description:
      "新增或更新触发规则：user-channel:rule-add --name <id> --agent <agent> (--command /cmd | --mention | --keyword <text>) [--scope self|any] [--reply send|edit] [--chats id1,id2] [--senders id1,id2] [--description <text>]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const hostApi = resolveApi(ctx, api);
      const name = String(flags.name || "").trim();
      if (!RULE_NAME_RE.test(name)) {
        return "无效或缺失 --name（仅支持字母/数字/._-，最多 64 字符）";
      }
      const current = getConfig(ctx, api);
      const existing = current.rules.find((r) => r.name === name);
      const agent = String(flags.agent || existing?.agent || "").trim();
      if (!agent || !Object.prototype.hasOwnProperty.call(current.agents, agent)) {
        return `未知或缺失 --agent（请先通过 user-channel:agent-add 注册）：${agent || "(empty)"}`;
      }

      const triggers = [];
      if (flags.command !== undefined && flags.command !== true) triggers.push(["command", String(flags.command).trim()]);
      if (flags.mention) triggers.push(["mention", "me"]);
      if (flags.keyword !== undefined && flags.keyword !== true) triggers.push(["keyword", String(flags.keyword).trim()]);

      let on = existing?.on || {};
      if (triggers.length > 1) {
        return "只能指定一种触发器（--command / --mention / --keyword 三选一）";
      }
      if (triggers.length === 1) {
        const [kind, val] = triggers[0];
        if (kind === "command" && !COMMAND_RE.test(val)) {
          return `无效的 --command（需类似 /coder）：${val}`;
        }
        on = { [kind]: val };
      }

      const nextRule = normalizeRuleEntry({
        ...(existing || {}),
        name,
        agent,
        on,
        scope: flags.scope ? String(flags.scope).trim() : (existing?.scope || "self"),
        reply: flags.reply ? String(flags.reply).trim() : (existing?.reply || "send"),
        chats: flags.chats !== undefined ? splitCsv(flags.chats) : (existing?.chats || []),
        senders: flags.senders !== undefined ? splitCsv(flags.senders) : (existing?.senders || []),
        description: flags.description !== undefined ? String(flags.description) : (existing?.description || ""),
      });

      const others = current.rules.filter((r) => r.name !== name);
      const nextCfg = normalizeConfig({ ...current, rules: [...others, nextRule] });
      const errors = validateConfig(nextCfg);
      if (errors.length) {
        return `规则校验失败：${errors.join("；")}`;
      }
      hostApi.config.replace(nextCfg);
      return `已${existing ? "更新" : "新增"}规则 ${nextRule.name} -> agent=${nextRule.agent}（on=${JSON.stringify(nextRule.on)}, scope=${nextRule.scope}, reply=${nextRule.reply}）。`;
    },
  },

  "user-channel:rule-remove": {
    description: "删除一条触发规则：user-channel:rule-remove <name>",
    async run(ctx, api) {
      const { positional } = parseFlags(getArgs(ctx));
      const hostApi = resolveApi(ctx, api);
      const name = String(positional[0] || "").trim();
      if (!name) return "用法：user-channel:rule-remove <rule_name>";
      const current = getConfig(ctx, api);
      const remaining = current.rules.filter((r) => r.name !== name);
      if (remaining.length === current.rules.length) {
        return `未找到规则：${name}`;
      }
      const nextCfg = normalizeConfig({ ...current, rules: remaining });
      if (validateConfig(nextCfg).length) {
        nextCfg.enabled = false;
      }
      hostApi.config.replace(nextCfg);
      return `已删除规则 ${name}（剩余 ${nextCfg.rules.length} 条规则，enabled=${nextCfg.enabled}）。`;
    },
  },

  "user-channel:rules": {
    description: "列出当前配置的 Agent 与有序触发规则",
    async run(ctx, api) {
      const cfg = getConfig(ctx, api);
      return JSON.stringify({ agents: cfg.agents, rules: cfg.rules }, null, 2);
    },
  },

  "user-channel:creds-set": {
    description: "导入并校验飞书/Lark 用户态会话凭据文件至插件私有目录（0600）：user-channel:creds-set --file <path>",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const srcPath = String(flags.file || "").trim();
      if (!srcPath) {
        return "用法：user-channel:creds-set --file <path-to-creds.json>";
      }
      let parsed;
      try {
        parsed = JSON.parse(await readFile(srcPath, "utf8"));
      } catch (err) {
        return `无法读取凭据文件：${err?.code || err?.name || "error"}`;
      }
      const home = resolvePluginHome(ctx, api);
      let target;
      try {
        target = await installCredentialsFile(home, parsed);
      } catch (err) {
        return `凭据校验或写入失败：${err?.message || "error"}`;
      }
      return `已安全导入凭据至 ${target}（权限 0600，region=${parsed.region || "feishu"}，hasUserId=${Boolean(parsed.user_id)}）。`;
    },
  },

  "user-channel:test-match": {
    description:
      "离线测试规则命中结果（不联网、不唤醒 Agent）：user-channel:test-match --text <消息正文> [--sender <id>] [--chat <id>] [--at-me]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const cfg = getConfig(ctx, api);
      let rules;
      try {
        rules = compileRules(cfg);
      } catch (err) {
        return `规则配置无效：${err.message}`;
      }
      const owner = cfg.ownerId || "owner_self";
      const msg = {
        id: "cli_dry_run",
        type: "TEXT",
        text: String(flags.text === true ? "" : flags.text || ""),
        sender: String(flags.sender !== undefined ? flags.sender : owner),
        chat: String(flags.chat || ""),
        mentions: [],
        atMe: Boolean(flags["at-me"]),
      };
      const tails = cfg.quoteFooter ? [cfg.suffix || DEFAULT_SUFFIX, cfg.quoteFooter] : [cfg.suffix || DEFAULT_SUFFIX];
      const plan = matchMessage(msg, rules, owner, tails);
      return JSON.stringify({ matched: Boolean(plan), plan }, null, 2);
    },
  },
};
