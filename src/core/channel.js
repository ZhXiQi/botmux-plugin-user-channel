/**
 * User Channel orchestration engine:
 *   WebSocket push -> rolling per-chat context -> pure rule matching -> durable ledger dedupe
 *   -> Botmux headless turn -> Markdown RichText reply/edit as owner + emoji status lifecycle.
 */
import * as wire from "./wire.js";
import { FeishuUserClient, FeishuUserListener, loadCredentials } from "./client.js";
import { compileRules, DEFAULT_SUFFIX, matchMessage } from "./rules.js";
import { runHeadlessAgent } from "./executor.js";
import { MessageLedger } from "./ledger.js";

const TYPE_NAMES = Object.freeze({
  [wire.MSG_TYPE_TEXT]: "TEXT",
  [wire.MSG_TYPE_POST]: "POST",
});

const ON_IT = "OnIt";
const DONE = "DONE";
const FAILED = "CrossMark";
const MAX_CHAT_BUFFER = 50;
const MAX_RECENT_EVENTS = 50;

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
    this.client = client;
    this.executor = executor || ((spec, prompt) => runHeadlessAgent(spec, prompt, { logFn }));
    this.listenerFactory =
      listenerFactory ||
      ((creds, onMessages, onLink) => new FeishuUserListener({ creds, onMessages, onLink }));
    this.log = logFn;

    this.rules = compileRules(config);
    this.recentByChat = new Map();
    this.recentEvents = [];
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
      this.log("rule_matched", { rule: plan.rule, agent: plan.agent, chat: msg.chat, mode: plan.reply });
      const chatKey = String(msg.chat || "__global__");
      const prev = this._chatQueues.get(chatKey) || Promise.resolve();
      const task = prev
        .catch(() => {})
        .then(() => this._respond(msg, plan))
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

  async _respond(message, plan) {
    const msgId = String(message.id || "");
    const spec = (this.config.agents || {})[plan.agent] || {};
    const badge = String(spec.badgeReaction || "").trim();
    const quoteFooter = String(this.config.quoteFooter || "").trim();
    const suffix = this.config.suffix || DEFAULT_SUFFIX;
    const editProgressText = String(this.config.editProgressText || "").trim();
    let ok = false;

    try {
      if (badge) {
        await this.client.react(this._credentials, msgId, badge).catch(() => {});
      }
      await this.client.react(this._credentials, msgId, ON_IT).catch(() => {});

      if (plan.reply === "edit" && editProgressText) {
        await this.client.editText(this._credentials, msgId, editProgressText, { markdown: false }).catch(() => {});
      }

      const fullPrompt = plan.useChatContext === false ? plan.prompt : this._withContext(message, plan.prompt);
      const replyText = await this.executor(spec, fullPrompt);
      const hasReply = Boolean(String(replyText || "").trim());
      const baseBody = (hasReply ? String(replyText) : "(No response from agent)").trimEnd();

      if (quoteFooter) {
        if (plan.reply === "edit") {
          await this.client.editText(this._credentials, msgId, baseBody, { quoteFooter, markdown: true });
        } else {
          await this._sendReply(message, baseBody, { quoteFooter });
        }
      } else {
        const body = baseBody + suffix;
        if (plan.reply === "edit") {
          await this.client.editText(this._credentials, msgId, body, { markdown: true });
        } else {
          await this._sendReply(message, body);
        }
      }

      ok = hasReply;
      if (ok) this.stats.replied += 1;
      else this.stats.failed += 1;
      this._pushEvent({ rule: plan.rule, agent: plan.agent, mode: plan.reply, ok });
      this.log("replied", { rule: plan.rule, agent: plan.agent, mode: plan.reply, ok });
    } catch (err) {
      this.stats.failed += 1;
      this.lastError = `${err?.name || "Error"}:${String(err?.message || err).slice(0, 140)}`;
      this._pushEvent({ rule: plan.rule, agent: plan.agent, mode: plan.reply, ok: false });
      this.log("respond_failed", { rule: plan.rule, agent: plan.agent, error: this.lastError });
    } finally {
      await this.client.unreact(this._credentials, msgId, ON_IT).catch(() => {});
      await this.client.react(this._credentials, msgId, ok ? DONE : FAILED).catch(() => {});
    }
  }

  async runLoop() {
    let delayMs = 5_000;
    while (!this._stopped) {
      try {
        this._credentials = await loadCredentials(this.credentialsPath);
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
