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
