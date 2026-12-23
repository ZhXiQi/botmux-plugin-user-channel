import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeConfig } from "../src/core/config.js";
import { acquireInstanceLock, MessageLedger } from "../src/core/ledger.js";
import { runHeadlessAgent } from "../src/core/executor.js";
import { FeishuUserClient } from "../src/core/client.js";
import { UserChannelEngine } from "../src/core/channel.js";
import * as wire from "../src/core/wire.js";
import { OWNER, CHAT, MSG, pushEntry } from "./fixtures/push.mjs";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("MessageLedger deduplicates persistently across reloads and acquireInstanceLock guards single instance", async (t) => {
  const dir = makeTempDir(t);
  const ledgerPath = join(dir, "ledger.json");
  const ledger1 = new MessageLedger(ledgerPath);
  assert.equal(await ledger1.claim("m1"), true);
  assert.equal(await ledger1.claim("m1"), false);

  // Fresh instance reloads persisted dedupe state
  const ledger2 = new MessageLedger(ledgerPath);
  assert.equal(await ledger2.claim("m1"), false);
  assert.equal(await ledger2.claim("m2"), true);
  assert.equal(await ledger2.size(), 2);

  // Single-instance lock blocks a second active holder
  const lockPath = join(dir, "user-channel.lock");
  const lock1 = await acquireInstanceLock(lockPath);
  assert.ok(lock1);
  const lock2 = await acquireInstanceLock(lockPath);
  assert.equal(lock2, null);
  await lock1.release();

  // Stale dead PID lock is recovered automatically
  writeFileSync(lockPath, JSON.stringify({ pid: 999999999, startedAt: 1 }), "utf8");
  const lock3 = await acquireInstanceLock(lockPath);
  assert.ok(lock3);
  await lock3.release();
});

test("runHeadlessAgent invokes botmux headless run + result with argv safety and cleans temp prompt file", async () => {
  const calls = [];
  let pollCount = 0;
  const output = await runHeadlessAgent(
    { botId: "cli_a1b2c3d4e5f60001", model: "gpt-test", reasoningEffort: "medium", timeoutSeconds: 60 },
    "summarize status",
    {
      botmuxBin: "/usr/local/bin/botmux",
      pollIntervalMs: 10,
      runner: async (bin, argv) => {
        calls.push({ bin, argv });
        if (argv[0] === "headless" && argv[1] === "run") {
          return {
            status: 0,
            stdout: JSON.stringify({
              ok: true,
              created: { sessionId: "sess_1", headlessId: "hl_1" },
              trigger: { triggerId: "trg_1" },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        pollCount += 1;
        if (pollCount === 1) {
          return { status: 0, stdout: JSON.stringify({ state: "running" }), stderr: "", timedOut: false };
        }
        return {
          status: 0,
          stdout: JSON.stringify({ state: "completed", output: { content: "All systems green." } }),
          stderr: "",
          timedOut: false,
        };
      },
    }
  );

  assert.equal(output, "All systems green.");
  assert.equal(calls[0].bin, "/usr/local/bin/botmux");
  assert.equal(calls[0].argv.includes("--reasoning-effort"), true);
  assert.equal(calls[1].argv[1], "result");
});

test("runHeadlessAgent exits immediately on terminal not_found state without polling until timeout", async () => {
  let resultPolls = 0;
  const output = await runHeadlessAgent(
    { botId: "cli_a1b2c3d4e5f60001", timeoutSeconds: 60 },
    "check",
    {
      pollIntervalMs: 10,
      runner: async (_bin, argv) => {
        if (argv[1] === "run") {
          return {
            status: 0,
            stdout: JSON.stringify({
              ok: true,
              created: { sessionId: "sess_x", headlessId: "hl_x" },
              trigger: { triggerId: "trg_x" },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        resultPolls += 1;
        return {
          status: 0,
          stdout: JSON.stringify({ state: "not_found" }),
          stderr: "",
          timedOut: false,
        };
      },
    }
  );
  assert.equal(output, "");
  assert.equal(resultPolls, 1);
});

test("FeishuUserClient sendText falls back to inlineOnly when gateway rejects block RichText", async () => {
  const sentCmds = [];
  let attempt = 0;
  const fakeFetch = async (_url, init) => {
    attempt += 1;
    sentCmds.push(init.headers["x-command"]);
    const status = attempt === 1 ? 500 : 0;
    const body = Buffer.concat([
      wire.varintField(2, 1),
      wire.varintField(3, wire.CMD_PUT_MESSAGE),
      wire.varintField(4, status),
      wire.bytesField(5, wire.bytesField(1, wire.stringField(1, "7000000000000008888"))),
    ]);
    return { ok: true, status: 200, arrayBuffer: async () => body };
  };

  const client = new FeishuUserClient({ fetchFn: fakeFetch });
  const msgId = await client.sendText(
    { cookies: { session: "x" }, device_id: "dev1", region: "feishu" },
    "7000000000000000001",
    "```js\nhi()\n```",
    { quoteFooter: "🤖 AI Reply", markdown: true }
  );
  assert.equal(attempt, 2);
  assert.deepEqual(sentCmds, ["5", "5"]);
  assert.equal(msgId, "7000000000000008888");
});

test("UserChannelEngine observes context, deduplicates messages, runs emoji lifecycle, and replies/edits", async (t) => {
  const dir = makeTempDir(t);
  const cfg = normalizeConfig({
    enabled: true,
    ownerId: "owner_1",
    contextMessages: 3,
    quoteFooter: "🤖 AI Reply",
    editProgressText: "Working...",
    agents: {
      coder: { botId: "cli_a1b2c3d4e5f60001", badgeReaction: "HAMMER" },
    },
    rules: [
      { name: "r-send", agent: "coder", on: { command: "/coder" }, scope: "self", reply: "send" },
      { name: "r-edit", agent: "coder", on: { command: "/edit" }, scope: "self", reply: "edit" },
    ],
  });

  const events = [];
  const fakeClient = {
    async react(_creds, msgId, key) {
      events.push({ op: "react", msgId, key });
    },
    async unreact(_creds, msgId, key) {
      events.push({ op: "unreact", msgId, key });
    },
    async sendText(_creds, chatId, text, opts) {
      events.push({ op: "send", chatId, text, opts });
      return "sent_1";
    },
    async editText(_creds, msgId, text, opts) {
      events.push({ op: "edit", msgId, text, opts });
      return true;
    },
  };

  const promptsSeen = [];
  const engine = new UserChannelEngine({
    config: cfg,
    credentialsPath: join(dir, "creds.json"),
    ledger: new MessageLedger(join(dir, "ledger.json")),
    client: fakeClient,
    executor: async (_spec, prompt) => {
      promptsSeen.push(prompt);
      return "**Done**";
    },
  });
  engine._credentials = { user_id: "owner_1", cookies: { s: "1" }, device_id: "d1" };

  // Feed ambient context + send command in thread + duplicate delivery
  await engine.onMessages([
    { id: "m0", type: wire.MSG_TYPE_TEXT, sender: "alice", chat: "c1", text: "build failed on main" },
    { id: "m1", type: wire.MSG_TYPE_TEXT, sender: "owner_1", chat: "c1", root: "m0", text: "/coder why?" },
    { id: "m1", type: wire.MSG_TYPE_TEXT, sender: "owner_1", chat: "c1", root: "m0", text: "/coder why?" },
  ]);
  await engine.waitIdle();

  assert.equal(promptsSeen.length, 1);
  assert.match(promptsSeen[0], /build failed on main/);
  assert.match(promptsSeen[0], /why\?/);
  assert.deepEqual(
    events.map((e) => `${e.op}:${e.key || e.text}`),
    ["react:HAMMER", "react:OnIt", "send:**Done**", "unreact:OnIt", "react:DONE"]
  );
  // Preserves thread rootId/parentId
  const sendEvt = events.find((e) => e.op === "send");
  assert.equal(sendEvt.opts.rootId, "m0");
  assert.equal(sendEvt.opts.quoteFooter, "🤖 AI Reply");

  // Edit mode writes progress then edits in place with final answer
  events.length = 0;
  await engine.onMessages([
    { id: "m2", type: wire.MSG_TYPE_TEXT, sender: "owner_1", chat: "c1", text: "/edit draft reply" },
  ]);
  await engine.waitIdle();
  assert.deepEqual(
    events.map((e) => `${e.op}:${e.key || e.text}`),
    ["react:HAMMER", "react:OnIt", "edit:Working...", "edit:**Done**", "unreact:OnIt", "react:DONE"]
  );
});

test("peer and self P2P mentions send once to their chat without reply loops or ambient history", async (t) => {
  const dir = makeTempDir(t);
  const group = "7000000000000000002";
  const selfChat = "7000000000000000003";
  const reader = [];
  const sent = [];
  const engine = new UserChannelEngine({
    config: normalizeConfig({
      contextMessages: 8, ownerId: "legacy_alias",
      agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
      rules: [
        { name: "existing-group", agent: "coder", on: { mention: "me" }, scope: "any", chats: [group] },
        { name: "private-at", agent: "coder", on: { dm_mention: "me" } },
      ],
    }),
    credentialsPath: join(dir, "creds.json"),
    ledger: new MessageLedger(join(dir, "ledger.json")),
    client: {
      async sendText(creds, chat, text, options) { sent.push({ user: creds.user_id, chat, text, options }); },
      async react() {},
      async unreact() {},
    },
    executor: async (_agent, prompt) => {
      reader.push(prompt);
      return "收到";
    },
  });
  engine._credentials = { user_id: OWNER };
  const inside = pushEntry({ id: MSG, target: OWNER, text: "私聊问题" });
  await engine.onMessages(wire.decodePush(Buffer.concat([
    pushEntry({ id: `${MSG}1`, text: "不要带入模型的旁白" }),
    pushEntry({ id: `${MSG}2`, text: "@同事 手打不算", atMe: true }),
    pushEntry({ id: `${MSG}3`, chatType: 2, target: OWNER, atMe: true }),
    pushEntry({ id: `${MSG}5`, chatType: null, target: OWNER }),
    inside,
    inside,
  ])));
  await engine.waitIdle();
  assert.deepEqual(reader, ["@同事 私聊问题"]);
  assert.deepEqual(sent.map(({ user, chat, text }) => ({ user, chat, text })), [{ user: OWNER, chat: CHAT, text: "收到" }]);
  assert.equal(sent[0].options.quoteFooter, "🤖 AI Reply");

  const selfMention = pushEntry({ id: `${MSG}4`, chat: selfChat, sender: OWNER, target: OWNER, text: "自己的问题" });
  await engine.onMessages(wire.decodePush(Buffer.concat([
    pushEntry({ id: `${MSG}7`, chat: selfChat, sender: OWNER, text: "@同事 手打不算", atMe: true }),
    selfMention,
    selfMention,
  ])));
  await engine.waitIdle();
  assert.deepEqual(reader, ["@同事 私聊问题", "@同事 自己的问题"]);
  assert.deepEqual(sent[1], { ...sent[0], chat: selfChat });

  await engine.onMessages(wire.decodePush(Buffer.concat([
    pushEntry({
      id: `${MSG}8`, chat: selfChat, sender: OWNER, target: OWNER,
      text: `${sent[1].text}\n\n${sent[1].options.quoteFooter}`,
    }),
    pushEntry({ id: `${MSG}6`, chat: group, chatType: 2, atMe: true }),
  ])));
  await engine.waitIdle();
  assert.equal(sent[2].chat, group, "preexisting group allowlist rule remains functional");
  assert.equal(sent.length, 3, "the reply footer suppresses an echo even with a structured mention");
});

test("UserChannelEngine serializes concurrent matching messages within the same chat", async (t) => {
  const dir = makeTempDir(t);
  const cfg = normalizeConfig({
    enabled: true,
    ownerId: "owner_1",
    contextMessages: 0,
    agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
    rules: [{ name: "r1", agent: "coder", on: { command: "/coder" }, scope: "self", reply: "send" }],
  });

  const timeline = [];
  const noopClient = {
    async react() {},
    async unreact() {},
    async sendText(_creds, _chat, text) {
      timeline.push(`send:${text}`);
      return "s";
    },
    async editText() {
      return true;
    },
  };

  const engine = new UserChannelEngine({
    config: cfg,
    credentialsPath: join(dir, "creds.json"),
    ledger: new MessageLedger(join(dir, "ledger.json")),
    client: noopClient,
    executor: async (_spec, prompt) => {
      timeline.push(`start:${prompt}`);
      await new Promise((r) => setTimeout(r, prompt === "first" ? 30 : 5));
      timeline.push(`end:${prompt}`);
      return `reply-${prompt}`;
    },
  });
  engine._credentials = { user_id: "owner_1", cookies: { s: "1" }, device_id: "d1" };

  await engine.onMessages([
    { id: "seq1", type: wire.MSG_TYPE_TEXT, sender: "owner_1", chat: "same-chat", text: "/coder first" },
    { id: "seq2", type: wire.MSG_TYPE_TEXT, sender: "owner_1", chat: "same-chat", text: "/coder second" },
  ]);
  await engine.waitIdle();

  assert.deepEqual(timeline, [
    "start:first",
    "end:first",
    "send:reply-first",
    "start:second",
    "end:second",
    "send:reply-second",
  ]);
});
