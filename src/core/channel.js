/**
 * User Channel orchestration engine:
 *   WebSocket push -> rolling per-chat context -> pure rule matching -> durable ledger dedupe
 *   -> Botmux headless turn -> Markdown RichText reply/edit as owner + emoji status lifecycle.
 */
import { randomUUID } from "node:crypto";
import * as wire from "./wire.js";
import { FeishuUserClient, FeishuUserError, FeishuUserListener, loadCredentials } from "./client.js";
import { compileRules, DEFAULT_SUFFIX, matchMessage } from "./rules.js";
import { runHeadlessAgent } from "./executor.js";
import { MessageLedger } from "./ledger.js";
import { ObservedGroupNames } from "./observed-chats.js";

const TYPE_NAMES = Object.freeze({
  [wire.MSG_TYPE_TEXT]: "TEXT",
  [wire.MSG_TYPE_POST]: "POST",
});

const ON_IT = "OnIt";
const DONE = "DONE";
const FAILED = "CrossMark";
const MAX_CHAT_BUFFER = 50;
const MAX_RECENT_EVENTS = 50;
const MAX_RECENT_ACTIVITY = 50;
const MAX_PREVIEW_LENGTH = 1_000;
const CHAT_TYPES = new Set(["p2p", "group", "topic_group"]);
const AGENT_FAILURE_CODES = new Set([
  "agent_missing", "agent_start_timeout", "agent_start_failed", "agent_accept_invalid",
  "agent_turn_failed", "agent_turn_interrupted", "agent_turn_not_found", "agent_timeout",
]);

function preview(text, credentials) {
  let body = String(text ?? "");
  // Do not include an accidentally pasted active session secret in previews.
  // Ignore very short cookie values such as preference flags.
  const secrets = [
    ...Object.values(credentials?.cookies || {}),
    credentials?.device_id,
    credentials?.ticket,
    credentials?.access_token,
  ];
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 8) body = body.replaceAll(secret, "[已隐藏]");
  }
  return body.length > MAX_PREVIEW_LENGTH
    ? `${body.slice(0, MAX_PREVIEW_LENGTH - 1).toWellFormed()}…`
    : body;
}

function writebackFailure(err, stage) {
  // A remote error can contain credentials or arbitrary text. Expose only
  // numeric status and known classifications, never the exception message.
  if (err instanceof FeishuUserError) {
    if (Number.isInteger(err.httpStatus)) return { stage, code: "gateway_http", status: err.httpStatus };
    if (Number.isInteger(err.gatewayStatus)) return { stage, code: "gateway_rejected", status: err.gatewayStatus };
  }
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return { stage, code: "gateway_timeout" };
  return { stage, code: "writeback_error" };
}

export function normalizeWireMessage(msg) {
  const out = { ...msg };
  if (typeof out.type === "number") {
    out.type = TYPE_NAMES[out.type] || "OTHER";
  }
  if (!Array.isArray(out.mentions)) out.mentions = [];
  return out;
}

export class UserChannelEngine {
  constructor({
    config,
    credentialsPath,
    ledger,
    observedChats = null,
    client = new FeishuUserClient(),
    executor = null,
    listenerFactory = null,
    logFn = () => {},
  }) {
    this.config = config;
    this.credentialsPath = credentialsPath;
    this.ledger = ledger || new MessageLedger("./ledger.json");
    this.observedChats = observedChats;
    this._groupNames = new ObservedGroupNames();
    this.client = client;
    this.executor = executor || ((spec, prompt, options) => runHeadlessAgent(spec, prompt, { ...options, logFn }));
    this.listenerFactory =
      listenerFactory ||
      ((creds, onMessages, onLink) => new FeishuUserListener({ creds, onMessages, onLink }));
    this.log = logFn;

    this.rules = compileRules(config);
    this.recentByChat = new Map();
    this.recentEvents = [];
    this._recentActivity = [];
    this.stats = {
      messagesObserved: 0,
      matched: 0,
      replied: 0,
      failed: 0,
    };
    this.linkState = "down";
    this.lastError = "";
    this._credentials = null;
    this._stopped = false;
    this._activeListener = null;
    this._inFlight = new Set();
    this._chatQueues = new Map();
    this._reconnectTimer = null;
  }

  _owners() {
    const owners = new Set();
    if (this.config.ownerId) owners.add(String(this.config.ownerId));
    if (this._credentials?.user_id) owners.add(String(this._credentials.user_id));
    return owners;
  }

  _pushEvent(evt) {
    this.recentEvents.push({ ts: Math.floor(Date.now() / 1000), ...evt });
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents = this.recentEvents.slice(-MAX_RECENT_EVENTS);
    }
  }

  _beginActivity(message, plan) {
    const activity = {
      id: randomUUID(),
      matchedAt: Date.now(),
      status: "queued",
      rule: plan.rule,
      agent: plan.agent,
      mode: plan.reply,
      chatId: String(message.chat || "").slice(0, 128),
      chatType: CHAT_TYPES.has(message.chatType) ? message.chatType : "unknown",
      messageId: String(message.id || "").slice(0, 128),
      rootId: String(message.root || "").slice(0, 128),
      messagePreview: preview(message.text, this._credentials),
    };
    this._recentActivity.push(activity);
    if (this._recentActivity.length > MAX_RECENT_ACTIVITY) this._recentActivity.shift();
    return activity;
  }

  listRecentActivity() {
    return this._recentActivity.slice().reverse();
  }

  withObservedGroupNames(chats, refresh = false) {
    const credentials = this._stopped ? null : this._credentials;
    const lookup = refresh && this.linkState === "up" && typeof this.client.getGroupName === "function"
      ? (id) => this.client.getGroupName(credentials, id)
      : null;
    return this._groupNames.annotate(chats, credentials, lookup);
  }

  _observe(messages) {
    const owners = this._owners();
    for (const msg of messages) {
      if (msg.type !== "TEXT" && msg.type !== "POST") continue;
      const text = String(msg.text || "").trim();
      if (!text) continue;
      this.stats.messagesObserved += 1;
      const chat = String(msg.chat || "");
      if (chat && this.observedChats) {
        this.observedChats.record(chat, { isOwner: owners.has(String(msg.sender || "")), chatType: msg.chatType });
      }
      let bucket = this.recentByChat.get(chat);
      if (!bucket) {
        bucket = [];
        this.recentByChat.set(chat, bucket);
      }
      let replaced = false;
      if (msg.id) {
        for (let i = bucket.length - 1; i >= 0; i -= 1) {
          if (bucket[i].id === msg.id) {
            bucket[i] = msg;
            replaced = true;
            break;
          }
        }
      }
      if (!replaced) {
        bucket.push(msg);
        if (bucket.length > MAX_CHAT_BUFFER) {
          bucket.splice(0, bucket.length - MAX_CHAT_BUFFER);
        }
      }
    }
  }

  _contextFor(message) {
    const limit = Number(this.config.contextMessages || 0);
    if (limit <= 0) return [];
    const bucket = this.recentByChat.get(String(message.chat || "")) || [];
    const progress = String(this.config.editProgressText || "").trim();
    const filtered = bucket.filter(
      (m) => m.id !== message.id && (!progress || String(m.text || "").trim() !== progress)
    );
    return filtered.slice(-limit);
  }

  _withContext(message, prompt) {
    const ctx = this._contextFor(message);
    if (!ctx.length) return prompt;
    const lines = [`[Recent ${ctx.length} chat messages for context]`];
    for (const item of ctx) {
      lines.push(`- ${String(item.text || "").replace(/\n/g, " ").slice(0, 200)}`);
    }
    lines.push("", "[Current instruction]", prompt);
    return lines.join("\n");
  }

  async onMessages(rawMessages) {
    const messages = (rawMessages || []).map(normalizeWireMessage);
    this._observe(messages);
    const owners = this._owners();
    const suffix = this.config.suffix || DEFAULT_SUFFIX;
    const quoteFooter = String(this.config.quoteFooter || "").trim();
    const tails = quoteFooter ? [suffix, quoteFooter] : [suffix];

    for (const msg of messages) {
      const plan = matchMessage(msg, this.rules, owners, tails, { loginOwnerId: this._credentials?.user_id });
      if (!plan) continue;
      let claimed = true;
      try {
        claimed = await this.ledger.claim(msg.id);
      } catch {
        this.log("ledger_claim_error", { msgTail: String(msg.id || "").slice(-6) });
        claimed = true;
      }
      if (!claimed) continue;

      this.stats.matched += 1;
      const activity = this._beginActivity(msg, plan);
      this.log("rule_matched", { rule: plan.rule, agent: plan.agent, chat: msg.chat, mode: plan.reply });
      const chatKey = String(msg.chat || "__global__");
      const prev = this._chatQueues.get(chatKey) || Promise.resolve();
      const task = prev
        .catch(() => {})
        .then(() => this._respond(msg, plan, activity))
        .finally(() => {
          this._inFlight.delete(task);
          if (this._chatQueues.get(chatKey) === task) {
            this._chatQueues.delete(chatKey);
          }
        });
      this._chatQueues.set(chatKey, task);
      this._inFlight.add(task);
    }
  }

  async waitIdle() {
    while (this._inFlight.size > 0) {
      await Promise.allSettled([...this._inFlight]);
    }
  }

  async _sendReply(message, body, { quoteFooter = "" } = {}) {
    const root = String(message.root || "").trim();
    const opts = { markdown: true };
    if (quoteFooter) opts.quoteFooter = quoteFooter;
    if (root) {
      opts.rootId = root;
      opts.parentId = root;
    }
    return this.client.sendText(this._credentials, message.chat, body, opts);
  }

  async _respond(message, plan, activity) {
    const msgId = String(message.id || "");
    const agents = this.config.agents || {};
    const spec = Object.hasOwn(agents, plan.agent) ? agents[plan.agent] : {};
    const badge = String(spec.badgeReaction || "").trim();
    const quoteFooter = String(this.config.quoteFooter || "").trim();
    const suffix = this.config.suffix || DEFAULT_SUFFIX;
    const editProgressText = String(this.config.editProgressText || "").trim();
    let ok = false;
    let stage = "agent";
    activity.status = "running";

    try {
      if (badge) {
        await this.client.react(this._credentials, msgId, badge).catch(() => {});
      }
      await this.client.react(this._credentials, msgId, ON_IT).catch(() => {});

      if (plan.reply === "edit" && editProgressText) {
        await this.client.editText(this._credentials, msgId, editProgressText, { markdown: false }).catch(() => {});
      }

      const fullPrompt = plan.useChatContext === false ? plan.prompt : this._withContext(message, plan.prompt);
      let agentFailure = "agent_no_response";
      const replyText = await this.executor(spec, fullPrompt, {
        onFailure(code) {
          if (AGENT_FAILURE_CODES.has(code)) agentFailure = code;
        },
      });
      const hasReply = Boolean(String(replyText || "").trim());
      const baseBody = (hasReply ? String(replyText) : "(No response from agent)").trimEnd();
      const body = quoteFooter ? baseBody : baseBody + suffix;
      stage = plan.reply;
      let replyId;
      if (plan.reply === "edit") {
        await this.client.editText(this._credentials, msgId, body, {
          ...(quoteFooter ? { quoteFooter } : {}), markdown: true,
        });
        replyId = msgId;
      } else {
        replyId = await this._sendReply(message, body, { quoteFooter });
      }

      ok = hasReply;
      activity.status = ok ? "replied" : "failed";
      activity.replyPreview = preview(baseBody, this._credentials);
      if (typeof replyId === "string" && replyId) activity.replyMessageId = replyId.slice(0, 128);
      if (!ok) activity.error = { stage: "agent", code: agentFailure };
      if (ok) this.stats.replied += 1;
      else this.stats.failed += 1;
      this._pushEvent({ rule: plan.rule, agent: plan.agent, mode: plan.reply, ok });
      this.log("replied", { rule: plan.rule, agent: plan.agent, mode: plan.reply, ok });
    } catch (err) {
      this.stats.failed += 1;
      activity.status = "failed";
      const failure = stage === "agent" ? { stage, code: "agent_exception" } : writebackFailure(err, stage);
      activity.error = failure;
      this.lastError = `${failure.code}${failure.status === undefined ? "" : `:${failure.status}`}`;
      this._pushEvent({ rule: plan.rule, agent: plan.agent, mode: plan.reply, ok: false });
      this.log("respond_failed", { rule: plan.rule, agent: plan.agent, error: this.lastError });
    } finally {
      activity.finishedAt = Date.now();
      await this.client.unreact(this._credentials, msgId, ON_IT).catch(() => {});
      await this.client.react(this._credentials, msgId, ok ? DONE : FAILED).catch(() => {});
    }
  }

  async runLoop() {
    let delayMs = 5_000;
    while (!this._stopped) {
      try {
        this._credentials = await loadCredentials(this.credentialsPath);
        this._groupNames.clear(this._credentials);
        const listener = this.listenerFactory(
          this._credentials,
          (msgs) => {
            this.onMessages(msgs).catch(() => {});
          },
          (linkState) => {
            this.linkState = linkState;
            if (linkState === "up") {
              delayMs = 5_000;
              this.lastError = "";
            }
            this.log("link_state", { state: linkState });
          }
        );
        this._activeListener = listener;
        await listener.run();
      } catch (err) {
        this.linkState = "down";
        this.lastError = `${err?.name || "Error"}:${String(err?.message || err).slice(0, 140)}`;
        this.log("listener_error", { error: this.lastError });
      } finally {
        this._activeListener = null;
      }

      if (this._stopped) break;
      await new Promise((resolve) => {
        this._reconnectTimer = setTimeout(resolve, delayMs);
        this._reconnectTimer.unref?.();
      });
      this._reconnectTimer = null;
      delayMs = Math.min(delayMs * 2, 60_000);
    }
  }

  stop() {
    this._stopped = true;
    this._groupNames.clear();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._activeListener) {
      try {
        this._activeListener.stop();
      } catch {
        // Ignore stop errors.
      }
      this._activeListener = null;
    }
  }
}
