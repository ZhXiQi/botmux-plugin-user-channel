import * as wire from "../../src/core/wire.js";

export const OWNER = "7000000000000000777";
export const PEER = "7000000000000000888";
export const CHAT = "7000000000000000001";
export const MSG = "7000000000000000501";

// A synthetic MessageEntity / PushMessagesRequest; no live IDs or credentials.
export function pushEntry({
  id = MSG,
  chat = CHAT,
  sender = PEER,
  type = wire.MSG_TYPE_TEXT,
  chatType = 1,
  senderType = 1,
  status = 1,
  atMe = false,
  target,
  mentionText = "@同事 ",
  text = "请帮我看一下",
  refField = 6,
  indexMention = true,
} = {}) {
  const textNode = Buffer.concat([
    wire.varintField(1, wire.TAG_TEXT), wire.bytesField(3, wire.stringField(1, text)),
  ]);
  const dict = (key, node) =>
    wire.bytesField(1, Buffer.concat([wire.stringField(1, key), wire.bytesField(2, node)]));
  const atNode = target && Buffer.concat([
    wire.varintField(1, wire.TAG_AT),
    wire.bytesField(3, Buffer.concat([wire.stringField(1, target), wire.stringField(2, mentionText)])),
  ]);
  const dictionary = Buffer.concat([...(atNode ? [dict("at-1", atNode)] : []), dict("txt-1", textNode)]);
  const rich = Buffer.concat([
    ...(atNode ? [wire.stringField(1, "at-1")] : []),
    wire.stringField(1, "txt-1"),
    wire.bytesField(3, dictionary),
    ...(atNode && indexMention ? [wire.stringField(refField, "at-1")] : []),
  ]);
  const content = type === wire.MSG_TYPE_POST
    ? Buffer.concat([wire.stringField(3, "标题"), wire.bytesField(14, rich)])
    : wire.bytesField(3, rich);
  const entity = Buffer.concat([
    wire.stringField(1, id),
    wire.varintField(2, type),
    wire.stringField(3, sender),
    wire.bytesField(5, content),
    wire.varintField(6, status),
    ...(senderType === null ? [] : [wire.varintField(7, senderType)]),
    wire.stringField(10, chat),
    ...(chatType === null ? [] : [wire.varintField(46, chatType)]),
  ]);
  return Buffer.concat([
    wire.bytesField(1, Buffer.concat([wire.stringField(1, id), wire.bytesField(2, entity)])),
    ...(atMe ? [wire.bytesField(9, Buffer.concat([wire.stringField(1, id), wire.varintField(2, 1)]))] : []),
  ]);
}
