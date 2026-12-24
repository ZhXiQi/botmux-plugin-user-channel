import test from "node:test";
import assert from "node:assert/strict";
import { FeishuUserClient } from "../src/core/client.js";
import { ObservedGroupNames } from "../src/core/observed-chats.js";
import * as wire from "../src/core/wire.js";

const GROUP = "7000000000000000001";
const TOPIC = "7000000000000000002";
const PEER = "7000000000000000003";

function chatEntity(id, type, name) {
  return Buffer.concat([wire.stringField(1, id), wire.varintField(2, type), wire.stringField(4, name)]);
}

function chatEntry(id, entity) {
  return wire.bytesField(1, Buffer.concat([wire.stringField(1, id), wire.bytesField(2, entity)]));
}

test("group names decode from both gateway response shapes and require an exact group ID", () => {
  const chat = chatEntity(GROUP, 2, "  示例群\n（值班） ");
  assert.equal(wire.decodeGroupName(wire.bytesField(1, chat), GROUP), "示例群 （值班）");
  const topic = chatEntity(TOPIC, 3, "话题群");
  const map = Buffer.concat([chatEntry(TOPIC, topic), chatEntry(GROUP, chat), wire.stringField(4, "ignored")]);
  assert.equal(wire.decodeGroupName(map, GROUP), "示例群 （值班）");
  assert.equal(wire.decodeGroupName(map, TOPIC), "话题群");
  assert.equal(wire.decodeGroupName(map, PEER), "");
  assert.equal(wire.decodeGroupName(chatEntry(GROUP, topic), GROUP), "");
  assert.equal(wire.decodeGroupName(chatEntry(TOPIC, chat), GROUP), "");
  assert.equal(wire.decodeGroupName(wire.bytesField(1, chatEntity(GROUP, 1, "私聊名称")), GROUP), "");
  assert.equal(wire.decodeGroupName(wire.bytesField(1, chatEntity(GROUP, 2, "  ")), GROUP), "");
  assert.equal(wire.decodeGroupName(Buffer.from([0xff]), GROUP), "");
});

test("user client looks up only numeric group IDs with a read-only metadata command", async () => {
  let calls = 0;
  let status = 0;
  const client = new FeishuUserClient({
    fetchFn: async (_url, init) => {
      calls += 1;
      const packet = wire.decodePacket(init.body);
      assert.equal(init.redirect, "error");
      assert.equal(init.headers["x-command-version"], "2.7.0");
      assert.equal(init.headers["x-command"], "64");
      assert.equal(packet.cmd, wire.CMD_GET_GROUP_INFO);
      assert.deepEqual(wire.decodeFields(packet.payload), [[1, Buffer.from(GROUP)]]);
      const result = Buffer.concat([
        wire.varintField(3, wire.CMD_GET_GROUP_INFO),
        wire.varintField(4, status),
        wire.bytesField(5, chatEntry(GROUP, chatEntity(GROUP, 2, "示例群"))),
      ]);
      return { ok: true, arrayBuffer: async () => result };
    },
  });
  const creds = { cookies: { session: "fixture" }, device_id: "fixture" };
  for (const invalid of ["", "oc_fixture", `${GROUP}/other`, Number(GROUP)]) {
    assert.equal(await client.getGroupName(creds, invalid), "");
  }
  assert.equal(calls, 0);
  assert.equal(await client.getGroupName(creds, GROUP), "示例群");
  status = 99;
  await assert.rejects(client.getGroupName(creds, GROUP), { message: "group_info_rejected", gatewayStatus: 99 });
  assert.equal(calls, 2);
});

test("observed group labels are non-blocking, cached, and limited to displayed group chats", async () => {
  let now = 10_000;
  const cache = new ObservedGroupNames({ nowFn: () => now });
  const session = {};
  const chats = [
    { chatId: GROUP, chatType: "group", messageCount: 2 },
    { chatId: PEER, chatType: "p2p" },
    { chatId: TOPIC, chatType: "topic_group" },
    { chatId: "7000000000000000004", chatType: "unknown" },
    { chatId: "oc_bad", chatType: "group" },
    ...Array.from({ length: 9 }, (_, i) => ({ chatId: `70000000000000000${10 + i}`, chatType: "group" })),
  ];
  const calls = [];
  const lookup = async (id) => {
    calls.push(id);
    return id === TOPIC ? "" : "示例群";
  };
  assert.deepEqual(cache.annotate(chats, null, lookup), chats);
  assert.deepEqual(cache.annotate(chats, session), chats, "cache-only reads do not start a lookup");
  assert.deepEqual(cache.annotate(chats, session, lookup), chats, "initial list does not wait for the network");
  cache.annotate(chats, session, lookup);
  await cache._inFlight;
  assert.deepEqual(calls, [GROUP, TOPIC, ...chats.slice(5, 12).map((c) => c.chatId)]);
  assert.deepEqual(cache.annotate(chats, session)[0], { ...chats[0], chatName: "示例群" });
  assert.equal(Object.hasOwn(chats[0], "chatName"), false, "do not mutate persisted observation records");
  assert.equal(cache.annotate(chats, session)[2].chatName, undefined);

  now += 20_000;
  const count = calls.length;
  cache.annotate(chats, session, lookup);
  assert.equal(calls.length, count, "polling does not re-fetch fresh or missing names");
  now += 5 * 60_000;
  cache.annotate(chats, session, lookup);
  await cache._inFlight;
  assert.deepEqual(calls.slice(count), [TOPIC], "allow missing names to retry after a cooldown");

  now += 60 * 60_000;
  assert.equal(cache.annotate(chats, session)[0].chatName, undefined, "successful names expire");
  assert.equal(cache.annotate(chats, {}, lookup)[0].chatName, undefined, "a different account session cannot reuse names");
  await cache._inFlight;
});

test("group lookup backs off on rate limits and drops results from a stopped session", async () => {
  let now = 100;
  const cache = new ObservedGroupNames({ nowFn: () => now });
  const session = {};
  const chats = [{ chatId: GROUP, chatType: "group" }, { chatId: TOPIC, chatType: "topic_group" }];
  let requestCount = 0;
  cache.annotate(chats, session, async () => {
    requestCount += 1;
    throw Object.assign(new Error("fixture rate limit"), { httpStatus: 429 });
  });
  await cache._inFlight;
  assert.equal(requestCount, 1, "do not continue a batch after a rate limit");

  let finish;
  const lookup = () => {
    requestCount += 1;
    return new Promise((resolve) => { finish = resolve; });
  };
  now += 30_000;
  cache.annotate(chats, session, lookup);
  assert.equal(requestCount, 1);
  now += 31_000;
  cache.annotate(chats, session, lookup);
  assert.equal(requestCount, 2);
  cache.clear();
  const pending = cache._inFlight;
  finish("Do not reuse");
  await pending;
  assert.deepEqual(cache.annotate(chats, session), chats);
  assert.equal(requestCount, 2, "stopping prevents the rest of the batch");
});
