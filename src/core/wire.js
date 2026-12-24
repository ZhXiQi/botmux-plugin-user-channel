/**
 * Zero-dependency protobuf wire protocol and Markdown-to-RichText encoder/decoder
 * for Feishu / Lark WebSocket push frames and `/im/gateway/` HTTP RPC packets.
 *
 * Covers the exact message subset required by User Channel:
 * - Frame:       { seqid=1, logid=2, service=3, method=4, headers=5, payloadType=7, payload=8 }
 * - Packet:      { sid=1, payloadType=2, cmd=3, status=4, payload=5, cid=6 }
 * - PushMessages (cmd 6): messages map (field 1), atMe map (field 9)
 * - PutMessage   (cmd 5): send text/RichText (optional rootId/parentId for thread replies)
 * - GetGroupInfo (cmd 64): read group metadata by numeric chat ID
 * - EditMessage  (cmd 900010): edit own message in place
 * - Reaction     (cmd 25 / 26): add / remove emoji reaction
 * - Heartbeat    (cmd 4) & Ack (cmd 1)
 */

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_BYTES = 2;
export const WIRE_FIXED32 = 5;

export const TAG_TEXT = 1;
export const TAG_P = 3;
export const TAG_AT = 5;
export const TAG_A = 6;
export const TAG_B = 7;
export const TAG_I = 8;
export const TAG_QUOTE = 29;
export const TAG_CODE = 30;
export const TAG_CODE_BLOCK = 31;
export const TAG_HR = 32;

export const MSG_TYPE_POST = 2;
export const MSG_TYPE_TEXT = 4;

// MessageEntity fields 7 (FromType) and 46 (ChatType), cross-checked against
// lark-bridge 0.6.0 and feishu-user-plugin 1.4.1. Never infer P2P from chat IDs.
const CHAT_TYPES = { 1: "p2p", 2: "group", 3: "topic_group" };
const SENDER_TYPES = { 1: "user", 2: "bot" };

export const CMD_ACK = 1;
export const CMD_HEARTBEAT = 4;
export const CMD_PUT_MESSAGE = 5;
export const CMD_PUSH_MESSAGES = 6;
export const CMD_REACTION_PUT = 25;
export const CMD_REACTION_DELETE = 26;
export const CMD_GET_GROUP_INFO = 64;
export const CMD_EDIT_MESSAGE = 900010;

// ---------- Encoding ----------

function encodeVarint(value) {
  let n = typeof value === "bigint" ? value : BigInt(Math.trunc(Number(value)));
  if (n < 0n) {
    n = BigInt.asUintN(64, n);
  }
  const out = [];
  while (n > 0x7fn) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

function encodeKey(field, wire) {
  return encodeVarint((BigInt(field) << 3n) | BigInt(wire));
}

export function varintField(field, value) {
  return Buffer.concat([encodeKey(field, WIRE_VARINT), encodeVarint(value)]);
}

export function stringField(field, value) {
  const body = Buffer.from(String(value), "utf8");
  return Buffer.concat([encodeKey(field, WIRE_BYTES), encodeVarint(body.length), body]);
}

export function bytesField(field, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return Buffer.concat([encodeKey(field, WIRE_BYTES), encodeVarint(buf.length), buf]);
}

function dictEntry(elemId, elemBytes) {
  return Buffer.concat([stringField(1, elemId), bytesField(2, elemBytes)]);
}

const BOLD_STYLE = [["fontWeight", "bold"]];
const ITALIC_STYLE = [["fontStyle", "italic"]];
const BOLD_ITALIC_STYLE = [
  ["fontWeight", "bold"],
  ["fontStyle", "italic"],
];
const STRIKE_STYLE = [["textDecoration", "lineThrough"]];
const INLINE_CODE_STYLE = [
  ["backgroundColor", "#eff0f1"],
  ["color", "#1f2329"],
];

function styleFields(style) {
  if (!style || !style.length) return Buffer.alloc(0);
  const chunks = [];
  for (const [k, v] of style) {
    chunks.push(bytesField(2, Buffer.concat([stringField(1, k), stringField(2, v)])));
  }
  return Buffer.concat(chunks);
}

function textElement(text, style = null) {
  const prop = stringField(1, text);
  return Buffer.concat([varintField(1, TAG_TEXT), styleFields(style), bytesField(3, prop)]);
}

function containerElement(tag, childIds) {
  const parts = [varintField(1, tag), bytesField(3, Buffer.alloc(0))];
  for (const childId of childIds) {
    parts.push(stringField(4, childId));
  }
  return Buffer.concat(parts);
}

function anchorElement(label, href) {
  const prop = Buffer.concat([stringField(1, href), stringField(2, label), stringField(3, label)]);
  return Buffer.concat([varintField(1, TAG_A), bytesField(3, prop)]);
}

const CODE_LANG = {
  js: 0,
  javascript: 0,
  ts: 0,
  typescript: 0,
  bash: 2,
  sh: 20,
  shell: 20,
  zsh: 20,
  json: 9,
  java: 10,
  md: 12,
  markdown: 12,
  py: 17,
  python: 17,
  sql: 19,
  go: 21,
  golang: 21,
};

function codeBlockElement(language, content) {
  const langKey = String(language || "").trim().toLowerCase();
  const langCode = Object.prototype.hasOwnProperty.call(CODE_LANG, langKey) ? CODE_LANG[langKey] : null;
  const prop =
    langCode !== null
      ? Buffer.concat([varintField(1, langCode), stringField(2, content)])
      : stringField(2, content);
  return Buffer.concat([varintField(1, TAG_CODE_BLOCK), bytesField(3, prop)]);
}

function hrElement() {
  return Buffer.concat([varintField(1, TAG_HR), bytesField(3, Buffer.alloc(0))]);
}

const INLINE_RE =
  /`([^`\n]+)`|\*\*\*([^*\n]+?)\*\*\*|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|~~([^~\n]+?)~~|\[([^\]\n]+)\]\((https?:\/\/[^\s)\n]+)\)|\*([^*\s][^*\n]*?[^*\s]|[^*\s])\*/g;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const FENCE_RE = /^\s*```([A-Za-z0-9_+-]*)\s*$/;

export function markdownToRichText(cid, text, { quoteFooter = "", inlineOnly = false } = {}) {
  const entries = [];
  const rootIds = [];
  const anchorIds = [];
  const plainLines = [];
  let seq = 0;

  function alloc(elemBytes) {
    seq += 1;
    const eid = `${cid}_${seq}`;
    entries.push(bytesField(1, dictEntry(eid, elemBytes)));
    return eid;
  }

  function inlineIds(segment) {
    const ids = [];
    const plain = [];
    let pos = 0;
    INLINE_RE.lastIndex = 0;
    let m;
    while ((m = INLINE_RE.exec(segment)) !== null) {
      if (m.index > pos) {
        const chunk = segment.slice(pos, m.index);
        ids.push(alloc(textElement(chunk)));
        plain.push(chunk);
      }
      const [, codeTxt, boldItalic, bold1, bold2, strikeTxt, linkLabel, linkHref, italicTxt] = m;
      if (codeTxt !== undefined) {
        ids.push(alloc(textElement(codeTxt, INLINE_CODE_STYLE)));
        plain.push(codeTxt);
      } else if (boldItalic !== undefined) {
        ids.push(alloc(textElement(boldItalic, BOLD_ITALIC_STYLE)));
        plain.push(boldItalic);
      } else if (bold1 !== undefined || bold2 !== undefined) {
        const val = bold1 !== undefined ? bold1 : bold2;
        ids.push(alloc(textElement(val, BOLD_STYLE)));
        plain.push(val);
      } else if (strikeTxt !== undefined) {
        ids.push(alloc(textElement(strikeTxt, STRIKE_STYLE)));
        plain.push(strikeTxt);
      } else if (linkLabel !== undefined && linkHref !== undefined) {
        const aid = alloc(anchorElement(linkLabel, linkHref));
        ids.push(aid);
        anchorIds.push(aid);
        plain.push(linkLabel);
      } else if (italicTxt !== undefined) {
        ids.push(alloc(textElement(italicTxt, ITALIC_STYLE)));
        plain.push(italicTxt);
      }
      pos = m.index + m[0].length;
    }
    if (pos < segment.length) {
      const tail = segment.slice(pos);
      ids.push(alloc(textElement(tail)));
      plain.push(tail);
    }
    if (ids.length === 0) {
      ids.push(alloc(textElement("")));
    }
    return { ids, plain: plain.join("") };
  }

  function makeParagraph(lineText) {
    const { ids, plain } = inlineIds(lineText);
    return { pid: alloc(containerElement(TAG_P, ids)), plain };
  }

  const lines = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let idx = 0;
  while (idx < lines.length) {
    const raw = lines[idx];
    const fence = FENCE_RE.exec(raw);
    if (fence) {
      const lang = fence[1] || "";
      idx += 1;
      const codeLines = [];
      while (idx < lines.length && !FENCE_RE.test(lines[idx])) {
        codeLines.push(lines[idx]);
        idx += 1;
      }
      if (idx < lines.length) idx += 1;
      const body = codeLines.join("\n");
      if (inlineOnly) {
        for (const cline of codeLines.length ? codeLines : [""]) {
          const cidTxt = alloc(textElement(cline, INLINE_CODE_STYLE));
          rootIds.push(alloc(containerElement(TAG_P, [cidTxt])));
        }
        plainLines.push(body);
      } else {
        rootIds.push(alloc(codeBlockElement(lang, body)));
        plainLines.push(body);
      }
      continue;
    }

    if (!raw.trim()) {
      idx += 1;
      continue;
    }

    if (HR_RE.test(raw)) {
      if (inlineOnly) {
        const { pid, plain } = makeParagraph("---");
        rootIds.push(pid);
        plainLines.push(plain);
      } else {
        rootIds.push(alloc(hrElement()));
      }
      idx += 1;
      continue;
    }

    if (raw.trimStart().startsWith(">")) {
      const qChildren = [];
      while (idx < lines.length && lines[idx].trimStart().startsWith(">")) {
        let qline = lines[idx].trimStart().slice(1);
        if (qline.startsWith(" ")) qline = qline.slice(1);
        if (inlineOnly) {
          const { pid, plain } = makeParagraph(`> ${qline}`);
          rootIds.push(pid);
          plainLines.push(plain);
        } else {
          const { pid, plain } = makeParagraph(qline);
          qChildren.push(pid);
          plainLines.push(plain);
        }
        idx += 1;
      }
      if (qChildren.length) {
        rootIds.push(alloc(containerElement(TAG_QUOTE, qChildren)));
      }
      continue;
    }

    const heading = HEADING_RE.exec(raw);
    if (heading) {
      const title = heading[2].replace(/\*\*/g, "").replace(/__/g, "").trim();
      const bid = alloc(textElement(title, BOLD_STYLE));
      rootIds.push(alloc(containerElement(TAG_P, [bid])));
      plainLines.push(title);
      idx += 1;
      continue;
    }

    const bullet = BULLET_RE.exec(raw);
    if (bullet) {
      const indent = bullet[1].replace(/\t/g, "  ").length;
      const prefix = indent >= 2 ? "  ◦ " : "• ";
      const { ids, plain } = inlineIds(bullet[2]);
      ids.unshift(alloc(textElement(prefix)));
      rootIds.push(alloc(containerElement(TAG_P, ids)));
      plainLines.push(prefix + plain);
      idx += 1;
      continue;
    }

    const { pid, plain } = makeParagraph(raw);
    rootIds.push(pid);
    plainLines.push(plain);
    idx += 1;
  }

  let footer = String(quoteFooter || "").trim();
  if (footer.startsWith(">")) {
    footer = footer.replace(/^>+/, "").trim();
  }
  if (footer) {
    if (inlineOnly) {
      const qtId = alloc(textElement(`> ${footer}`));
      rootIds.push(alloc(containerElement(TAG_P, [qtId])));
      plainLines.push(footer);
    } else {
      const qtId = alloc(textElement(footer));
      const qpId = alloc(containerElement(TAG_P, [qtId]));
      rootIds.push(alloc(containerElement(TAG_QUOTE, [qpId])));
      plainLines.push(footer);
    }
  }

  if (rootIds.length === 0) {
    const tId = alloc(textElement(String(text || "")));
    rootIds.push(alloc(containerElement(TAG_P, [tId])));
    plainLines.push(String(text || ""));
  }

  const inner = plainLines.join("\n");
  return Buffer.concat([
    ...rootIds.map((rid) => stringField(1, rid)),
    stringField(2, inner),
    bytesField(3, Buffer.concat(entries)),
    ...anchorIds.map((aid) => stringField(7, aid)),
  ]);
}

function buildRichText(cid, text, { quoteFooter = "", markdown = false, inlineOnly = false } = {}) {
  const footer = String(quoteFooter || "").trim().replace(/^>+/, "").trim();
  if (!footer && !markdown && !inlineOnly) {
    const element = textElement(String(text || ""));
    const elements = bytesField(1, dictEntry(cid, element));
    return Buffer.concat([stringField(1, cid), stringField(2, String(text || "")), bytesField(3, elements)]);
  }
  return markdownToRichText(cid, text, { quoteFooter: footer, inlineOnly });
}

function wrapFrame(packetBytes, seqid = 0, logid = 0) {
  const header = Buffer.concat([stringField(1, "x-request-time"), stringField(2, "0")]);
  return Buffer.concat([
    varintField(1, seqid),
    varintField(2, logid),
    varintField(3, 1),
    varintField(4, 1),
    bytesField(5, header),
    stringField(7, "pb"),
    bytesField(8, packetBytes),
  ]);
}

function wrapPacket(cmd, payload = Buffer.alloc(0), cid = "", sid = "") {
  const parts = [];
  if (sid) parts.push(stringField(1, sid));
  parts.push(varintField(2, 1), varintField(3, cmd));
  if (payload && payload.length > 0) parts.push(bytesField(5, payload));
  if (cid) parts.push(stringField(6, cid));
  return Buffer.concat(parts);
}

export function putMessagePayload(
  text,
  chatId,
  cid,
  requestId = "",
  { quoteFooter = "", markdown = false, inlineOnly = false, rootId = "", parentId = "" } = {}
) {
  const content = bytesField(14, buildRichText(cid, text, { quoteFooter, markdown, inlineOnly }));
  const parts = [varintField(1, MSG_TYPE_TEXT), bytesField(2, content), stringField(3, chatId)];
  if (rootId) parts.push(stringField(4, rootId));
  if (parentId) parts.push(stringField(5, parentId));
  parts.push(stringField(6, cid), varintField(7, 1), varintField(9, 1));
  return wrapPacket(CMD_PUT_MESSAGE, Buffer.concat(parts), requestId);
}

export function putTextPacket(text, chatId, cid, requestId = "", opts = {}) {
  return wrapFrame(putMessagePayload(text, chatId, cid, requestId, opts));
}

// GetGroupInfoRequest.chatId = 1, as documented by feishu-user-plugin 1.4.1.
export function getGroupInfoPayload(chatId, requestId = "") {
  return wrapPacket(CMD_GET_GROUP_INFO, stringField(1, chatId), requestId);
}

export function editMessagePayload(
  msgId,
  text,
  cid,
  requestId = "",
  { quoteFooter = "", markdown = false, inlineOnly = false } = {}
) {
  const content = bytesField(1, buildRichText(cid, text, { quoteFooter, markdown, inlineOnly }));
  const req = Buffer.concat([
    varintField(1, BigInt(msgId)),
    stringField(2, cid),
    varintField(3, MSG_TYPE_TEXT),
    bytesField(4, content),
  ]);
  return wrapPacket(CMD_EDIT_MESSAGE, req, requestId);
}

export function editTextPacket(msgId, text, cid, requestId = "", opts = {}) {
  return wrapFrame(editMessagePayload(msgId, text, cid, requestId, opts));
}

export function reactionPayload(msgId, key, cid = "") {
  return wrapPacket(CMD_REACTION_PUT, Buffer.concat([stringField(1, msgId), stringField(2, key)]), cid);
}

export function unreactPayload(msgId, key, cid = "") {
  return wrapPacket(CMD_REACTION_DELETE, Buffer.concat([stringField(1, msgId), stringField(2, key)]), cid);
}

export function heartbeatPacket() {
  return wrapFrame(wrapPacket(CMD_HEARTBEAT));
}

export function ackPacket(sid) {
  return wrapFrame(wrapPacket(CMD_ACK, Buffer.from([0x08, 0x00]), "", sid));
}

// ---------- Decoding ----------

function readVarint(buf, start) {
  let result = 0n;
  let shift = 0n;
  let idx = start;
  while (idx < buf.length) {
    const byte = buf[idx];
    result |= BigInt(byte & 0x7f) << shift;
    idx += 1;
    if ((byte & 0x80) === 0) {
      return [result, idx];
    }
    shift += 7n;
    if (shift > 70n) {
      throw new Error("varint too long");
    }
  }
  throw new Error("truncated varint");
}

export function decodeFields(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const out = [];
  let idx = 0;
  while (idx < buf.length) {
    const [tag, afterTag] = readVarint(buf, idx);
    idx = afterTag;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    let value;
    if (wire === WIRE_VARINT) {
      [value, idx] = readVarint(buf, idx);
    } else if (wire === WIRE_BYTES) {
      const [lenBig, afterLen] = readVarint(buf, idx);
      const len = Number(lenBig);
      if (!Number.isSafeInteger(len) || len < 0 || afterLen + len > buf.length) {
        throw new Error("truncated length-delimited field");
      }
      value = buf.subarray(afterLen, afterLen + len);
      idx = afterLen + len;
    } else if (wire === WIRE_FIXED32) {
      if (idx + 4 > buf.length) throw new Error("truncated fixed32");
      value = buf.subarray(idx, idx + 4);
      idx += 4;
    } else if (wire === WIRE_FIXED64) {
      if (idx + 8 > buf.length) throw new Error("truncated fixed64");
      value = buf.subarray(idx, idx + 8);
      idx += 8;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
    out.push([field, value]);
  }
  return out;
}

export function getField(parsed, field, fallback = undefined) {
  for (const [num, val] of parsed) {
    if (num === field) return val;
  }
  return fallback;
}

export function getAllFields(parsed, field) {
  const out = [];
  for (const [num, val] of parsed) {
    if (num === field) out.push(val);
  }
  return out;
}

function asString(value) {
  return Buffer.isBuffer(value) ? value.toString("utf8") : "";
}

function richDictionary(richFields) {
  const elementsRaw = getField(richFields, 3);
  const dictionary = new Map();
  if (!Buffer.isBuffer(elementsRaw)) return dictionary;
  for (const [field, entry] of decodeFields(elementsRaw)) {
    if (field !== 1 || !Buffer.isBuffer(entry)) continue;
    const pair = decodeFields(entry);
    const key = asString(getField(pair, 1));
    const val = getField(pair, 2);
    if (key && Buffer.isBuffer(val)) {
      dictionary.set(key, val);
    }
  }
  return dictionary;
}

function mentionsOf(richFields, dictionary) {
  // RichText.atIds / mentionIds are element references, not user IDs.
  // Only a real AT element with AtProperty.userId proves a direct mention.
  const refs = new Set([...getAllFields(richFields, 6), ...getAllFields(richFields, 12)].map(asString));
  refs.delete("");
  const ids = new Set();
  const legacyMentionIds = [];
  for (const ref of refs) {
    const raw = dictionary.get(ref);
    if (!raw) {
      // Preserve v0.2.0's original mention-rule fallback, not for strict triggers.
      legacyMentionIds.push(ref);
      continue;
    }
    const element = decodeFields(raw);
    const property = getField(element, 3);
    if (getField(element, 1) !== BigInt(TAG_AT) || !Buffer.isBuffer(property)) continue;
    const target = asString(getField(decodeFields(property), 1)).trim();
    if (target) ids.add(target);
  }
  return { mentions: [...ids].map((id) => ({ id })), legacyMentionIds };
}

function extractRichElements(richFields, dictionary) {
  if (dictionary.size === 0) return { text: "", textWithoutMentions: "" };
  const order = [...dictionary.keys()];
  const elementIds = getAllFields(richFields, 1)
    .filter((v) => Buffer.isBuffer(v))
    .map((v) => v.toString("utf8"));
  const roots = elementIds.length ? elementIds.filter((k) => dictionary.has(k)) : [...order];
  const visited = new Set();
  const parts = [];
  const bodyParts = [];

  function append(text) {
    parts.push(text);
    bodyParts.push(text);
  }

  function walk(key) {
    if (visited.has(key) || !dictionary.has(key)) return;
    visited.add(key);
    const elem = decodeFields(dictionary.get(key));
    const tag = Number(getField(elem, 1, 1n));
    const prop = getField(elem, 3);
    const children = getAllFields(elem, 4)
      .filter((v) => Buffer.isBuffer(v))
      .map((v) => v.toString("utf8"));
    if (children.length > 0) {
      for (const child of children) walk(child);
      if (tag === TAG_P || tag === TAG_QUOTE) append("\n");
      return;
    }
    if (!Buffer.isBuffer(prop)) return;
    if ([1, 3, 7, 8, 9, 17].includes(tag)) {
      const content = getField(decodeFields(prop), 1);
      if (Buffer.isBuffer(content)) {
        append(content.toString("utf8"));
        if (tag === TAG_P) append("\n");
      }
    } else if (tag === TAG_A) {
      const pf = decodeFields(prop);
      const label = getField(pf, 2) || getField(pf, 1);
      if (Buffer.isBuffer(label)) append(label.toString("utf8"));
    } else if (tag === TAG_CODE_BLOCK) {
      const codeBody = getField(decodeFields(prop), 2);
      if (Buffer.isBuffer(codeBody)) append(`${codeBody.toString("utf8")}\n`);
    } else if (tag === TAG_AT) {
      const atText = getField(decodeFields(prop), 2);
      if (Buffer.isBuffer(atText)) parts.push(atText.toString("utf8"));
      bodyParts.push("\n");
    }
  }

  for (const r of roots) walk(r);
  // Only the rendered body counts toward the combined trigger. Keep the
  // legacy text extraction's dictionary fallback for the other rules.
  const textWithoutMentions = bodyParts.join("").replace(/\n+$/, "");
  for (const leftover of order) {
    if (!visited.has(leftover)) walk(leftover);
  }
  return { text: parts.join("").replace(/\n+$/, ""), textWithoutMentions };
}

function decodeMessageContent(contentBuf, type) {
  const empty = { text: "", textWithoutMentions: "", mentions: [], legacyMentionIds: [] };
  if (!contentBuf.length || (type !== MSG_TYPE_TEXT && type !== MSG_TYPE_POST)) return empty;
  let parsed;
  try {
    parsed = decodeFields(contentBuf);
  } catch {
    return empty;
  }
  const plain = asString(getField(parsed, 1));
  // POST Content.richText is field 14; TEXT TextContent.richText is field 3.
  const richFieldOrder = type === MSG_TYPE_POST ? [14, 3, 2] : [3, 2];
  for (const field of richFieldOrder) {
    const raw = getField(parsed, field);
    if (!Buffer.isBuffer(raw) || !raw.length) continue;
    try {
      const rich = decodeFields(raw);
      const dictionary = richDictionary(rich);
      const { text, textWithoutMentions } = extractRichElements(rich, dictionary);
      return {
        text: text || asString(getField(rich, 2)) || plain,
        textWithoutMentions,
        ...mentionsOf(rich, dictionary),
      };
    } catch {
      // A malformed message body must not discard the other messages in this push.
    }
  }
  return { ...empty, text: plain };
}

export function decodePacket(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const packet = decodeFields(buf);
  if (packet.length === 0) throw new Error("empty packet");
  const sid = getField(packet, 1);
  const cmd = getField(packet, 3, 0n);
  const status = getField(packet, 4, 0n);
  const body = getField(packet, 5);
  return {
    sid: Buffer.isBuffer(sid) ? sid.toString("utf8") : "",
    cmd: Number(cmd),
    status: Number(status),
    payload: Buffer.isBuffer(body) ? body : Buffer.alloc(0),
  };
}

export function packetErrorHint(raw) {
  if (!raw || raw.length === 0) return "empty";
  let pkt;
  try {
    pkt = decodePacket(raw);
  } catch {
    return `invalid_packet len=${raw.length}`;
  }
  const parts = [`status=${pkt.status}`];
  if (pkt.payload.length > 0) {
    try {
      const errFields = decodeFields(pkt.payload);
      const errCode = getField(errFields, 1);
      const errMsg = getField(errFields, 2) || getField(errFields, 4);
      if (typeof errCode === "bigint" && errCode !== 0n) {
        parts.push(`code=${errCode.toString()}`);
      }
      if (Buffer.isBuffer(errMsg) && errMsg.length > 0) {
        const text = errMsg.toString("utf8").replace(/\n/g, " ").trim().slice(0, 120);
        if (text) parts.push(`msg=${text}`);
      }
    } catch {
      // Ignore unparseable error payloads.
    }
  }
  return parts.join(" ");
}

export function decodeFrame(raw) {
  const frame = decodeFields(raw);
  const payload = getField(frame, 8);
  if (!Buffer.isBuffer(payload)) throw new Error("frame without payload");
  return decodePacket(payload);
}

export function decodeMessageId(responseRaw) {
  try {
    const pkt = decodePacket(responseRaw);
    if (!pkt.payload.length) return "";
    const msgBuf = getField(decodeFields(pkt.payload), 1);
    if (!Buffer.isBuffer(msgBuf)) return "";
    return asString(getField(decodeFields(msgBuf), 1));
  } catch {
    return "";
  }
}

export function decodeGroupName(payload, chatId) {
  try {
    // The web gateway can return either a Chat or a map entry { id, Chat }.
    // Ignore auxiliary entities and never infer a name for another ID.
    for (const raw of getAllFields(decodeFields(payload), 1)) {
      if (!Buffer.isBuffer(raw)) continue;
      const entry = decodeFields(raw);
      if (asString(getField(entry, 1)) !== chatId) continue;
      const value = getField(entry, 2);
      const chat = Buffer.isBuffer(value) ? decodeFields(value) : entry;
      const type = getField(chat, 2);
      if (asString(getField(chat, 1)) !== chatId || (type !== 2n && type !== 3n)) continue;
      return asString(getField(chat, 4)).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 256).toWellFormed();
    }
  } catch {
    // Unknown or malformed group metadata is not a name.
  }
  return "";
}

export function decodePush(payloadRaw) {
  const parsedPush = decodeFields(payloadRaw);
  const atMeIds = new Set();
  for (const [field, entry] of parsedPush) {
    if (field === 9 && Buffer.isBuffer(entry)) {
      const pair = decodeFields(entry);
      const key = asString(getField(pair, 1));
      if (key && getField(pair, 2)) {
        atMeIds.add(key);
      }
    }
  }

  const messages = [];
  for (const [field, entry] of parsedPush) {
    if (field !== 1 || !Buffer.isBuffer(entry)) continue;
    const pair = decodeFields(entry);
    const mapKey = asString(getField(pair, 1));
    const body = getField(pair, 2);
    if (!Buffer.isBuffer(body)) continue;
    const msg = decodeFields(body);
    const msgId = asString(getField(msg, 1));
    const type = Number(getField(msg, 2, 0n));
    const content = getField(msg, 5);
    const contentBuf = Buffer.isBuffer(content) ? content : Buffer.alloc(0);
    const chatType = getField(msg, 46);
    const senderType = getField(msg, 7);
    messages.push({
      id: msgId,
      type,
      sender: asString(getField(msg, 3)),
      senderType: typeof senderType === "bigint" ? SENDER_TYPES[senderType] || "unknown" : "unknown",
      at: Number(getField(msg, 4, 0n)) / 1000,
      root: asString(getField(msg, 8)),
      parent: asString(getField(msg, 9)),
      chat: asString(getField(msg, 10)),
      chatType: typeof chatType === "bigint" ? CHAT_TYPES[chatType] || "unknown" : "unknown",
      deleted: getField(msg, 6) === 2n || getField(msg, 23) === 1n || getField(msg, 41) === 1n,
      position: Number(getField(msg, 13, 0n)),
      ...decodeMessageContent(contentBuf, type),
      atMe: atMeIds.has(msgId) || atMeIds.has(mapKey),
    });
  }
  return messages;
}
