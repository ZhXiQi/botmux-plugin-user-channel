/**
 * Feishu / Lark user-session client:
 * - Receives real-time message pushes via WebSocket (`FeishuUserListener`)
 * - Sends / edits / reacts to messages as the owner via `/im/gateway/` protobuf HTTP RPC
 *
 * Security hygiene:
 * - Credentials (`cookies`, `device_id`, etc.) are never logged or embedded in error text.
 * - HTTP requests disable redirect following (`redirect: "error"`) to prevent cookie leakage.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as wire from "./wire.js";
import { connectWebSocket } from "./ws.js";

export const REGIONS = Object.freeze({
  feishu: Object.freeze({
    api: "https://internal-api-lark-api.feishu.cn",
    ws: "wss://msg-frontier.feishu.cn/ws/v2",
    ticket: "https://login.feishu.cn/suite/passport/frontier_ticket/",
    origin: "https://open-dev.feishu.cn",
    webAppId: "12",
  }),
  lark: Object.freeze({
    api: "https://internal-api-lark-api.larksuite.com",
    ws: "wss://msg-frontier.larksuite.com/ws/v2",
    ticket: "https://login.larksuite.com/suite/passport/frontier_ticket/",
    origin: "https://open-dev.larksuite.com",
    webAppId: "12",
  }),
});

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

const ACCESS_SALT = "f8a69f1719916z";
export const DEFAULT_FRONTIER_APP_KEY = "5f45da0e6c7a17dcba80494ef0ab9b21";

export class FeishuUserError extends Error {
  constructor(message, { httpStatus, gatewayStatus } = {}) {
    super(message);
    this.name = "FeishuUserError";
    this.httpStatus = httpStatus;
    this.gatewayStatus = gatewayStatus;
  }
}

export function validateCredentialsObject(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "credentials must be a JSON object";
  }
  const cookies = data.cookies;
  if (!cookies || typeof cookies !== "object" || Array.isArray(cookies) || Object.keys(cookies).length === 0) {
    return "credentials.cookies must be a non-empty object";
  }
  const deviceId = String(data.device_id || "").trim();
  if (!deviceId) {
    return "credentials.device_id is required";
  }
  return "";
}

export async function loadCredentials(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8"));
  } catch (err) {
    throw new FeishuUserError(`credentials_unreadable:${err?.code || err?.name || "error"}`);
  }
  const errMsg = validateCredentialsObject(parsed);
  if (errMsg) {
    throw new FeishuUserError(`credentials_invalid:${errMsg}`);
  }
  return parsed;
}

export function regionConfig(creds, fallbackRegion = "feishu", overrides = {}) {
  const key = String(creds?.region || fallbackRegion || "feishu").toLowerCase();
  const base = REGIONS[key] || REGIONS.feishu;
  return {
    ...base,
    ...overrides,
  };
}

function cookieHeader(creds) {
  return Object.entries(creds?.cookies || {})
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function newCid() {
  return randomBytes(8).toString("hex");
}

export function computeAccessKey(creds) {
  const appKey = String(creds?.app_key || DEFAULT_FRONTIER_APP_KEY);
  const raw = `2${appKey}${String(creds?.device_id || "")}${ACCESS_SALT}`;
  return createHash("md5").update(raw, "utf8").digest("hex");
}

export async function fetchTicket(creds, { timeoutMs = 10_000, regionOverrides = {}, fetchFn = fetch } = {}) {
  const region = regionConfig(creds, "feishu", regionOverrides);
  const url = `${region.ticket}?${new URLSearchParams({
    local_device_id: String(creds?.device_id || ""),
  }).toString()}`;
  const resp = await fetchFn(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "user-agent": USER_AGENT,
      cookie: cookieHeader(creds),
    },
  });
  if (!resp.ok) {
    throw new FeishuUserError(`ticket_http_${resp.status}`);
  }
  const payload = await resp.json().catch(() => ({}));
  const ticket = String(payload?.ticket || "").trim();
  if (!ticket) {
    throw new FeishuUserError("ticket_missing");
  }
  return ticket;
}

export async function buildSocketUrl(creds, opts = {}) {
  const region = regionConfig(creds, "feishu", opts.regionOverrides);
  const ticket = opts.ticket || (await fetchTicket(creds, opts));
  const params = new URLSearchParams({
    accept_encoding: "gzip",
    sdk_version: "7.72.8",
    version_code: "7.72.8",
    type: "sdk_main",
    platform: "",
    terminal_type: "2",
    device_model: "",
    lark_version: "7.72.0",
    net_status: "5",
    lark_env: "online",
    request_id: String(Date.now() % 1e10).padStart(10, "0"),
    aid: "1",
    fpid: "2",
    device_id: String(creds?.device_id || ""),
    access_key: computeAccessKey(creds),
    ticket,
  });
  return `${region.ws}?${params.toString()}`;
}

function responseStatus(raw) {
  if (!raw || raw.length === 0) return 0;
  try {
    return Number(wire.decodePacket(raw).status || 0);
  } catch {
    return -1;
  }
}

function assertGatewayOk(raw, action) {
  const status = responseStatus(raw);
  if (status !== 0) {
    throw new FeishuUserError(`${action}_rejected:${wire.packetErrorHint(raw)}`, { gatewayStatus: status });
  }
}

export class FeishuUserClient {
  constructor({ regionOverrides = {}, fetchFn = fetch, timeoutMs = 15_000 } = {}) {
    this.regionOverrides = regionOverrides;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  async post(creds, payload, { commandVersion = "5.7.0", timeoutMs = this.timeoutMs } = {}) {
    const region = regionConfig(creds, "feishu", this.regionOverrides);
    const cmd = wire.decodePacket(payload).cmd;
    const resp = await this.fetchFn(`${region.api}/im/gateway/`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/x-protobuf",
        accept: "*/*",
        origin: region.origin,
        referer: `${region.origin}/`,
        "user-agent": USER_AGENT,
        "x-appid": String(creds?.web_app_id || region.webAppId),
        "x-command": String(cmd),
        "x-command-version": commandVersion,
        "x-lgw-os-type": "1",
        "x-lgw-terminal-type": "2",
        "x-source": "web",
        "x-web-version": "3.9.32",
        "x-request-id": newCid(),
        cookie: cookieHeader(creds),
      },
      body: payload,
    });
    if (!resp.ok) {
      throw new FeishuUserError(`gateway_http_${resp.status}`, { httpStatus: resp.status });
    }
    return Buffer.from(await resp.arrayBuffer());
  }

  async getGroupName(creds, chatId) {
    if (typeof chatId !== "string" || !/^[1-9]\d{0,19}$/.test(chatId)) return "";
    const response = await this.post(creds, wire.getGroupInfoPayload(chatId, newCid()), {
      commandVersion: "2.7.0",
      timeoutMs: Math.min(this.timeoutMs, 4_000),
    });
    if (!response.length) return "";
    const packet = wire.decodePacket(response);
    if (packet.status !== 0) {
      throw new FeishuUserError("group_info_rejected", { gatewayStatus: packet.status });
    }
    return wire.decodeGroupName(packet.payload, chatId);
  }

  async sendText(
    creds,
    chatId,
    text,
    { quoteFooter = "", markdown = true, rootId = "", parentId = "" } = {}
  ) {
    const cid1 = newCid();
    const packet = wire.putMessagePayload(text, chatId, cid1, cid1, {
      quoteFooter,
      markdown,
      rootId,
      parentId,
    });
    let response = await this.post(creds, packet);
    if (responseStatus(response) !== 0 && (markdown || quoteFooter)) {
      const cid2 = newCid();
      const fallback = wire.putMessagePayload(text, chatId, cid2, cid2, {
        quoteFooter,
        markdown: true,
        inlineOnly: true,
        rootId,
        parentId,
      });
      response = await this.post(creds, fallback);
    }
    assertGatewayOk(response, "send_text");
    return wire.decodeMessageId(response);
  }

  async editText(creds, msgId, text, { quoteFooter = "", markdown = true } = {}) {
    const cid1 = newCid();
    const packet = wire.editMessagePayload(msgId, text, cid1, cid1, {
      quoteFooter,
      markdown,
    });
    let response = await this.post(creds, packet);
    if (responseStatus(response) !== 0 && (markdown || quoteFooter)) {
      const cid2 = newCid();
      const fallback = wire.editMessagePayload(msgId, text, cid2, cid2, {
        quoteFooter,
        markdown: true,
        inlineOnly: true,
      });
      response = await this.post(creds, fallback);
    }
    assertGatewayOk(response, "edit_text");
    return true;
  }

  async react(creds, msgId, key) {
    const response = await this.post(creds, wire.reactionPayload(msgId, key, newCid()));
    assertGatewayOk(response, "react");
  }

  async unreact(creds, msgId, key) {
    const response = await this.post(creds, wire.unreactPayload(msgId, key, newCid()));
    assertGatewayOk(response, "unreact");
  }
}

export class FeishuUserListener {
  constructor({
    creds,
    onMessages,
    onLink = () => {},
    regionOverrides = {},
    fetchFn = fetch,
    connectFn = connectWebSocket,
    heartbeatIntervalMs = 30_000,
    allowPlainLoopback = false,
  }) {
    this.creds = creds;
    this.onMessages = onMessages;
    this.onLink = onLink;
    this.regionOverrides = regionOverrides;
    this.fetchFn = fetchFn;
    this.connectFn = connectFn;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.allowPlainLoopback = allowPlainLoopback;
    this._socket = null;
    this._heartbeatTimer = null;
    this._stopped = false;
  }

  async run() {
    const region = regionConfig(this.creds, "feishu", this.regionOverrides);
    const wsUrl = await buildSocketUrl(this.creds, {
      regionOverrides: this.regionOverrides,
      fetchFn: this.fetchFn,
    });
    const socket = await this.connectFn(wsUrl, {
      extraHeaders: {
        Origin: region.origin,
        "User-Agent": USER_AGENT,
      },
      allowPlainLoopback: this.allowPlainLoopback,
    });
    this._socket = socket;
    if (this._stopped) {
      socket.close();
      return;
    }

    this.onLink("up");
    this._heartbeatTimer = setInterval(() => {
      try {
        socket.send(wire.heartbeatPacket());
      } catch {
        // Socket close handler will terminate the run promise.
      }
    }, this.heartbeatIntervalMs);
    this._heartbeatTimer.unref?.();

    await new Promise((resolveDone, rejectDone) => {
      let finished = false;
      const finish = (err = null) => {
        if (finished) return;
        finished = true;
        if (this._heartbeatTimer) {
          clearInterval(this._heartbeatTimer);
          this._heartbeatTimer = null;
        }
        this._socket = null;
        this.onLink("down");
        if (err && !this._stopped) rejectDone(err);
        else resolveDone();
      };

      socket.on("message", (payload) => {
        let packet;
        try {
          packet = wire.decodeFrame(payload);
        } catch {
          return;
        }
        if (packet.sid) {
          try {
            socket.send(wire.ackPacket(packet.sid));
          } catch {
            // Ignore write errors while closing.
          }
        }
        if (packet.cmd !== wire.CMD_PUSH_MESSAGES) return;
        let messages;
        try {
          messages = wire.decodePush(packet.payload);
        } catch {
          return;
        }
        if (messages.length > 0) {
          this.onMessages(messages);
        }
      });

      socket.on("error", (err) => finish(err));
      socket.on("close", () => finish());
    });
  }

  stop() {
    this._stopped = true;
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._socket) {
      try {
        this._socket.close();
      } catch {
        // Ignore close errors.
      }
      this._socket = null;
    }
  }
}
