import test from "node:test";
import assert from "node:assert/strict";
import { normalizeConfig } from "../src/core/config.js";
import { compileRules, matchMessage, RuleError } from "../src/core/rules.js";

test("compileRules validates trigger shapes and rejects duplicates/bad commands", () => {
  assert.throws(
    () => compileRules({ rules: [{ name: "bad", agent: "a", on: { command: "no-slash" } }] }),
    RuleError
  );
  assert.throws(
    () =>
      compileRules({
        rules: [
          { name: "dup", agent: "a", on: { command: "/a" } },
          { name: "dup", agent: "a", on: { command: "/b" } },
        ],
      }),
    /duplicate rule name/
  );
});

test("matchMessage enforces command boundaries, scope, allowlists, mention, keyword, and loop suffix", () => {
  const rules = compileRules({
    rules: [
      { name: "r-coder", agent: "coder", on: { command: "/coder" }, scope: "self", reply: "send" },
      { name: "r-review", agent: "reviewer", on: { command: "/review" }, scope: "self", reply: "edit" },
      {
        name: "r-at",
        agent: "coder",
        on: { mention: "me" },
        scope: "any",
        reply: "send",
        chats: ["chat-allowed"],
      },
      { name: "r-kw", agent: "coder", on: { keyword: "URGENT:" }, scope: "self", reply: "send" },
    ],
  });

  const owner = "owner_1";

  // Command prefix boundary: /coderx must NOT match /coder
  assert.equal(
    matchMessage({ type: "TEXT", sender: owner, chat: "c1", text: "/coderx hello" }, rules, owner),
    null
  );

  // Command match strips prefix and colon/whitespace
  const m1 = matchMessage({ type: "TEXT", sender: owner, chat: "c1", text: "/coder：check build" }, rules, owner);
  assert.deepEqual(m1, {
    rule: "r-coder",
    agent: "coder",
    prompt: "check build",
    reply: "send",
    command: "/coder",
  });

  // scope=self rejects other senders
  assert.equal(
    matchMessage({ type: "TEXT", sender: "other_user", chat: "c1", text: "/coder steal" }, rules, owner),
    null
  );

  // mention rule only fires in allowlisted chat
  assert.equal(
    matchMessage(
      { type: "TEXT", sender: "other_user", chat: "chat-other", text: "@owner help", atMe: true },
      rules,
      owner
    ),
    null
  );
  const mAt = matchMessage(
    {
      type: "TEXT",
      sender: "other_user",
      chat: "chat-allowed",
      text: "@owner please look",
      mentions: [{ id: owner }],
    },
    rules,
    owner
  );
  assert.equal(mAt.rule, "r-at");
  assert.equal(mAt.prompt, "@owner please look");

  // Keyword rule matches
  const mKw = matchMessage({ type: "POST", sender: owner, chat: "c1", text: "URGENT: prod latency" }, rules, owner);
  assert.equal(mKw.rule, "r-kw");

  // AI reply footer/suffix prevents self-trigger loops
  assert.equal(
    matchMessage(
      { type: "TEXT", sender: owner, chat: "c1", text: "/coder result\n\n🤖 AI Reply" },
      rules,
      owner,
      ["\n\n> 🤖 AI Reply", "🤖 AI Reply"]
    ),
    null
  );
});

test("dm_mention accepts genuine human P2P mentions from either the peer or the owner", () => {
  const rule = { name: "private", agent: "coder", on: { dm_mention: "me" } };
  const rules = compileRules({ rules: [rule] });
  const owner = "login_owner";
  const peer = {
    type: "TEXT", chatType: "p2p", chat: "new-private-chat", sender: "colleague",
    senderType: "user", text: "@owner request", mentions: [{ id: owner }],
  };
  const match = (changes, useRules = rules, loginOwnerId = owner) =>
    matchMessage({ ...peer, ...changes }, useRules, [owner, "legacy_alias"], undefined, { loginOwnerId });
  assert.equal(rules[0].scope, "any");
  assert.equal(rules[0].reply, "send");
  assert.equal(match({}).rule, "private");
  assert.equal(match({ chat: "another-unconfigured-private-chat", type: "POST" }).useChatContext, false);
  assert.equal(match({ sender: owner, chat: "self-chat" })?.rule, "private");
  assert.equal(match({ sender: owner })?.rule, "private");
  assert.equal(match({ sender: "legacy_alias" })?.rule, "private");
  for (const changes of [
    { chatType: "group" }, { chatType: "topic_group" }, { chatType: undefined }, { chat: "" },
    { sender: "" }, { senderType: "bot" }, { senderType: "unknown" },
    { mentions: [] }, { mentions: [], atMe: true }, { mentions: [], legacyMentionIds: [owner] },
    { sender: owner, mentions: [], atMe: true }, { sender: owner, chatType: "group" },
    { mentions: [{ id: "all" }], atMe: true }, { mentions: [{ id: "legacy_alias" }], atMe: true },
    { mentions: [{ id: "different_user" }] }, { deleted: true }, { type: "OTHER" },
    { sender: owner, text: "@owner 自动回复\n\n> 🤖 AI Reply" },
  ]) {
    assert.equal(match(changes), null, JSON.stringify(changes));
  }
  assert.equal(match({}, rules, ""), null, "missing login identity fails closed");

  const restricted = compileRules({ rules: [{ ...rule, chats: [peer.chat], senders: [peer.sender] }] });
  assert.ok(match({}, restricted));
  assert.equal(match({ sender: owner }, restricted), null);
  assert.equal(match({ sender: "stranger" }, restricted), null);
  assert.equal(match({ chat: "different-private-chat" }, restricted), null);
  for (const invalid of [{ scope: "self" }, { reply: "edit" }, { on: { dm_mention: "other" } }]) {
    assert.throws(() => compileRules({ rules: [{ ...rule, ...invalid }] }), RuleError);
  }
});

test("dm_mention can optionally require a case-sensitive keyword from the rendered body", () => {
  const raw = { name: "dm-ops", agent: "coder", on: { dm_mention: "me" } };
  const owner = "login_owner";
  const input = {
    type: "TEXT", chatType: "p2p", chat: "c1", sender: "peer", senderType: "user",
    mentions: [{ id: owner }], text: "@我 OPS 你好", textWithoutMentions: "OPS 你好",
  };
  const filtered = { ...raw, dmKeyword: " OPS " };
  const rules = compileRules(normalizeConfig({ rules: [filtered] }));
  const match = (changes = {}, useRules = rules) =>
    matchMessage({ ...input, ...changes }, useRules, owner, undefined, { loginOwnerId: owner });

  assert.deepEqual(match(), {
    rule: "dm-ops", agent: "coder", prompt: input.text, reply: "send", command: "", useChatContext: false,
  });
  assert.equal(match({ type: "POST", sender: owner, chat: "self-chat" })?.rule, "dm-ops");
  for (const changes of [
    { textWithoutMentions: "你好" },
    { textWithoutMentions: "ops 你好" },
    { text: "@OPS 你好", textWithoutMentions: "你好" },
    { textWithoutMentions: undefined },
    { mentions: [], atMe: true, legacyMentionIds: [owner] },
    { chatType: "group" },
    { chatType: "topic_group" },
    { chatType: undefined },
  ]) {
    assert.equal(match(changes), null, JSON.stringify(changes));
  }
  for (const rule of [raw, { ...raw, dmKeyword: "\t " }]) {
    const unfiltered = compileRules({ rules: [rule] });
    assert.equal(match({ text: "@我 你好", textWithoutMentions: undefined }, unfiltered)?.rule, "dm-ops");
    assert.equal(match({ mentions: [] }, unfiltered), null);
  }

  const restricted = compileRules({ rules: [{ ...filtered, chats: ["c1"], senders: ["peer"] }] });
  assert.ok(match({}, restricted));
  assert.equal(match({ chat: "c2" }, restricted), null);
  assert.equal(match({ sender: "another_peer" }, restricted), null);

  for (const dmKeyword of [null, false, 0, {}, []]) {
    assert.throws(() => compileRules(normalizeConfig({ rules: [{ ...raw, dmKeyword }] })), /dmKeyword must be a string/);
  }
  assert.throws(() => compileRules({ rules: [{ ...filtered, on: { mention: "me" } }] }), /only valid for dm_mention/);
  assert.throws(() => compileRules({ rules: [{ ...raw, on: { ...raw.on, keyword: "OPS" } }] }), /exactly one trigger/);
});

test("mention_keyword needs a real login-user mention and a case-sensitive keyword in the same body", () => {
  const owner = "login_owner";
  const raw = { name: "at-ops", agent: "coder", on: { mention_keyword: " OPS " } };
  const rules = compileRules({ rules: [{ ...raw, scope: "any", chats: ["c1"], senders: ["peer", owner] }] });
  const input = {
    type: "TEXT", sender: "peer", senderType: "user", chat: "c1", chatType: "group",
    mentions: [{ id: owner }], text: "@我 OPS 这条待跟进", textWithoutMentions: "OPS 这条待跟进",
  };
  const match = (changes = {}, useRules = rules, loginOwnerId = owner) =>
    matchMessage({ ...input, ...changes }, useRules, [owner, "legacy_alias"], undefined, { loginOwnerId });
  assert.deepEqual(match(), {
    rule: "at-ops", agent: "coder", prompt: input.text, reply: "send", command: "", useChatContext: false,
  });
  assert.ok(match({ type: "POST", chatType: "topic_group" }));
  assert.ok(match({ chatType: "p2p", sender: owner }));
  assert.equal(match({}, compileRules({ rules: [raw] })), null, "defaults to self");
  assert.equal(match({}, rules, ""), null, "a configured owner alias does not replace the login identity");
  for (const changes of [
    { mentions: [] },
    { mentions: [], atMe: true },
    { mentions: [], legacyMentionIds: [owner] },
    { mentions: [{ id: "all" }], atMe: true },
    { mentions: [{ id: "legacy_alias" }], atMe: true },
    { mentions: [{ id: "another_user" }], atMe: true },
    { textWithoutMentions: "ops 这条待跟进" },
    { text: "@OPS 你好", textWithoutMentions: "你好" },
    { textWithoutMentions: undefined },
    { chat: "not-allowlisted" }, { sender: "not-allowlisted" },
    { senderType: "bot" }, { senderType: "unknown" },
    { deleted: true }, { type: "OTHER" },
    { text: `${input.text}\n\n> 🤖 AI Reply` },
  ]) {
    assert.equal(match(changes), null, JSON.stringify(changes));
  }
  for (const value of ["", "  ", true, 123, null]) {
    assert.throws(() => compileRules({ rules: [{ ...raw, on: { mention_keyword: value } }] }), RuleError);
  }
});

test("mention_keyword exempts only the actual login sender when the owner option is on", () => {
  const owner = "login_owner";
  const alias = "configured_owner";
  const raw = { name: "at-ops", agent: "coder", on: { mention_keyword: "OPS" }, scope: "any" };
  const compile = (patch) => compileRules(normalizeConfig({ rules: [{ ...raw, ...patch }] }));
  const active = compile({ ownerSkipsKeyword: true, chats: ["c1"], senders: [owner, alias, "peer"] });
  const input = {
    type: "TEXT", chatType: "group", chat: "c1", sender: owner, senderType: "user",
    mentions: [{ id: owner }], text: "@我 请确认", textWithoutMentions: "请确认",
  };
  const match = (changes = {}, rules = active, loginOwnerId = owner) =>
    matchMessage({ ...input, ...changes }, rules, [alias, owner], undefined, { loginOwnerId });
  assert.equal(match({}, compile({})), null, "previous configurations still require the keyword");
  assert.equal(match({}, compile({ ownerSkipsKeyword: false })), null);
  assert.deepEqual(match(), {
    rule: "at-ops", agent: "coder", prompt: input.text, reply: "send", command: "", useChatContext: false,
  });
  assert.equal(match({ chatType: "topic_group", type: "POST" })?.rule, "at-ops");
  assert.equal(match({ chatType: "p2p", text: "@我", textWithoutMentions: "" })?.rule, "at-ops");
  assert.equal(match({ sender: "peer", textWithoutMentions: "请确认 OPS" })?.rule, "at-ops");
  for (const changes of [
    { sender: "peer" }, { sender: alias },
    { sender: "peer", text: "@OPS 请确认" },
    { mentions: [], atMe: true, legacyMentionIds: [owner], textWithoutMentions: "OPS" },
    { mentions: [{ id: alias }], atMe: true }, { mentions: [{ id: "all" }], atMe: true },
    { sender: "" }, { senderType: "bot" }, { senderType: "unknown" }, { deleted: true },
    { chat: "" }, { chat: "blocked" }, { type: "OTHER" },
    { text: `${input.text}\n\n> 🤖 AI Reply` },
  ]) {
    assert.equal(match(changes), null, JSON.stringify(changes));
  }
  assert.equal(match({}, active, ""), null, "no login ID means no bypass or match");
  assert.equal(match({}, compile({ ownerSkipsKeyword: true, senders: ["peer"] })), null, "sender allowlist still gates the owner");
  assert.equal(match({ sender: "peer", textWithoutMentions: "OPS" },
    compile({ ownerSkipsKeyword: true, scope: "self" })), null, "scope still gates peers");

  for (const value of [null, "true", "false", 0, 1, [], {}]) {
    assert.throws(() => compile({ ownerSkipsKeyword: value }), /ownerSkipsKeyword must be a boolean/);
  }
  assert.throws(() => compile({ ownerSkipsKeyword: true, on: { dm_mention: "me" } }), /only valid for mention_keyword/);
  assert.throws(() => compile({ ownerSkipsKeyword: true, on: { mention_keyword: " " } }), /keyword cannot be empty/);
});
