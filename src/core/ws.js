/**
 * Minimal zero-dependency RFC6455 WebSocket client over Node.js `node:tls`.
 *
 * Needed because standard browser-like WebSocket APIs do not permit custom
 * `Origin` and `User-Agent` headers required by the Feishu/Lark WebSocket gateway.
 * Supports masked binary/text client frames, fragmented message reassembly,
 * automatic Pong on Ping, graceful Close, and bounded frame sizes (4 MiB).
 */
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export const OP_CONT = 0x0;
export const OP_TEXT = 0x1;
export const OP_BINARY = 0x2;
export const OP_CLOSE = 0x8;
export const OP_PING = 0x9;
export const OP_PONG = 0xa;

export class WebSocketError extends Error {
  constructor(message) {
    super(message);
    this.name = "WebSocketError";
  }
}

function applyMask(payload, key) {
  const out = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    out[i] = payload[i] ^ key[i & 3];
  }
  return out;
}

export function buildFrame(opcode, payload, { mask = true, fin = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = body.length;
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskFlag = mask ? 0x80 : 0x00;
  let header;
  if (len < 126) {
    header = Buffer.from([firstByte, maskFlag | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = maskFlag | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = firstByte;
    header[1] = maskFlag | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!mask) {
    return Buffer.concat([header, body]);
  }
  const key = randomBytes(4);
  return Buffer.concat([header, key, applyMask(body, key)]);
}

export function parseFrame(buf) {
  if (buf.length < 2) return null;
  const first = buf[0];
  const second = buf[1];
  const fin = Boolean(first & 0x80);
  const opcode = first & 0x0f;
  const masked = Boolean(second & 0x80);
  let length = second & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buf.length < offset + 2) return null;
    length = buf.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buf.length < offset + 8) return null;
    const big = buf.readBigUInt64BE(offset);
    if (big > BigInt(MAX_MESSAGE_BYTES)) {
      throw new WebSocketError(`frame_too_large:${big.toString()}`);
    }
    length = Number(big);
    offset += 8;
  }
  if (length > MAX_MESSAGE_BYTES) {
    throw new WebSocketError(`frame_too_large:${length}`);
  }

  let key = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    key = buf.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + length) return null;

  let payload = buf.subarray(offset, offset + length);
  if (masked && key) {
    payload = applyMask(payload, key);
  } else {
    payload = Buffer.from(payload);
  }
  return {
    fin,
    opcode,
    payload,
    rest: buf.subarray(offset + length),
  };
}

export function connectWebSocket(
  urlString,
  { extraHeaders = {}, timeoutMs = 15_000, allowPlainLoopback = false } = {}
) {
  const parsed = new URL(urlString);
  const isWss = parsed.protocol === "wss:";
  const isLocalPlain =
    allowPlainLoopback &&
    parsed.protocol === "ws:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  if (!isWss && !isLocalPlain) {
    return Promise.reject(new WebSocketError(`unsupported_protocol:${parsed.protocol}`));
  }

  const host = parsed.hostname;
  const port = Number(parsed.port || (isWss ? 443 : 80));
  const path = `${parsed.pathname || "/"}${parsed.search || ""}`;
  const key = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");

  return new Promise((resolveConn, rejectConn) => {
    let settled = false;
    let handshakeDone = false;
    let buffer = Buffer.alloc(0);
    let fragments = null;
    let fragmentBytes = 0;

    const handlers = {
      message: [],
      close: [],
      error: [],
    };
    const pendingMessages = [];
    let closedAfterHandshake = false;
    let pendingError = null;

    const socket = isWss
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });

    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        rejectConn(new WebSocketError("connect_timeout"));
      }
    }, timeoutMs);

    const emit = (name, arg) => {
      if (name === "message" && handlers.message.length === 0) {
        pendingMessages.push(arg);
        return;
      }
      if (name === "close" && handlers.close.length === 0) {
        closedAfterHandshake = true;
        return;
      }
      if (name === "error" && handlers.error.length === 0) {
        pendingError = arg;
        return;
      }
      for (const fn of handlers[name]) {
        try {
          fn(arg);
        } catch {
          // Listener exceptions are isolated.
        }
      }
    };

    const api = {
      send(payload, opcode = OP_BINARY) {
        if (socket.destroyed || !socket.writable) {
          throw new WebSocketError("socket_not_writable");
        }
        socket.write(buildFrame(opcode, payload, { mask: true }));
      },
      on(event, fn) {
        if (!handlers[event]) return;
        handlers[event].push(fn);
        if (event === "message" && pendingMessages.length > 0) {
          const queued = pendingMessages.splice(0, pendingMessages.length);
          for (const msg of queued) {
            try {
              fn(msg);
            } catch {
              // Listener exceptions are isolated.
            }
          }
        } else if (event === "error" && pendingError !== null) {
          const err = pendingError;
          pendingError = null;
          try {
            fn(err);
          } catch {
            // Listener exceptions are isolated.
          }
        } else if (event === "close" && closedAfterHandshake) {
          closedAfterHandshake = false;
          try {
            fn();
          } catch {
            // Listener exceptions are isolated.
          }
        }
      },
      close() {
        try {
          if (!socket.destroyed && socket.writable) {
            socket.write(buildFrame(OP_CLOSE, Buffer.alloc(0), { mask: true }));
          }
        } catch {
          // Ignore close write errors.
        }
        socket.end();
        setTimeout(() => socket.destroy(), 200).unref?.();
      },
    };

    function drainFrames() {
      while (true) {
        let frame;
        try {
          frame = parseFrame(buffer);
        } catch (err) {
          socket.destroy(err);
          return;
        }
        if (!frame) return;
        buffer = frame.rest;

        if (frame.opcode === OP_PING) {
          try {
            api.send(frame.payload, OP_PONG);
          } catch {
            // Ignore write errors on closing socket.
          }
          continue;
        }
        if (frame.opcode === OP_PONG) {
          continue;
        }
        if (frame.opcode === OP_CLOSE) {
          api.close();
          return;
        }

        if (frame.opcode === OP_CONT) {
          if (!fragments) continue;
          fragmentBytes += frame.payload.length;
          if (fragmentBytes > MAX_MESSAGE_BYTES) {
            socket.destroy(new WebSocketError("fragmented_message_too_large"));
            return;
          }
          fragments.push(frame.payload);
          if (frame.fin) {
            const full = Buffer.concat(fragments);
            fragments = null;
            fragmentBytes = 0;
            emit("message", full);
          }
          continue;
        }

        if (!frame.fin) {
          fragments = [frame.payload];
          fragmentBytes = frame.payload.length;
          continue;
        }

        emit("message", frame.payload);
      }
    }

    socket.on(isWss ? "secureConnect" : "connect", () => {
      const hostHeader = parsed.port ? `${host}:${port}` : host;
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${hostHeader}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [hKey, hVal] of Object.entries(extraHeaders || {})) {
        if (/[\r\n]/.test(String(hKey)) || /[\r\n]/.test(String(hVal))) continue;
        lines.push(`${hKey}: ${hVal}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });

    socket.on("data", (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      if (!handshakeDone) {
        const sep = buffer.indexOf("\r\n\r\n");
        if (sep < 0) {
          if (buffer.length > 32768) {
            clearTimeout(connectTimer);
            socket.destroy();
            if (!settled) {
              settled = true;
              rejectConn(new WebSocketError("handshake_header_too_large"));
            }
          }
          return;
        }
        const headText = buffer.subarray(0, sep).toString("latin1");
        buffer = buffer.subarray(sep + 4);
        const [statusLine, ...headerLines] = headText.split("\r\n");
        if (!/^HTTP\/1\.1\s+101\b/i.test(statusLine || "")) {
          clearTimeout(connectTimer);
          socket.destroy();
          if (!settled) {
            settled = true;
            rejectConn(new WebSocketError(`handshake_rejected:${statusLine || "unknown"}`));
          }
          return;
        }
        const acceptLine = headerLines.find((l) => /^sec-websocket-accept\s*:/i.test(l));
        const actualAccept = acceptLine ? acceptLine.slice(acceptLine.indexOf(":") + 1).trim() : "";
        if (actualAccept !== expectedAccept) {
          clearTimeout(connectTimer);
          socket.destroy();
          if (!settled) {
            settled = true;
            rejectConn(new WebSocketError("bad_accept_key"));
          }
          return;
        }
        handshakeDone = true;
        clearTimeout(connectTimer);
        if (!settled) {
          settled = true;
          resolveConn(api);
        }
      }
      drainFrames();
    });

    socket.on("error", (err) => {
      clearTimeout(connectTimer);
      if (!settled) {
        settled = true;
        rejectConn(err);
      } else {
        emit("error", err);
      }
    });

    socket.on("close", () => {
      clearTimeout(connectTimer);
      if (!settled) {
        settled = true;
        rejectConn(new WebSocketError("handshake_closed"));
      } else {
        emit("close");
      }
    });
  });
}
