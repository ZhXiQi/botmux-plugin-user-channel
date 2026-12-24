import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const failures = [];
  const output = await runHeadlessAgent(
    { botId: "cli_a1b2c3d4e5f60001", timeoutSeconds: 60 },
    "check",
    {
      pollIntervalMs: 10,
      onFailure: (code) => failures.push(code),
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
  assert.deepEqual(failures, ["agent_turn_not_found"]);
});

test("runHeadlessAgent reports distinct startup and wait failures without passing CLI output", async () => {
  for (const [start, code] of [
    [{ status: 1, stderr: "raw CLI details" }, "agent_start_failed"],
    [{ status: 0, timedOut: true }, "agent_start_timeout"],
    [{ status: 0, stdout: "invalid CLI result" }, "agent_accept_invalid"],
    [{ status: 0, stdout: '{"ok":true,"created":{"headlessId":"h"},"trigger":{"triggerId":"t"}}' }, "agent_timeout"],
  ]) {
    const failures = [];
    const output = await runHeadlessAgent(
      { botId: "cli_a1b2c3d4e5f60001", timeoutSeconds: 30 },
      "fixture",
      {
        pollIntervalMs: 30_000,
        onFailure: (reason) => failures.push(reason),
        runner: async (_bin, argv) => argv[1] === "run" ? start : { status: 0, stdout: '{"state":"running"}' },
      }
    );
    assert.equal(output, "");
    assert.deepEqual(failures, [code]);
  }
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
    { id: "m1", type: wire.MSG_TYPE_TEXT, sender: "owner_1", chat: "c1", chatType: "topic_group", root: "m0", text: "/coder why?" },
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
  const firstActivity = engine.listRecentActivity();
  assert.equal(firstActivity.length, 1, "ignores ambient context and duplicate delivery");
  const { id, matchedAt, finishedAt, ...record } = firstActivity[0];
  assert.ok(id && matchedAt > 0 && finishedAt >= matchedAt);
  assert.deepEqual(record, {
    rule: "r-send", agent: "coder", status: "replied", mode: "send",
    chatId: "c1", chatType: "topic_group", rootId: "m0", messageId: "m1", messagePreview: "/coder why?",
    replyMessageId: "sent_1", replyPreview: "**Done**",
  });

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
  const [edit, sent] = engine.listRecentActivity();
  assert.equal(sent.id, id);
  assert.equal(edit.mode, "edit");
  assert.equal(edit.rule, "r-edit");
  assert.equal(edit.replyMessageId, "m2");
  assert.equal(edit.replyPreview, "**Done**", "progress text is not the final reply");
});

test("activity distinguishes Agent failures from send and edit failures without exposing raw errors", async (t) => {
  const dir = makeTempDir(t);
  const logs = [];
  const session = "fixture-session-secret";
  const rawError = `raw response detail ${session}`;
  const httpFail = new FeishuUserClient({ fetchFn: async () => ({ ok: false, status: 400 }) });
  const rejected = Buffer.concat([
    wire.varintField(4, 987),
    wire.bytesField(5, wire.stringField(2, rawError)),
  ]);
  const gatewayFail = new FeishuUserClient({
    fetchFn: async () => ({ ok: true, arrayBuffer: async () => rejected }),
  });
  const engine = new UserChannelEngine({
    config: normalizeConfig({
      ownerId: "self",
      contextMessages: 0,
      quoteFooter: "",
      rules: [
        { name: "send", agent: "coder", on: { command: "/send" } },
        { name: "edit", agent: "coder", on: { command: "/edit" }, reply: "edit" },
      ],
    }),
    logFn: (event, fields) => logs.push({ event, ...fields }),
    ledger: new MessageLedger(join(dir, "ledger.json")),
    client: {
      async react() {},
      async unreact() {},
      async sendText(...args) {
        return args[1] === "bad-group" ? httpFail.sendText(...args) : "placeholder-id";
      },
      async editText(...args) { return gatewayFail.editText(...args); },
    },
    executor: async (_spec, prompt, { onFailure }) => {
      if (prompt === "timeout") {
        onFailure("agent_timeout");
        return "";
      }
      if (prompt === "throws") throw new Error(rawError);
      return "attempted reply body";
    },
  });
  engine._credentials = { user_id: "self", cookies: { session }, device_id: "fixture-device" };
  const message = (id, text, chat) => ({ id, type: "TEXT", sender: "self", chatType: "group", chat, text });
  await engine.onMessages([
    message("m1", `/send ${session}`, "bad-group"),
    message("7000000000000000502", "/edit try", "good-group"),
    message("m3", "/send timeout", "good-group"),
    message("m4", "/send throws", "good-group"),
  ]);
  await engine.waitIdle();
  const activity = engine.listRecentActivity();
  assert.deepEqual(activity.map((r) => r.error), [
    { stage: "agent", code: "agent_exception" },
    { stage: "agent", code: "agent_timeout" },
    { stage: "edit", code: "gateway_rejected", status: 987 },
    { stage: "send", code: "gateway_http", status: 400 },
  ]);
  assert.ok(activity.every((r) => r.status === "failed"));
  assert.equal(activity[1].replyPreview, "(No response from agent)");
  assert.equal(activity[1].replyMessageId, "placeholder-id");
  assert.equal(activity[2].replyPreview, undefined);
  assert.equal(activity[3].replyPreview, undefined);
  assert.equal(activity[3].messagePreview, "/send [已隐藏]");
  assert.deepEqual(engine.stats, { messagesObserved: 4, matched: 4, replied: 0, failed: 4 });
  assert.doesNotMatch(JSON.stringify({ activity, logs, error: engine.lastError }), /raw response detail|fixture-session-secret|attempted reply body/);
  assert.doesNotMatch(readFileSync(join(dir, "ledger.json"), "utf8"), /timeout|attempted reply body|fixture-session-secret/);
});

test("activity retains at most 50 recent entries and bounds both previews", async () => {
  const long = "超".repeat(1_400);
  const engine = new UserChannelEngine({
    config: normalizeConfig({
      ownerId: "self",
      contextMessages: 0,
      rules: [{ name: "cmd", agent: "coder", on: { command: "/coder" } }],
    }),
    ledger: { async claim() { return true; } },
    client: { async react() {}, async unreact() {}, async sendText() { return "reply"; } },
    executor: async () => long,
  });
  await engine.onMessages(Array.from({ length: 51 }, (_, i) => ({
    id: `m${i}`, type: "TEXT", text: `/coder ${long}`, sender: "self", chat: "c1",
  })));
  await engine.waitIdle();
  const activity = engine.listRecentActivity();
  assert.equal(engine.stats.replied, 51);
  assert.equal(activity.length, 50);
  assert.equal(activity[0].messageId, "m50");
  assert.equal(activity.at(-1).messageId, "m1");
  for (const key of ["messagePreview", "replyPreview"]) {
    assert.equal(activity[0][key].length, 1_000);
    assert.ok(activity[0][key].endsWith("…"));
  }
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

test("only the opted-in login owner can skip the keyword in a decoded push, without adding chat history", async (t) => {
  const dir = makeTempDir(t);
  const prompts = [];
  const replies = [];
  const ownerAlias = "7000000000000000999";
  const engine = new UserChannelEngine({
    config: normalizeConfig({
      contextMessages: 8,
      ownerId: ownerAlias,
      agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
      rules: [{
        name: "follow-up", agent: "coder", scope: "any", on: { mention_keyword: "待跟进" },
        ownerSkipsKeyword: true, chats: [CHAT],
      }],
    }),
    credentialsPath: join(dir, "creds.json"),
    ledger: new MessageLedger(join(dir, "ledger.json")),
    client: {
      async react() {},
      async unreact() {},
      async sendText(_creds, chat, text) { replies.push({ chat, text }); },
    },
    executor: async (_agent, prompt) => { prompts.push(prompt); return "收到"; },
  });
  engine._credentials = { user_id: OWNER };
  const topicEntry = (id, fields) => pushEntry({ id: `${MSG}${id}`, chatType: 3, ...fields });
  await engine.onMessages(wire.decodePush(Buffer.concat([
    topicEntry(1, { text: "@同事 待跟进", atMe: true }),
    topicEntry(2, { target: OWNER, mentionText: "@待跟进 ", text: "没有关键词" }),
    topicEntry(3, { target: ownerAlias, text: "待跟进", atMe: true }),
    topicEntry(4, { sender: OWNER, target: OWNER, text: "不在白名单", chat: "7000000000000000002" }),
    topicEntry(5, { sender: ownerAlias, target: OWNER, text: "别名账号不豁免" }),
    topicEntry(6, { sender: OWNER, text: "@同事 手打不算", atMe: true }),
  ])));
  await engine.waitIdle();
  assert.deepEqual(prompts, []);
  assert.deepEqual(replies, []);

  const accepted = topicEntry(7, { type: wire.MSG_TYPE_POST, target: OWNER, text: "请把工单标为待跟进" });
  const selfMention = topicEntry(8, { sender: OWNER, target: OWNER, text: "本人请确认" });
  await engine.onMessages(wire.decodePush(Buffer.concat([accepted, accepted, selfMention, selfMention])));
  await engine.waitIdle();
  assert.deepEqual(prompts, ["@同事 请把工单标为待跟进", "@同事 本人请确认"], "do not include the earlier messages");
  assert.deepEqual(replies, [{ chat: CHAT, text: "收到" }, { chat: CHAT, text: "收到" }]);
});

test("a DM keyword gates replies on the same decoded P2P message, not on earlier messages or @ labels", async (t) => {
  const dir = makeTempDir(t);
  const prompts = [];
  const replies = [];
  const engine = new UserChannelEngine({
    config: normalizeConfig({
      contextMessages: 8,
      agents: { coder: { botId: "cli_a1b2c3d4e5f60001" } },
      rules: [{ name: "private", agent: "coder", on: { dm_mention: "me" }, dmKeyword: " 待跟进 " }],
    }),
    credentialsPath: join(dir, "creds.json"),
    ledger: new MessageLedger(join(dir, "ledger.json")),
    client: {
      async react() {},
      async unreact() {},
      async sendText(_creds, chat, text) { replies.push({ chat, text }); },
    },
    executor: async (_agent, prompt) => { prompts.push(prompt); return "收到"; },
  });
  engine._credentials = { user_id: OWNER };
  const entry = (id, fields) => pushEntry({ id: `${MSG}${id}`, ...fields });
  const deliver = async (...entries) => {
    await engine.onMessages(wire.decodePush(Buffer.concat(entries)));
    await engine.waitIdle();
  };
  await deliver(
    entry(1, { text: "待跟进" }),
    entry(2, { target: OWNER, mentionText: "@待跟进 ", text: "请看一下" }),
    entry(3, { text: "@同事 待跟进", atMe: true }),
    entry(4, { target: OWNER, text: "待跟进", chatType: 2 }),
    entry(5, { target: OWNER, text: "待跟进", chatType: 3 }),
  );
  assert.deepEqual(prompts, []);
  assert.deepEqual(replies, []);

  const hit = entry(6, { target: OWNER, text: "待跟进：请确认" });
  const selfChat = "7000000000000000002";
  await deliver(hit, hit, entry(7, {
    sender: OWNER, chat: selfChat, type: wire.MSG_TYPE_POST, target: OWNER, text: "这条待跟进",
  }));
  assert.deepEqual(prompts, ["@同事 待跟进：请确认", "@同事 这条待跟进"]);
  assert.deepEqual(replies, [{ chat: CHAT, text: "收到" }, { chat: selfChat, text: "收到" }]);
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
  let releaseFirst;
  const firstPending = new Promise((resolve) => { releaseFirst = resolve; });
  t.after(releaseFirst);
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
      if (prompt === "first") await firstPending;
      timeline.push(`end:${prompt}`);
      return `reply-${prompt}`;
    },
  });
  engine._credentials = { user_id: "owner_1", cookies: { s: "1" }, device_id: "d1" };

  await engine.onMessages([
    { id: "seq1", type: wire.MSG_TYPE_TEXT, sender: "owner_1", chat: "same-chat", text: "/coder first" },
    { id: "seq2", type: wire.MSG_TYPE_TEXT, sender: "owner_1", chat: "same-chat", text: "/coder second" },
  ]);
  const pending = engine.listRecentActivity();
  assert.deepEqual(pending.map((row) => [row.messageId, row.status]), [["seq2", "queued"], ["seq1", "running"]]);
  releaseFirst();
  await engine.waitIdle();
  assert.deepEqual(engine.listRecentActivity().map((row) => [row.id, row.status]), pending.map((row) => [row.id, "replied"]));

  assert.deepEqual(timeline, [
    "start:first",
    "end:first",
    "send:reply-first",
    "start:second",
    "end:second",
    "send:reply-second",
  ]);
});
