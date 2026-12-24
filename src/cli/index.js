/**
 * Operational CLI subcommands for Botmux User Channel plugin.
 *
 * Conforms strictly to the Botmux host CLI contract:
 * each command exports `{ description, async run(ctx, api) }` and reads argv from `ctx.args`.
 */
import { lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  AGENT_NAME_RE,
  ALLOWED_EFFORTS,
  ALLOWED_REGIONS,
  APP_ID_RE,
  RULE_NAME_RE,
  defaultCredentialsPath,
  getRuleWarnings,
  inspectCredentialsFile,
  installCredentialsFile,
  normalizeAgentName,
  normalizeAgentSpec,
  normalizeConfig,
  normalizeRuleEntry,
  removeCredentialsFile,
  resolveCredentialsPath,
  validateConfig,
} from "../core/config.js";
import { MessageLedger } from "../core/ledger.js";
import { readObservedChatsFile } from "../core/observed-chats.js";
import { normalizeLoginRegion, QrLoginSession } from "../core/qr-login.js";
import { renderQrSvg } from "../core/qr.js";
import { COMMAND_RE, compileRules, DEFAULT_SUFFIX, DM_MENTION, MENTION_KEYWORD, matchTestMessage } from "../core/rules.js";

const DEFAULT_SERVICE_PORT = 9364;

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

async function ruleWarningText(cfg, home) {
  const creds = await inspectCredentialsFile(resolveCredentialsPath(cfg, home));
  return getRuleWarnings(cfg, creds.userId).map(({ message }) => `\n注意：${message}`).join("");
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

async function notifyLocalServiceReload(home, port = DEFAULT_SERVICE_PORT) {
  const tokenPath = join(home, "private", "card-actions.token");
  let token = "";
  try {
    token = (await readFile(tokenPath, "utf8")).trim();
  } catch {
    return false;
  }
  if (!token) return false;
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/reload`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2_000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function writePrivateSvg(home, svgText) {
  const privateDir = join(home, "private");
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  const target = join(privateDir, "login-qr.svg");
  try {
    const st = await lstat(target);
    if (st.isSymbolicLink()) return "";
  } catch (err) {
    if (err?.code !== "ENOENT") return "";
  }
  await writeFile(target, svgText, { mode: 0o600 });
  return target;
}

function matchTenantChoice(tenants, rawChoice) {
  const choice = String(rawChoice || "").trim();
  if (!choice) return null;
  const asNum = Number(choice);
  if (Number.isInteger(asNum) && asNum >= 1 && asNum <= tenants.length) {
    return tenants[asNum - 1];
  }
  const byId = tenants.find((t) => t.userId === choice || t.tenantId === choice);
  if (byId) return byId;
  const lower = choice.toLowerCase();
  return tenants.find((t) => String(t.tenantName || "").toLowerCase().includes(lower)) || null;
}

export default {
  "user-channel:status": {
    description: "查看 User Channel 配置摘要、登录账号与凭据状态、已发现群数及去重计数",
    async run(ctx, api) {
      const home = resolvePluginHome(ctx, api);
      const cfg = getConfig(ctx, api);
      const credsPath = resolveCredentialsPath(cfg, home);
      const creds = await inspectCredentialsFile(credsPath);
      const ledger = new MessageLedger(join(home, "ledger.json"));
      const observedChats = await readObservedChatsFile(join(home, "observed-chats.json"), 100);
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
            userId: creds.userId || "",
            userName: creds.userName || "",
            tenantName: creds.tenantName || "",
            loggedInAt: creds.loggedInAt || "",
            reason: creds.valid ? null : creds.reason,
          },
          warnings: getRuleWarnings(cfg, creds.userId),
          observedChatsCount: observedChats.length,
          ledgerSize: await ledger.size(),
        },
        null,
        2
      );
    },
  },

  "user-channel:login": {
    description:
      "内置飞书 / Lark 扫码登录并写入 0600 私有凭据：user-channel:login [--region feishu|lark] [--timeout 300] [--tenant <序号|租户名|userId>]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const hostApi = resolveApi(ctx, api);
      const home = resolvePluginHome(ctx, api);
      const current = getConfig(ctx, api);

      const rawRegion = flags.region !== undefined ? String(flags.region).trim().toLowerCase() : current.region || "feishu";
      if (!ALLOWED_REGIONS.has(rawRegion)) {
        return `无效的 --region（仅支持 feishu 或 lark）：${rawRegion}`;
      }
      const region = normalizeLoginRegion(rawRegion);
      const timeoutSec = Math.max(15, Math.min(600, Number(flags.timeout || 300) || 300));
      const writeOut = typeof ctx?._write === "function" ? ctx._write : (s) => process.stdout.write(s);

      let printedScanned = false;
      let tenantPrompted = false;
      let session;

      const onStateChange = (st) => {
        if (st.status === "scanned" && !printedScanned) {
          printedScanned = true;
          const who = st.scannedUser?.name ? `（${st.scannedUser.name}）` : "";
          writeOut(`\n已扫码${who}，请在手机端点击确认登录…\n`);
        }
        if (st.status === "choose_tenant" && !tenantPrompted && session) {
          tenantPrompted = true;
          const list = st.tenants || [];
          const preset = flags.tenant !== undefined && flags.tenant !== true ? String(flags.tenant) : "";
          if (preset) {
            const matched = matchTenantChoice(list, preset);
            if (matched) {
              writeOut(`\n已按 --tenant 选择组织：${matched.tenantName || matched.userId}\n`);
              session.selectTenant(matched.userId);
            } else {
              writeOut(`\n未找到匹配 --tenant=${preset} 的组织，可用列表：\n`);
              list.forEach((t, i) => writeOut(`  ${i + 1}. ${t.tenantName || "(未命名)"} (user_id=${t.userId})\n`));
              session.cancel();
            }
            return;
          }
          writeOut("\n检测到多个所属组织，请选择要登录的组织：\n");
          list.forEach((t, i) => writeOut(`  ${i + 1}. ${t.tenantName || "(未命名)"} (user_id=${t.userId})\n`));
          if (!process.stdin.isTTY) {
            writeOut("当前非交互终端，请重跑并附加 `--tenant <序号|组织名|user_id>`。\n");
            session.cancel();
            return;
          }
          void (async () => {
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            try {
              const answer = await rl.question(`请输入序号 [1-${list.length}]：`);
              const matched = matchTenantChoice(list, answer) || list[0];
              session.selectTenant(matched.userId);
            } catch {
              session.cancel();
            } finally {
              rl.close();
            }
          })();
        }
      };

      session =
        typeof ctx?._loginSessionFactory === "function"
          ? ctx._loginSessionFactory({ pluginHome: home, region, ttlMs: timeoutSec * 1000, onStateChange })
          : new QrLoginSession({
              pluginHome: home,
              region,
              ttlMs: timeoutSec * 1000,
              onStateChange,
            });

      let svgPath = "";
      try {
        const initState = await session.init();
        const qrArt = session.renderTerminalQr();
        if (initState.qrDataUrl) {
          const b64 = initState.qrDataUrl.replace(/^data:image\/svg\+xml;base64,/, "");
          const svgText = Buffer.from(b64, "base64").toString("utf8");
          svgPath = await writePrivateSvg(home, svgText).catch(() => "");
        } else if (qrArt) {
          svgPath = await writePrivateSvg(home, renderQrSvg("qr")).catch(() => "");
        }
        const label = region === "lark" ? "Lark" : "飞书";
        writeOut(`\n请使用手机 ${label} App「扫一扫」扫描下方二维码（有效期 ${timeoutSec} 秒）：\n\n`);
        if (qrArt) writeOut(qrArt + "\n\n");
        if (svgPath) writeOut(`如终端缩放不便扫描，也可本地打开临时预览图：${svgPath}\n`);
        writeOut("等待扫码中…\n");

        const finalState = await session.pollUntilDone();
        if (finalState.status !== "confirmed") {
          const reason = finalState.error || finalState.status;
          return `扫码登录未完成（status=${finalState.status}，reason=${reason}）。`;
        }

        const nextCfg = normalizeConfig({
          ...current,
          region,
          credentialsPath: "",
        });
        hostApi.config.replace(nextCfg);
        const reloaded = await notifyLocalServiceReload(home);
        const acc = finalState.account || {};
        const who = [acc.userName, acc.tenantName ? `@${acc.tenantName}` : "", acc.userId ? `(${acc.userId})` : ""]
          .filter(Boolean)
          .join(" ");
        return [
          `登录成功：${who || region}`,
          `凭据已安全写入：${defaultCredentialsPath(home)}（权限 0600）`,
          reloaded ? "已自动通知后台服务热重载。" : "提示：如后台服务尚未启动，请在 Botmux Dashboard 启动 User Channel 服务或执行启用配置。",
        ].join("\n");
      } catch (err) {
        return `扫码登录失败：${err?.message || "error"}`;
      } finally {
        session.cancel();
        if (svgPath) {
          await unlink(svgPath).catch(() => {});
        }
      }
    },
  },

  "user-channel:logout": {
    description: "退出当前登录并清除插件私有目录中的会话凭据（0600）",
    async run(ctx, api) {
      const hostApi = resolveApi(ctx, api);
      const home = resolvePluginHome(ctx, api);
      const current = getConfig(ctx, api);
      const defaultPath = defaultCredentialsPath(home);

      let removed = false;
      try {
        removed = await removeCredentialsFile(defaultPath);
      } catch (err) {
        return `清理凭据失败：${err?.message || "error"}`;
      }
      await unlink(join(home, "private", "login-qr.svg")).catch(() => {});

      if (current.credentialsPath) {
        hostApi.config.replace(normalizeConfig({ ...current, credentialsPath: "" }));
      }
      const reloaded = await notifyLocalServiceReload(home);
      return [
        removed ? `已清除私有会话凭据：${defaultPath}` : "当前私有目录中无已保存的会话凭据。",
        reloaded ? "已通知后台服务断开并重载。" : "",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  "user-channel:chats": {
    description: "列出最近监听到的会话数字 ID（便于配置规则 --chats 白名单）：user-channel:chats [--limit 20]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const home = resolvePluginHome(ctx, api);
      const limit = Math.max(1, Math.min(100, Number(flags.limit || 20) || 20));
      const chats = await readObservedChatsFile(join(home, "observed-chats.json"), limit);
      return JSON.stringify(
        {
          count: chats.length,
          chats: chats.map((c) => ({
            chatId: c.chatId,
            messageCount: c.messageCount,
            hasOwnerMessage: c.hasOwnerMessage,
            lastSeenAt: c.lastSeenAt ? new Date(c.lastSeenAt).toISOString() : "",
          })),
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
      const warning = normalized.enabled ? await ruleWarningText(normalized, resolvePluginHome(ctx, api)) : "";
      return `已更新配置：enabled=${normalized.enabled}, region=${normalized.region}, agents=${Object.keys(normalized.agents).length}, rules=${normalized.rules.length}, context=${normalized.contextMessages}${warning}`;
    },
  },

  "user-channel:agent-add": {
    description:
      "新增或更新目标 Agent：user-channel:agent-add --name <name> --bot <cli_xxx> [--working-dir <dir>] [--model <m>] [--reasoning-effort <e>] [--timeout 600] [--badge <reaction>]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const hostApi = resolveApi(ctx, api);
      const name = normalizeAgentName(flags.name);
      if (!AGENT_NAME_RE.test(name)) {
        return "无效或缺失 --name（请输入 1–64 个单行可见字符，带空格或单引号时可用双引号包裹；不能使用 __proto__）";
      }
      const current = getConfig(ctx, api);
      const existing = Object.hasOwn(current.agents, name) ? current.agents[name] : undefined;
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
      const hostApi = resolveApi(ctx, api);
      const [arg, afterSeparator] = getArgs(ctx);
      const name = normalizeAgentName(arg === "--" && afterSeparator !== undefined ? afterSeparator : arg);
      if (!name) return "用法：user-channel:agent-remove <name>";
      const current = getConfig(ctx, api);
      if (!Object.hasOwn(current.agents, name)) {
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
      "新增或更新触发规则：user-channel:rule-add --name <id> --agent <agent> (--command /cmd | --mention | --dm-mention [--dm-keyword <text>] | --keyword <text> | --mention-keyword <text> [--owner-skips-keyword=true|false]) [--scope self|any] [--reply send|edit] [--chats id1,id2] [--senders id1,id2] [--description <text>]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const hostApi = resolveApi(ctx, api);
      const name = String(flags.name || "").trim();
      if (!RULE_NAME_RE.test(name)) {
        return "无效或缺失 --name（仅支持字母/数字/._-，最多 64 字符）";
      }
      const current = getConfig(ctx, api);
      const existing = current.rules.find((r) => r.name === name);
      const agent = normalizeAgentName(flags.agent ?? existing?.agent);
      if (!agent || !Object.hasOwn(current.agents, agent)) {
        return `未知或缺失 --agent（请先通过 user-channel:agent-add 注册）：${agent || "(empty)"}`;
      }

      const triggers = [];
      if (flags["dm-mention"] !== undefined && flags["dm-mention"] !== true) {
        return "--dm-mention 不接受参数";
      }
      if (flags.command !== undefined && flags.command !== true) triggers.push(["command", String(flags.command).trim()]);
      if (flags.mention) triggers.push(["mention", "me"]);
      if (flags["dm-mention"] === true) triggers.push([DM_MENTION, "me"]);
      if (flags.keyword !== undefined && flags.keyword !== true) triggers.push(["keyword", String(flags.keyword).trim()]);
      if (flags["mention-keyword"] !== undefined) {
        const keyword = flags["mention-keyword"];
        if (typeof keyword !== "string" || !keyword.trim()) return "--mention-keyword 需要填写非空关键词";
        triggers.push([MENTION_KEYWORD, keyword.trim()]);
      }

      let on = existing?.on || {};
      if (triggers.length > 1) {
        return "只能指定一种触发器（--command / --mention / --dm-mention / --keyword / --mention-keyword）";
      }
      if (triggers.length === 1) {
        const [kind, val] = triggers[0];
        if (kind === "command" && !COMMAND_RE.test(val)) {
          return `无效的 --command（需类似 /coder）：${val}`;
        }
        on = { [kind]: val };
      }

      const isDmMention = Object.hasOwn(on, DM_MENTION);
      const wasDmMention = existing && Object.hasOwn(existing.on, DM_MENTION);
      const dmKeywordFlag = flags["dm-keyword"];
      if (dmKeywordFlag !== undefined && !isDmMention) return "--dm-keyword 仅适用于 dm_mention 规则";
      if (dmKeywordFlag === true) return "--dm-keyword 需要填写关键词（清空请用 --dm-keyword=）";
      const dmKeyword = isDmMention
        ? dmKeywordFlag ?? (wasDmMention ? existing.dmKeyword : undefined)
        : undefined;
      const isMentionKeyword = Object.hasOwn(on, MENTION_KEYWORD);
      const ownerFlag = flags["owner-skips-keyword"];
      let ownerSkipsKeyword = isMentionKeyword && Object.hasOwn(existing?.on ?? {}, MENTION_KEYWORD)
        ? existing.ownerSkipsKeyword
        : undefined;
      if (ownerFlag !== undefined) {
        if (!isMentionKeyword) return "--owner-skips-keyword 仅适用于 mention_keyword 规则";
        if (ownerFlag === true || ownerFlag === "true") ownerSkipsKeyword = true;
        else if (ownerFlag === "false") ownerSkipsKeyword = false;
        else return "--owner-skips-keyword 只接受 true 或 false";
      }
      // `any` is mandatory for a DM mention, not an opt-in for other triggers.
      const defaultScope = isDmMention ? "any" : (wasDmMention ? "self" : existing?.scope || "self");
      const scope = flags.scope ? String(flags.scope).trim() : defaultScope;
      const reply = flags.reply ? String(flags.reply).trim() : (isDmMention ? "send" : existing?.reply || "send");
      const nextRule = normalizeRuleEntry({
        ...(existing || {}),
        name,
        agent,
        on,
        dmKeyword,
        ownerSkipsKeyword,
        scope,
        reply,
        chats: flags.chats !== undefined ? splitCsv(flags.chats) : (existing?.chats || []),
        senders: flags.senders !== undefined ? splitCsv(flags.senders) : (existing?.senders || []),
        description: flags.description !== undefined ? String(flags.description) : (existing?.description || ""),
      });

      const rules = existing ? current.rules.map((r) => r.name === name ? nextRule : r) : [...current.rules, nextRule];
      const nextCfg = normalizeConfig({ ...current, rules });
      const errors = validateConfig(nextCfg);
      if (errors.length) {
        return `规则校验失败：${errors.join("；")}`;
      }
      hostApi.config.replace(nextCfg);
      const warning = isDmMention || isMentionKeyword
        ? await ruleWarningText(nextCfg, resolvePluginHome(ctx, api)) : "";
      const keywordInfo = nextRule.dmKeyword ? `, dmKeyword=${JSON.stringify(nextRule.dmKeyword)}` : "";
      const ownerInfo = isMentionKeyword ? `, ownerSkipsKeyword=${nextRule.ownerSkipsKeyword === true}` : "";
      return `已${existing ? "更新" : "新增"}规则 ${nextRule.name} -> agent=${nextRule.agent}（on=${JSON.stringify(nextRule.on)}${keywordInfo}${ownerInfo}, scope=${nextRule.scope}, reply=${nextRule.reply}）。${warning}`;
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
      await notifyLocalServiceReload(home);
      return `已安全导入凭据至 ${target}（权限 0600，region=${parsed.region || "feishu"}，hasUserId=${Boolean(parsed.user_id)}）。`;
    },
  },

  "user-channel:test-match": {
    description:
      "离线测试规则命中结果（不联网、不唤醒 Agent）：user-channel:test-match --text <消息正文> [--sender <id> | --sender-role login_owner|peer] [--chat <id>] [--chat-type p2p|group|topic_group] [--at-me]",
    async run(ctx, api) {
      const { flags } = parseFlags(getArgs(ctx));
      const senderRole = flags["sender-role"];
      if (senderRole !== undefined && senderRole !== "login_owner" && senderRole !== "peer") {
        return "--sender-role 仅支持 login_owner 或 peer";
      }
      if (senderRole !== undefined && flags.sender !== undefined) return "--sender 与 --sender-role 只能选一个";
      const cfg = getConfig(ctx, api);
      let rules;
      try {
        rules = compileRules(cfg);
      } catch (err) {
        return `规则配置无效：${err.message}`;
      }
      const home = resolvePluginHome(ctx, api);
      const creds = await inspectCredentialsFile(resolveCredentialsPath(cfg, home));
      const warnings = getRuleWarnings(cfg, creds.userId);
      const tails = cfg.quoteFooter ? [cfg.suffix || DEFAULT_SUFFIX, cfg.quoteFooter] : [cfg.suffix || DEFAULT_SUFFIX];
      const plan = matchTestMessage({
        text: flags.text === true ? "" : flags.text,
        chat: flags.chat,
        sender: flags.sender,
        senderRole,
        chatType: flags["chat-type"],
        atMe: flags["at-me"] === true,
      }, rules, cfg.ownerId, tails, { loginOwnerId: creds.userId });
      return JSON.stringify({ matched: Boolean(plan), plan, warnings }, null, 2);
    },
  },
};
