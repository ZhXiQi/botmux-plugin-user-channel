import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeQrMatrix, renderQrSvg, renderQrSvgDataUrl, renderQrTerminal } from "../src/core/qr.js";
import {
  isAllowedRegionUrl,
  QR_LOGIN_REGIONS,
  QrLoginManager,
  QrLoginSession,
} from "../src/core/qr-login.js";
import { ObservedChatsStore, readObservedChatsFile } from "../src/core/observed-chats.js";
import { DEFAULT_FRONTIER_APP_KEY } from "../src/core/client.js";

function makeMockResponse({ status = 200, json = null, headers = {}, setCookies = [] } = {}) {
  const hdrMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => hdrMap.get(String(name).toLowerCase()) ?? null,
      getSetCookie: () => [...setCookies],
    },
    async json() {
      return json ?? {};
    },
    async text() {
      return JSON.stringify(json ?? {});
    },
  };
}

test("pure-JS QR encoder produces valid matrices, SVG data URLs, and half-block terminal art", () => {
  const payload = JSON.stringify({ qrlogin: { token: "6e0m2afb-ce3e-4c17-898f-03b1ab827b17" } });
  const m = encodeQrMatrix(payload, { ecLevel: "Q" });
  assert.equal(m.version, 5);
  assert.equal(m.size, 37);
  assert.equal(m.modules.length, 37 * 37);
  // Top-left finder pattern 7x7 outer ring dark & inner 3x3 dark
  assert.equal(m.modules[0], 1);
  assert.equal(m.modules[3 * m.size + 3], 1);
  assert.equal(m.modules[1 * m.size + 1], 0);

  const svg = renderQrSvg(payload);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<path d="M/);

  const dataUrl = renderQrSvgDataUrl(payload);
  assert.ok(dataUrl.startsWith("data:image/svg+xml;base64,"));
  const decodedSvg = Buffer.from(dataUrl.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8");
  assert.equal(decodedSvg, svg);

  const art = renderQrTerminal(payload);
  assert.ok(art.includes("█") || art.includes("▀") || art.includes("▄"));
  assert.throws(() => encodeQrMatrix("x".repeat(500), { ecLevel: "Q" }), RangeError);
});

test("isAllowedRegionUrl enforces strict HTTPS + region domain allowlist", () => {
  const fs = QR_LOGIN_REGIONS.feishu;
  const lk = QR_LOGIN_REGIONS.lark;
  assert.equal(isAllowedRegionUrl("https://accounts.feishu.cn/accounts/qrlogin/init", fs), true);
  assert.equal(isAllowedRegionUrl("https://www.feishu.cn/messenger/", fs), true);
  assert.equal(isAllowedRegionUrl("https://feishu.cn/", fs), true);
  assert.equal(isAllowedRegionUrl("http://accounts.feishu.cn/", fs), false);
  assert.equal(isAllowedRegionUrl("https://evilfeishu.cn/", fs), false);
  assert.equal(isAllowedRegionUrl("https://accounts.feishu.cn.evil.com/", fs), false);
  assert.equal(isAllowedRegionUrl("https://accounts.larksuite.com/", fs), false);
  assert.equal(isAllowedRegionUrl("https://user:pass@accounts.feishu.cn/", fs), false);
  assert.equal(isAllowedRegionUrl("https://accounts.larksuite.com/accounts/qrlogin/init", lk), true);
});

test("QrLoginSession completes full scan -> confirm -> redirect -> ticket -> 0600 creds without leaking secrets", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-qr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const seenStates = [];
  let pollStep = 0;
  const fetchCalls = [];

  const mockFetch = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method, headers: init.headers || {} });
    if (url.includes("/accounts/page/login")) {
      return makeMockResponse({
        status: 200,
        setCookies: [
          "passport_web_did=7000111222333; Path=/; Secure",
          "swp_csrf_token=csrf_tok_1; Path=/; Secure",
        ],
      });
    }
    if (url.includes("/accounts/qrlogin/init")) {
      assert.equal(init.headers["x-csrf-token"], "csrf_tok_1");
      return makeMockResponse({
        status: 200,
        headers: { "x-flow-key": "flow_secret_1" },
        json: {
          code: 0,
          message: "ok",
          data: { next_step: "qr_login_polling", step_info: { status: 0, token: "qr_tok_secret_123" } },
        },
      });
    }
    if (url.includes("/accounts/qrlogin/polling")) {
      assert.equal(init.headers["x-flow-key"], "flow_secret_1");
      pollStep += 1;
      if (pollStep === 1) {
        return makeMockResponse({
          status: 504,
        });
      }
      if (pollStep === 2) {
        return makeMockResponse({
          status: 200,
          json: { code: 0, data: { next_step: "qr_login_polling", step_info: { status: 1 } } },
        });
      }
      if (pollStep === 3) {
        return makeMockResponse({
          status: 200,
          json: {
            code: 0,
            data: { next_step: "qr_login_polling", step_info: { status: 2, user: { name: "Alice" } } },
          },
        });
      }
      return makeMockResponse({
        status: 200,
        json: {
          code: 0,
          data: {
            next_step: "enter_app",
            step_info: {
              mode: "redirect",
              local_login_uri: "https://login.feishu.cn/suite/passport/session_sync?code=abc",
            },
          },
        },
      });
    }
    if (url.includes("/suite/passport/session_sync")) {
      return makeMockResponse({
        status: 302,
        headers: { location: "https://www.feishu.cn/messenger/" },
        setCookies: ["session=super_secret_session_cookie; Path=/; HttpOnly; Secure"],
      });
    }
    if (url === "https://www.feishu.cn/messenger/") {
      return makeMockResponse({ status: 200 });
    }
    if (url.includes("/suite/passport/frontier_ticket/")) {
      assert.match(init.headers.cookie, /session=super_secret_session_cookie/);
      return makeMockResponse({
        status: 200,
        json: { ticket: "ft_12345", device_id: "7000999888777" },
      });
    }
    if (url.includes("/accounts/web/user")) {
      return makeMockResponse({
        status: 200,
        json: {
          code: 0,
          data: { user: { id: "7001234567890", name: "Alice", tenant: { id: "t_1", name: "Acme Team" } } },
        },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  let confirmedAccount = null;
  const session = new QrLoginSession({
    pluginHome: dir,
    region: "feishu",
    fetchFn: mockFetch,
    pollIntervalMs: 50,
    onStateChange: (st) => seenStates.push(st.status),
    onConfirmed: (acc) => {
      confirmedAccount = acc;
    },
  });

  const initSt = await session.init();
  assert.equal(initSt.status, "waiting");
  assert.ok(initSt.qrDataUrl.startsWith("data:image/svg+xml;base64,"));
  // Public state never leaks raw token, flow key, or cookies
  const initJson = JSON.stringify(initSt);
  assert.equal(initJson.includes("qr_tok_secret_123"), false);
  assert.equal(initJson.includes("flow_secret_1"), false);
  assert.equal(initJson.includes("csrf_tok_1"), false);

  const finalSt = await session.pollUntilDone();
  assert.equal(finalSt.status, "confirmed");
  assert.equal(finalSt.account.userId, "7001234567890");
  assert.equal(finalSt.account.userName, "Alice");
  assert.equal(finalSt.account.tenantName, "Acme Team");
  assert.deepEqual(confirmedAccount, finalSt.account);
  assert.ok(seenStates.includes("scanned"));
  assert.ok(seenStates.includes("exchanging"));

  const finalJson = JSON.stringify(finalSt);
  assert.equal(finalJson.includes("super_secret_session_cookie"), false);
  assert.equal(finalJson.includes("ft_12345"), false);

  const credsPath = join(dir, "private", "creds.json");
  assert.equal(existsSync(credsPath), true);
  assert.equal(statSync(credsPath).mode & 0o777, 0o600);
  const creds = JSON.parse(readFileSync(credsPath, "utf8"));
  assert.equal(creds.region, "feishu");
  assert.equal(creds.device_id, "7000999888777");
  assert.equal(creds.app_key, DEFAULT_FRONTIER_APP_KEY);
  assert.equal(creds.cookies.session, "super_secret_session_cookie");
  assert.equal(creds.user_id, "7001234567890");
  assert.equal(creds.user_name, "Alice");
  assert.equal(creds.tenant_name, "Acme Team");
});

test("QrLoginSession supports multi-tenant selection via QrLoginManager", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-qr-mt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mockFetch = async (url, init = {}) => {
    if (url.includes("/accounts/page/login")) {
      return makeMockResponse({ status: 200, setCookies: ["passport_web_did=70001"] });
    }
    if (url.includes("/accounts/qrlogin/init")) {
      return makeMockResponse({
        status: 200,
        headers: { "x-flow-key": "fk_mt" },
        json: { code: 0, data: { next_step: "qr_login_polling", step_info: { status: 0, token: "tok_mt" } } },
      });
    }
    if (url.includes("/accounts/qrlogin/polling")) {
      return makeMockResponse({
        status: 200,
        json: {
          code: 0,
          data: {
            next_step: "user_list",
            step_info: {
              flow_type: "qr_login",
              user_list: [
                { type: 1, user: { id: "u_org_a", name: "Bob", tenant: { id: "t_a", name: "Org A" } } },
                { type: 1, user: { id: "u_org_b", name: "Bob B", tenant: { id: "t_b", name: "Org B" } } },
              ],
            },
          },
        },
      });
    }
    if (url.includes("/accounts/app")) {
      const body = JSON.parse(init.body || "{}");
      assert.equal(body.user_id, "u_org_b");
      return makeMockResponse({
        status: 200,
        setCookies: ["session=sess_org_b"],
        json: { code: 0, data: { next_step: "enter_app", step_info: {} } },
      });
    }
    if (url.includes("/suite/passport/frontier_ticket/")) {
      return makeMockResponse({ status: 200, json: { ticket: "t_b", device_id: "70001" } });
    }
    if (url.includes("/accounts/web/user")) {
      return makeMockResponse({ status: 401 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  let confirmed = null;
  const mgr = new QrLoginManager({
    pluginHome: dir,
    fetchFn: mockFetch,
    pollIntervalMs: 50,
    onConfirmed: (acc) => {
      confirmed = acc;
    },
  });
  t.after(() => mgr.stop());

  await mgr.start({ region: "lark" });

  // Wait until choose_tenant state is reached
  for (let i = 0; i < 40; i += 1) {
    if (mgr.getState().status === "choose_tenant") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const mid = mgr.getState();
  assert.equal(mid.status, "choose_tenant");
  assert.equal(mid.tenants.length, 2);

  mgr.selectTenant("u_org_b");

  for (let i = 0; i < 40; i += 1) {
    if (mgr.getState().status === "confirmed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(mgr.getState().status, "confirmed");
  assert.equal(confirmed.region, "lark");
  assert.equal(confirmed.userId, "u_org_b");
  assert.equal(confirmed.tenantName, "Org B");
});

test("QrLoginSession blocks untrusted redirect hosts and never sends cookies off-domain", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-qr-sec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const contactedHosts = [];
  const mockFetch = async (url) => {
    contactedHosts.push(new URL(url).hostname);
    if (url.includes("/accounts/page/login")) {
      return makeMockResponse({ status: 200, setCookies: ["passport_web_did=70002", "session=keep_private"] });
    }
    if (url.includes("/accounts/qrlogin/init")) {
      return makeMockResponse({
        status: 200,
        headers: { "x-flow-key": "fk_sec" },
        json: { code: 0, data: { next_step: "qr_login_polling", step_info: { status: 0, token: "tok_sec" } } },
      });
    }
    if (url.includes("/accounts/qrlogin/polling")) {
      return makeMockResponse({
        status: 200,
        json: {
          code: 0,
          data: {
            next_step: "enter_app",
            step_info: { local_login_uri: "https://evil.example.com/steal-cookie" },
          },
        },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const session = new QrLoginSession({
    pluginHome: dir,
    region: "feishu",
    fetchFn: mockFetch,
    pollIntervalMs: 50,
  });
  await session.init();
  const finalSt = await session.pollUntilDone();
  assert.equal(finalSt.status, "error");
  assert.equal(finalSt.error, "untrusted_redirect_host");
  assert.equal(contactedHosts.includes("evil.example.com"), false);
  assert.equal(existsSync(join(dir, "private", "creds.json")), false);
});

test("QrLoginSession handles expired and cancelled polling statuses cleanly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-qr-exp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const makeMock = (pollStatus) => async (url) => {
    if (url.includes("/accounts/page/login")) return makeMockResponse({ status: 200 });
    if (url.includes("/accounts/qrlogin/init")) {
      return makeMockResponse({
        status: 200,
        json: { code: 0, data: { next_step: "qr_login_polling", step_info: { status: 0, token: "tok_x" } } },
      });
    }
    return makeMockResponse({
      status: 200,
      json: { code: 0, data: { next_step: "qr_login_polling", step_info: { status: pollStatus } } },
    });
  };

  const sExp = new QrLoginSession({ pluginHome: dir, fetchFn: makeMock(5), pollIntervalMs: 50 });
  await sExp.init();
  assert.equal((await sExp.pollUntilDone()).status, "expired");

  const sCan = new QrLoginSession({ pluginHome: dir, fetchFn: makeMock(3), pollIntervalMs: 50 });
  await sCan.init();
  assert.equal((await sCan.pollUntilDone()).status, "cancelled");
});

test("ObservedChatsStore persists bounded privacy-safe chat IDs with 0600 permissions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-channel-chats-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const file = join(dir, "observed-chats.json");
  const store = new ObservedChatsStore(file, { maxEntries: 2, flushDelayMs: 10 });
  store.record("7001", { isOwner: false, ts: 1000 });
  store.record("7002", { isOwner: true, ts: 2000 });
  store.record("7003", { isOwner: false, ts: 3000 });
  store.record("7002", { isOwner: false, ts: 4000 });
  await store.flush();

  assert.equal(statSync(file).mode & 0o777, 0o600);
  const loaded = await readObservedChatsFile(file, 10);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].chatId, "7002");
  assert.equal(loaded[0].messageCount, 2);
  assert.equal(loaded[0].hasOwnerMessage, true);
  assert.equal(loaded[1].chatId, "7003");
});
