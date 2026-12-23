import test from "node:test";
import assert from "node:assert/strict";
import * as wire from "../src/core/wire.js";
import { OWNER, CHAT, MSG, pushEntry } from "./fixtures/push.mjs";

test("putMessagePayload and editMessagePayload encode valid protobuf packets with Markdown RichText", () => {
  const md = [
    "# Summary",
    "Hello **bold** and *italic* and `code` and [Botmux](https://github.com/deepcoldy/botmux)",
    "- item 1",
    "  - nested",
    "> quote line",
    "```js",
    "console.log(1);",
    "```",
    "---",
  ].join("\n");

  const putPkt = wire.putMessagePayload(md, "7000000000000000001", "cid1", "req1", {
    quoteFooter: "🤖 AI Reply",
    markdown: true,
    rootId: "7000000000000000099",
    parentId: "7000000000000000099",
  });
  const decoded = wire.decodePacket(putPkt);
  assert.equal(decoded.cmd, wire.CMD_PUT_MESSAGE);
  const reqFields = wire.decodeFields(decoded.payload);
  assert.equal(wire.getField(reqFields, 3).toString("utf8"), "7000000000000000001");
  assert.equal(wire.getField(reqFields, 4).toString("utf8"), "7000000000000000099");
  assert.equal(wire.getField(reqFields, 5).toString("utf8"), "7000000000000000099");

  const contentFields = wire.decodeFields(wire.getField(reqFields, 2));
  const richFields = wire.decodeFields(wire.getField(contentFields, 14));
  const innerText = wire.getField(richFields, 2).toString("utf8");
  assert.match(innerText, /Summary/);
  assert.match(innerText, /Botmux/);
  assert.match(innerText, /🤖 AI Reply/);
  // Anchor ID registered in RichText.anchorIds (field 7)
  assert.equal(wire.getAllFields(richFields, 7).length, 1);

  // inlineOnly fallback avoids TAG_CODE_BLOCK/TAG_QUOTE/TAG_HR
  const editPkt = wire.editMessagePayload("7000000000000000123", md, "cid2", "req2", {
    quoteFooter: "🤖 AI Reply",
    markdown: true,
    inlineOnly: true,
  });
  const decEdit = wire.decodePacket(editPkt);
  assert.equal(decEdit.cmd, wire.CMD_EDIT_MESSAGE);
  const editFields = wire.decodeFields(decEdit.payload);
  assert.equal(wire.getField(editFields, 1), 7000000000000000123n);
});

test("decodeFrame and decodePush extract message metadata, rich text elements, mentions, and atMe", () => {
  // Build a synthetic PushMessages payload containing a RichText message with an @ mention
  const textElem = Buffer.concat([
    wire.varintField(1, wire.TAG_TEXT),
    wire.bytesField(3, wire.stringField(1, "/coder check logs")),
  ]);
  const dictEntry = Buffer.concat([wire.stringField(1, "e1"), wire.bytesField(2, textElem)]);
  const richText = Buffer.concat([
    wire.stringField(1, "e1"),
    wire.bytesField(3, wire.bytesField(1, dictEntry)),
    wire.stringField(6, "7000000000000000777"),
  ]);
  const content = wire.bytesField(3, richText);
  const messageBuf = Buffer.concat([
    wire.stringField(1, "7000000000000000501"),
    wire.varintField(2, wire.MSG_TYPE_TEXT),
    wire.stringField(3, "7000000000000000888"),
    wire.varintField(4, 1796000000000n),
    wire.bytesField(5, content),
    wire.stringField(8, "7000000000000000500"),
    wire.stringField(10, "7000000000000000001"),
    wire.varintField(13, 42n),
  ]);
  const mapEntry = Buffer.concat([
    wire.stringField(1, "7000000000000000501"),
    wire.bytesField(2, messageBuf),
  ]);
  const atMeEntry = Buffer.concat([
    wire.stringField(1, "7000000000000000501"),
    wire.varintField(2, 1),
  ]);
  const pushPayload = Buffer.concat([wire.bytesField(1, mapEntry), wire.bytesField(9, atMeEntry)]);
  const packet = Buffer.concat([
    wire.stringField(1, "sid-99"),
    wire.varintField(2, 1),
    wire.varintField(3, wire.CMD_PUSH_MESSAGES),
    wire.bytesField(5, pushPayload),
  ]);
  const frame = Buffer.concat([
    wire.varintField(3, 1),
    wire.varintField(4, 1),
    wire.stringField(7, "pb"),
    wire.bytesField(8, packet),
  ]);

  const dec = wire.decodeFrame(frame);
  assert.equal(dec.sid, "sid-99");
  assert.equal(dec.cmd, wire.CMD_PUSH_MESSAGES);
  const msgs = wire.decodePush(dec.payload);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].id, "7000000000000000501");
  assert.equal(msgs[0].sender, "7000000000000000888");
  assert.equal(msgs[0].chat, "7000000000000000001");
  assert.equal(msgs[0].root, "7000000000000000500");
  assert.equal(msgs[0].text, "/coder check logs");
  assert.deepEqual(msgs[0].mentions, []);
  assert.deepEqual(msgs[0].legacyMentionIds, ["7000000000000000777"]);
  assert.equal(msgs[0].atMe, true);
  assert.equal(msgs[0].chatType, "unknown");
  assert.equal(msgs[0].senderType, "unknown");
});

test("decodePush identifies P2P groups and human senders without assuming missing enum fields", () => {
  const inputs = [
    { target: OWNER }, { chatType: 2, senderType: 2 }, { chatType: 3, senderType: null },
    { chatType: null, senderType: 99 }, { chatType: 9, status: 2 },
  ];
  const msgs = wire.decodePush(Buffer.concat(inputs.map((input, i) => pushEntry({
    id: `${MSG}${i}`,
    ...input,
  }))));
  assert.deepEqual(msgs.map((m) => m.chatType), ["p2p", "group", "topic_group", "unknown", "unknown"]);
  assert.deepEqual(msgs.map((m) => m.senderType), ["user", "bot", "unknown", "unknown", "user"]);
  assert.deepEqual(msgs.map((m) => m.deleted), [false, false, false, false, true]);
  assert.equal(msgs[0].chat, CHAT);
  assert.deepEqual(msgs[0].mentions, [{ id: OWNER }]);
  assert.equal(msgs[0].atMe, false);
});

test("decodePush resolves both rich mention indexes to targets, including POST with a title", () => {
  const messages = wire.decodePush(Buffer.concat([
    pushEntry({ target: OWNER, atMe: true, type: wire.MSG_TYPE_POST, refField: 12 }),
    pushEntry({ id: `${MSG}1`, text: "@同事 普通文本", atMe: true }),
    pushEntry({ id: `${MSG}2`, target: OWNER, indexMention: false }),
  ]));
  assert.equal(messages[0].text, "@同事 请帮我看一下");
  assert.deepEqual(messages[0].mentions, [{ id: OWNER }]);
  assert.deepEqual(messages[1].mentions, []);
  assert.equal(messages[1].atMe, true);
  assert.deepEqual(messages[2].mentions, []);
});

test("packetErrorHint and decodeMessageId decode gateway responses safely", () => {
  const errPayload = Buffer.concat([wire.varintField(1, 20010), wire.stringField(2, "bad rich text")]);
  const errPkt = Buffer.concat([
    wire.varintField(2, 1),
    wire.varintField(3, wire.CMD_PUT_MESSAGE),
    wire.varintField(4, 500),
    wire.bytesField(5, errPayload),
  ]);
  const hint = wire.packetErrorHint(errPkt);
  assert.match(hint, /status=500/);
  assert.match(hint, /code=20010/);
  assert.match(hint, /msg=bad rich text/);

  const okResp = Buffer.concat([
    wire.varintField(2, 1),
    wire.varintField(3, wire.CMD_PUT_MESSAGE),
    wire.varintField(4, 0),
    wire.bytesField(5, wire.bytesField(1, wire.stringField(1, "7000000000000009999"))),
  ]);
  assert.equal(wire.decodeMessageId(okResp), "7000000000000009999");

  // Heartbeat & Ack frames decode cleanly
  assert.equal(wire.decodeFrame(wire.heartbeatPacket()).cmd, wire.CMD_HEARTBEAT);
  const ack = wire.decodeFrame(wire.ackPacket("sid-42"));
  assert.equal(ack.cmd, wire.CMD_ACK);
  assert.equal(ack.sid, "sid-42");
});
