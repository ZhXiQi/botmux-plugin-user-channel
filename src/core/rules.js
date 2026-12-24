/**
 * Pure trigger rule compiler and matcher for User Channel.
 *
 * Security & loop-prevention invariants:
 * - `scope` defaults to `"self"` (only reacts to the owner's own messages).
 * - `scope: "any"` explicitly opts into matching messages from other senders
 *   (e.g. when someone `@` mentions the owner in an allowlisted chat).
 * - `dm_mention` needs a confirmed P2P chat, a human sender (including the
 *   owner), and a direct mention of the active login identity. Missing
 *   metadata never implies a match. An optional `dmKeyword` can further
 *   restrict the match to a keyword in the same message's body.
 * - `mention_keyword` needs a direct mention and a keyword in the same
 *   message's body, unless `ownerSkipsKeyword` is enabled and the sender is
 *   the active login identity. The exception never bypasses the mention.
 * - Messages ending with the configured AI reply suffix or quote footer never trigger,
 *   preventing self-trigger loops.
 * - Rules are evaluated strictly in configured order (first match wins).
 */

export const DM_MENTION = "dm_mention";
export const MENTION_KEYWORD = "mention_keyword";
export const TRIGGER_KINDS = Object.freeze(["command", "mention", DM_MENTION, "keyword", MENTION_KEYWORD]);
export const SCOPES = Object.freeze(["self", "any"]);
export const REPLY_MODES = Object.freeze(["send", "edit"]);
export const DEFAULT_SUFFIX = "\n\n> 🤖 AI Reply";
export const COMMAND_RE = /^\/[a-z0-9][a-z0-9_-]{0,31}$/;

export function isMentionTrigger(kind) {
  // These two have a fixed trigger value ("me"); mention_keyword takes text.
  return kind === "mention" || kind === DM_MENTION;
}

export function isKeywordTrigger(kind) {
  return kind === "keyword" || kind === MENTION_KEYWORD;
}

const BOUNDARY_CHARS = new Set(["", " ", "\t", "\n", ":", "："]);

export class RuleError extends Error {
  constructor(message) {
    super(message);
    this.name = "RuleError";
  }
}

function ownerSet(owner) {
  if (owner instanceof Set) {
    return new Set([...owner].map((v) => String(v || "").trim()).filter(Boolean));
  }
  if (Array.isArray(owner)) {
    return new Set(owner.map((v) => String(v || "").trim()).filter(Boolean));
  }
  const single = String(owner || "").trim();
  return single ? new Set([single]) : new Set();
}

function suffixList(suffix) {
  const list = Array.isArray(suffix) ? suffix : [suffix];
  return list.map((s) => String(s || "").trim()).filter(Boolean);
}

function mentionTargets(message) {
  return Array.isArray(message?.mentions) ? message.mentions : [];
}

function mentionsOwner(message, owners) {
  const legacy = Array.isArray(message?.legacyMentionIds) ? message.legacyMentionIds : [];
  return mentionTargets(message).some((m) => owners.has(String(m?.id || "").trim()))
    || legacy.some((id) => owners.has(String(id).trim()))
    || Boolean(message?.atMe || message?.at_me);
}

function isStructuredHumanMention(message, loginOwnerId) {
  const sender = String(message?.sender || "").trim();
  // Use the active login identity, not the configurable legacy owner alias.
  return Boolean(
    loginOwnerId && sender
    && String(message?.chat || "").trim()
    && message.senderType === "user" && !message.deleted
    && mentionTargets(message).some((m) => m?.id === loginOwnerId)
  );
}

export class CompiledRule {
  constructor({ name, agent, kind, value, dmKeyword, ownerSkipsKeyword, scope, reply, chats, senders, description }) {
    this.name = name;
    this.agent = agent;
    this.kind = kind;
    this.value = value;
    this.dmKeyword = dmKeyword;
    this.ownerSkipsKeyword = ownerSkipsKeyword;
    this.scope = scope;
    this.reply = reply;
    this.chats = new Set(chats || []);
    this.senders = new Set(senders || []);
    this.description = description || "";
  }

  allows(message, owners) {
    const sender = String(message?.sender || "").trim();
    if (this.scope === "self" && (!sender || !owners.has(sender))) {
      return false;
    }
    if (this.senders.size > 0 && !this.senders.has(sender)) {
      return false;
    }
    const chat = String(message?.chat || "").trim();
    if (this.chats.size > 0 && !this.chats.has(chat)) {
      return false;
    }
    return true;
  }

  promptFor(message) {
    const text = String(message?.text || "");
    if (this.kind === "command") {
      const stripped = text.trimStart();
      if (!stripped.toLowerCase().startsWith(this.value.toLowerCase())) {
        return null;
      }
      const rest = stripped.slice(this.value.length);
      const boundary = rest.slice(0, 1);
      if (!BOUNDARY_CHARS.has(boundary)) {
        return null;
      }
      return rest.replace(/^[ \t\n:：]+/, "");
    }
    return text;
  }
}

export function compileRule(raw, index = 0) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RuleError(`rule ${index} is not an object`);
  }
  const name = String(raw.name || "").trim();
  const agent = String(raw.agent || "").trim();
  if (!name || !agent) {
    throw new RuleError(`rule ${index} needs name and agent`);
  }
  const on = raw.on;
  if (!on || typeof on !== "object" || Array.isArray(on)) {
    throw new RuleError(`${name}: "on" must be an object with one trigger`);
  }
  const entries = Object.entries(on).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (entries.length !== 1) {
    throw new RuleError(`${name}: "on" must have exactly one trigger`);
  }
  const [kind, rawValue] = entries[0];
  if (!TRIGGER_KINDS.includes(kind)) {
    throw new RuleError(`${name}: unknown trigger "${kind}"`);
  }

  let value;
  if (kind === "command") {
    value = String(rawValue || "").trim();
    if (!COMMAND_RE.test(value)) {
      throw new RuleError(`${name}: command must look like /name (lowercase)`);
    }
  } else if (isKeywordTrigger(kind)) {
    if (kind === MENTION_KEYWORD && typeof rawValue !== "string") {
      throw new RuleError(`${name}: mention_keyword requires a non-empty keyword string`);
    }
    value = String(rawValue || "").trim();
    if (!value) {
      throw new RuleError(`${name}: keyword cannot be empty`);
    }
  } else {
    if (kind === DM_MENTION && rawValue !== "me") {
      throw new RuleError(`${name}: dm_mention must be "me"`);
    }
    value = "me";
  }

  if (raw.dmKeyword !== undefined && typeof raw.dmKeyword !== "string") {
    throw new RuleError(`${name}: dmKeyword must be a string`);
  }
  const dmKeyword = raw.dmKeyword?.trim() ?? "";
  if (dmKeyword && kind !== DM_MENTION) {
    throw new RuleError(`${name}: dmKeyword is only valid for dm_mention`);
  }
  const { ownerSkipsKeyword = false } = raw;
  if (typeof ownerSkipsKeyword !== "boolean") {
    throw new RuleError(`${name}: ownerSkipsKeyword must be a boolean`);
  }
  if (ownerSkipsKeyword && kind !== MENTION_KEYWORD) {
    throw new RuleError(`${name}: ownerSkipsKeyword is only valid for mention_keyword`);
  }

  const scope = String(raw.scope || (kind === DM_MENTION ? "any" : "self")).trim();
  if (!SCOPES.includes(scope)) {
    throw new RuleError(`${name}: scope must be self or any`);
  }
  const reply = String(raw.reply || "send").trim();
  if (!REPLY_MODES.includes(reply)) {
    throw new RuleError(`${name}: reply must be send or edit`);
  }
  if (kind === DM_MENTION && (scope !== "any" || reply !== "send")) {
    throw new RuleError(`${name}: dm_mention requires scope=any and reply=send`);
  }

  const chats = Array.isArray(raw.chats) ? raw.chats.map((c) => String(c).trim()).filter(Boolean) : [];
  const senders = Array.isArray(raw.senders) ? raw.senders.map((s) => String(s).trim()).filter(Boolean) : [];
  return new CompiledRule({
    name,
    agent,
    kind,
    value,
    dmKeyword,
    ownerSkipsKeyword,
    scope,
    reply,
    chats,
    senders,
    description: String(raw.description || "").trim(),
  });
}

export function compileRules(config) {
  const rawList = config?.rules ?? [];
  if (!Array.isArray(rawList)) {
    throw new RuleError("rules must be an array");
  }
  const compiled = rawList.map((item, idx) => compileRule(item, idx));
  const seen = new Set();
  for (const r of compiled) {
    if (seen.has(r.name)) {
      throw new RuleError(`duplicate rule name: ${r.name}`);
    }
    seen.add(r.name);
  }
  return compiled;
}

export function matchMessage(message, rules, owner, suffix = DEFAULT_SUFFIX, { loginOwnerId = "" } = {}) {
  const msgType = message?.type;
  if (msgType !== "TEXT" && msgType !== "POST") {
    return null;
  }
  const text = String(message?.text || "");
  const trimmedEnd = text.trimEnd();
  for (const tail of suffixList(suffix)) {
    if (trimmedEnd.endsWith(tail)) {
      return null;
    }
  }
  const owners = ownerSet(owner);
  const loginOwner = String(loginOwnerId || "").trim();
  for (const rule of rules) {
    if (!rule.allows(message, owners)) continue;
    if (rule.kind === "mention" && !mentionsOwner(message, owners)) continue;
    const isDmMention = rule.kind === DM_MENTION;
    const isMentionKeyword = rule.kind === MENTION_KEYWORD;
    const strictMention = isDmMention || isMentionKeyword;
    if (strictMention) {
      if (isDmMention && message.chatType !== "p2p") continue;
      if (!isStructuredHumanMention(message, loginOwner)) continue;
      const keyword = isDmMention ? rule.dmKeyword : rule.value;
      // The legacy/configurable owner set must not grant this exception.
      const skipKeyword = isMentionKeyword && rule.ownerSkipsKeyword === true
        && String(message.sender || "").trim() === loginOwner;
      if (keyword && !skipKeyword && !String(message.textWithoutMentions ?? "").includes(keyword)) continue;
    }
    if (rule.kind === "keyword" && !text.includes(rule.value)) continue;
    const prompt = rule.promptFor(message);
    if (prompt === null) continue;
    return {
      rule: rule.name,
      agent: rule.agent,
      prompt,
      reply: rule.reply,
      command: rule.kind === "command" ? rule.value : "",
      ...(strictMention ? { useChatContext: false } : {}),
    };
  }
  return null;
}

// Simulate the message body and mention separately, not the login identity.
export function matchTestMessage(input, rules, owner, suffix, { loginOwnerId = "" } = {}) {
  const { text, chat, chatType, sender, senderRole, mentions, atMe } = input;
  const isDm = chatType === "p2p";
  const knownChatType = isDm || chatType === "group" || chatType === "topic_group";
  const isAtMe = atMe === true;
  const loginOwner = String(loginOwnerId || "").trim();
  const simulatedOwner = owner || loginOwner || "owner_self";
  let simulatedPeer = "dry_run_peer";
  while (simulatedPeer === loginOwner || simulatedPeer === String(simulatedOwner).trim()) simulatedPeer += "_";
  const defaultSender = senderRole === "login_owner" ? loginOwner
    : senderRole === "peer" || isDm ? simulatedPeer : simulatedOwner;
  const body = String(text ?? "");
  return matchMessage({
    type: "TEXT",
    text: body,
    textWithoutMentions: body,
    chat: String(chat || (knownChatType ? "dry_run_chat" : "")),
    chatType,
    sender: String(sender ?? defaultSender),
    senderType: "user",
    mentions: [...(Array.isArray(mentions) ? mentions : []), ...(isAtMe && loginOwner ? [{ id: loginOwner }] : [])],
    atMe: isAtMe,
  }, rules, [simulatedOwner, loginOwner], suffix, { loginOwnerId: loginOwner });
}
