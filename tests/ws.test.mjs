import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import net from "node:net";
import {
  OP_BINARY,
  OP_CONT,
  OP_PING,
  OP_PONG,
  buildFrame,
  connectWebSocket,
  parseFrame,
} from "../src/core/ws.js";

test("buildFrame and parseFrame round-trip small and 16-bit masked/unmasked payloads", () => {
  const small = Buffer.from("hello-ws");
  const f1 = buildFrame(OP_BINARY, small, { mask: true });
  const p1 = parseFrame(f1);
  assert.equal(p1.opcode, OP_BINARY);
  assert.equal(p1.fin, true);
  assert.deepEqual(p1.payload, small);
  assert.equal(p1.rest.length, 0);

  const medium = Buffer.alloc(4096, 0xab);
  const f2 = buildFrame(OP_BINARY, medium, { mask: false });
  const p2 = parseFrame(f2);
  assert.deepEqual(p2.payload, medium);
});

test("connectWebSocket refuses plain ws:// unless allowPlainLoopback is explicitly set", async () => {
  await assert.rejects(
    () => connectWebSocket("ws://127.0.0.1:12345/ws"),
    /unsupported_protocol/
  );
});

test("connectWebSocket performs RFC6455 handshake, auto-pongs pings, and reassembles coalesced fragmented frames", async (t) => {
  const receivedClientFrames = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let upgraded = false;
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const head = buf.subarray(0, sep).toString("latin1");
        buf = buf.subarray(sep + 4);
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(head);
        const accept = createHash("sha1")
          .update(`${keyMatch[1].trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        upgraded = true;
        // Intentionally coalesce HTTP 101 + PING + 2 fragmented binary frames into ONE write
        // to verify zero frame loss before callers attach ws.on("message").
        sock.write(
          Buffer.concat([
            Buffer.from(
              `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
              "latin1"
            ),
            buildFrame(OP_PING, Buffer.from("beat"), { mask: false }),
            buildFrame(OP_BINARY, Buffer.from("part1-"), { mask: false, fin: false }),
            buildFrame(OP_CONT, Buffer.from("part2"), { mask: false, fin: true }),
          ])
        );
      }
      while (true) {
        const frame = parseFrame(buf);
        if (!frame) break;
        buf = frame.rest;
        receivedClientFrames.push(frame);
      }
    });
  });

  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise((res) => server.close(res));
  });
  const { port } = server.address();

  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ws/v2`, {
    extraHeaders: { Origin: "https://open-dev.feishu.cn" },
    allowPlainLoopback: true,
  });

  const got = await new Promise((resolveMsg) => {
    ws.on("message", (msg) => resolveMsg(msg));
  });
  assert.equal(got.toString("utf8"), "part1-part2");

  ws.send(Buffer.from("client-echo"));
  await new Promise((res) => setTimeout(res, 50));
  ws.close();

  assert.equal(receivedClientFrames.some((f) => f.opcode === OP_PONG && f.payload.toString() === "beat"), true);
  assert.equal(
    receivedClientFrames.some((f) => f.opcode === OP_BINARY && f.payload.toString() === "client-echo"),
    true
  );
});
