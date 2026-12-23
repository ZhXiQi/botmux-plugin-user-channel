import test from "node:test";
import assert from "node:assert/strict";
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
