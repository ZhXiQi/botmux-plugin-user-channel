/**
 * Built-in Feishu / Lark Web QR Login flow for Botmux User Channel.
 *
 * Security invariants:
 * - Cookies, flow keys, and QR tokens stay strictly in memory during an active login attempt
 *   and are cleared as soon as login completes, fails, expires, or is cancelled.
 * - Never logs or returns raw cookies, flow keys, or tokens in public status snapshots.
 * - Follows post-login redirects manually (`redirect: "manual"`) with a strict HTTPS region
 *   host allowlist (`*.feishu.cn` or `*.larksuite.com`) so session cookies are never sent to
 *   untrusted third-party origins.
 * - Persists final credentials atomically with `0700` dir / `0600` file via `installCredentialsFile`.
 */
import { DEFAULT_FRONTIER_APP_KEY, USER_AGENT } from "./client.js";
import { installCredentialsFile } from "./config.js";
import { renderQrSvgDataUrl, renderQrTerminal } from "./qr.js";

export const QR_LOGIN_REGIONS = Object.freeze({
  feishu: Object.freeze({
    region: "feishu",
    accountsBase: "https://accounts.feishu.cn",
    messengerUrl: "https://www.feishu.cn/messenger/",
    ticketUrl: "https://login.feishu.cn/suite/passport/frontier_ticket/",
    userUrl: "https://accounts.feishu.cn/accounts/web/user?app_id=1",
    allowedApex: "feishu.cn",
    allowedSuffix: ".feishu.cn",
    webAppId: "12",
  }),
  lark: Object.freeze({
    region: "lark",
    accountsBase: "https://accounts.larksuite.com",
    messengerUrl: "https://www.larksuite.com/messenger/",
    ticketUrl: "https://login.larksuite.com/suite/passport/frontier_ticket/",
    userUrl: "https://accounts.larksuite.com/accounts/web/user?app_id=1",
    allowedApex: "larksuite.com",
    allowedSuffix: ".larksuite.com",
    webAppId: "12",
  }),
});

const STATUS_INIT = 1;
const STATUS_PENDING = 2;
const STATUS_CANCEL = 3;
const STATUS_ERROR = 4;
const STATUS_EXPIRED = 5;

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_POLL_TIMEOUT_MS = 35_000;
const DEFAULT_POLL_INTERVAL_MS = 1_200;
const MAX_REDIRECT_HOPS = 6;

export class QrLoginError extends Error {
  constructor(message) {
    super(message);
    this.name = "QrLoginError";
  }
}

export function normalizeLoginRegion(raw) {
  const key = String(raw || "feishu").trim().toLowerCase();
  return key === "lark" ? "lark" : "feishu";
}

export function isAllowedRegionUrl(rawUrl, regionSpec, { allowLoopback = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (allowLoopback && (host === "127.0.0.1" || host === "localhost") && (u.protocol === "http:" || u.protocol === "https:")) {
    return true;
  }
  if (u.protocol !== "https:") return false;
  return host === regionSpec.allowedApex || host.endsWith(regionSpec.allowedSuffix);
}

class CookieJar {
  constructor() {
    this._map = new Map();
  }

  ingestResponse(resp) {
    const rawList =
      typeof resp?.headers?.getSetCookie === "function"
        ? resp.headers.getSetCookie()
        : resp?.headers?.get?.("set-cookie")
          ? [resp.headers.get("set-cookie")]
          : [];
    for (const line of rawList) {
      this.ingestHeader(line);
    }
  }

  ingestHeader(line) {
    const parts = String(line || "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;
    const eq = parts[0].indexOf("=");
    if (eq <= 0) return;
    const name = parts[0].slice(0, eq).trim();
    const val = parts[0].slice(eq + 1).trim();
    if (!name) return;
    const expired = parts.slice(1).some((attr) => /^max-age\s*=\s*0$/i.test(attr));
    if (expired || val === "" || val === "deleted") {
      this._map.delete(name);
    } else {
      this._map.set(name, val);
    }
  }

  get(name) {
    return this._map.get(name) || "";
  }

  has(name) {
    return this._map.has(name);
  }

  get size() {
    return this._map.size;
  }

  header() {
    return [...this._map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  toObject() {
    return Object.fromEntries(this._map.entries());
  }

  clear() {
    this._map.clear();
  }
}

function combinedSignal(parentSignal, timeoutMs) {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return timeoutSig;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([parentSignal, timeoutSig]);
  }
  return parentSignal;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new QrLoginError("login_cancelled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new QrLoginError("login_cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function extractTenants(stepInfo) {
  const rawList = Array.isArray(stepInfo?.user_list) ? stepInfo.user_list : [];
  const flowType = String(stepInfo?.flow_type || "");
  const all = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || item.is_anonymous) continue;
    const u = item.user && typeof item.user === "object" ? item.user : item;
    const userId = String(u.id || u.user_id || "").trim();
    if (!userId) continue;
    const tenant = u.tenant && typeof u.tenant === "object" ? u.tenant : {};
    const status = String(u.status ?? "").toLowerCase();
    const pending = status === "pending" || status === "not_verified";
    all.push({
      userId,
      userName: String(u.name || u.user_name || "").trim(),
      tenantId: String(tenant.id || u.tenant_id || "").trim(),
      tenantName: String(tenant.name || tenant.tenant_name || tenant.tenant_full_domain || "").trim(),
      flowType,
      itemType: item.type ?? null,
      credentialId: String(u.login_credential_id || "").trim(),
      pending,
    });
  }
  const active = all.filter((t) => !t.pending);
  return active.length > 0 ? active : all;
}

export class QrLoginSession {
  constructor({
    pluginHome,
    region = "feishu",
    regionOverrides = {},
    fetchFn = fetch,
    ttlMs = DEFAULT_TTL_MS,
    pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    allowLoopback = false,
    onStateChange = () => {},
    onConfirmed = () => {},
  }) {
    this.pluginHome = pluginHome;
    this.regionName = normalizeLoginRegion(region);
    this.region = {
      ...QR_LOGIN_REGIONS[this.regionName],
      ...regionOverrides,
    };
    this.fetchFn = fetchFn;
    this.ttlMs = Math.max(10_000, Number(ttlMs) || DEFAULT_TTL_MS);
    this.pollTimeoutMs = Math.max(1_000, Number(pollTimeoutMs) || DEFAULT_POLL_TIMEOUT_MS);
    this.pollIntervalMs = Math.max(50, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
    this.allowLoopback = Boolean(allowLoopback);
    this.onStateChange = onStateChange;
    this.onConfirmed = onConfirmed;

    this._jar = new CookieJar();
    this._flowKey = "";
    this._pageUrl = "";
    this._qrPayload = "";
    this._controller = new AbortController();
    this._tenantWaiter = null;
    this._tenantsRaw = [];
    this._pollPromise = null;

    this.state = {
      status: "idle", // idle | waiting | scanned | choose_tenant | exchanging | confirmed | expired | cancelled | error
      region: this.regionName,
      startedAt: 0,
      expiresAt: 0,
      qrDataUrl: "",
      scannedUser: null,
      tenants: [],
      account: null,
      error: "",
    };
  }

  _setState(patch) {
    this.state = { ...this.state, ...patch };
    try {
      this.onStateChange(this.publicState());
    } catch {
      // Ignore observer errors.
    }
  }

  publicState() {
    return {
      status: this.state.status,
      region: this.state.region,
      startedAt: this.state.startedAt,
      expiresAt: this.state.expiresAt,
      qrDataUrl: this.state.qrDataUrl,
      scannedUser: this.state.scannedUser,
      tenants: this.state.tenants,
      account: this.state.account,
      error: this.state.error || null,
    };
  }

  renderTerminalQr() {
    if (!this._qrPayload) return "";
    return renderQrTerminal(this._qrPayload, { ecLevel: "Q", margin: 2 });
  }

  _passportHeaders(extra = {}) {
    const headers = {
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      origin: this.region.accountsBase,
      referer: this._pageUrl || `${this.region.accountsBase}/accounts/page/login`,
      "x-api-version": "1.0.28",
      "x-app-id": "1",
      "x-device-info": "platform=websdk",
      "x-terminal-type": "2",
      ...extra,
    };
    const csrf = this._jar.get("swp_csrf_token");
    if (csrf) headers["x-csrf-token"] = csrf;
    if (this._flowKey) headers["x-flow-key"] = this._flowKey;
    const cookie = this._jar.header();
    if (cookie) headers.cookie = cookie;
    return headers;
  }

  async _fetchChecked(url, init = {}, timeoutMs = 15_000) {
    if (!isAllowedRegionUrl(url, this.region, { allowLoopback: this.allowLoopback })) {
      throw new QrLoginError("untrusted_login_url");
    }
    const resp = await this.fetchFn(url, {
      ...init,
      redirect: "manual",
      signal: combinedSignal(this._controller.signal, timeoutMs),
    });
    this._jar.ingestResponse(resp);
    return resp;
  }

  async _safeFollowRedirects(startUrl) {
    const trimmed = String(startUrl || "").trim();
    if (!trimmed) return;
    let cur;
    try {
      cur = new URL(trimmed, this.region.accountsBase).toString();
    } catch {
      throw new QrLoginError("untrusted_redirect_host");
    }
    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
      if (!isAllowedRegionUrl(cur, this.region, { allowLoopback: this.allowLoopback })) {
        throw new QrLoginError("untrusted_redirect_host");
      }
      const headers = { "user-agent": USER_AGENT };
      const cookie = this._jar.header();
      if (cookie) headers.cookie = cookie;
      const resp = await this._fetchChecked(cur, { method: "GET", headers }, 15_000);
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers?.get?.("location");
        if (!loc) break;
        cur = new URL(loc, cur).toString();
        continue;
      }
      break;
    }
  }

  async init() {
    const pageUrl = `${this.region.accountsBase}/accounts/page/login?app_id=1&redirect_uri=${encodeURIComponent(
      this.region.messengerUrl
    )}`;
    this._pageUrl = pageUrl;

    // Step 1: Bootstrap initial passport_web_did & CSRF cookies
    const bootResp = await this._fetchChecked(
      pageUrl,
      { method: "GET", headers: { "user-agent": USER_AGENT } },
      15_000
    );
    if (bootResp.status >= 400) {
      throw new QrLoginError(`login_page_http_${bootResp.status}`);
    }

    // Step 2: Initialize QR login session
    const initResp = await this._fetchChecked(
      `${this.region.accountsBase}/accounts/qrlogin/init`,
      {
        method: "POST",
        headers: this._passportHeaders(),
        body: JSON.stringify({ biz_type: null }),
      },
      15_000
    );
    if (!initResp.ok) {
      throw new QrLoginError(`qr_init_http_${initResp.status}`);
    }
    const flowKey = String(initResp.headers?.get?.("x-flow-key") || "").trim();
    if (flowKey) this._flowKey = flowKey;

    const payload = await initResp.json().catch(() => ({}));
    if (Number(payload?.code) !== 0) {
      throw new QrLoginError(`qr_init_code_${payload?.code ?? "unknown"}`);
    }
    const token = String(payload?.data?.step_info?.token || "").trim();
    if (!token) {
      throw new QrLoginError("qr_init_token_missing");
    }

    this._qrPayload = JSON.stringify({ qrlogin: { token } });
    const now = Date.now();
    this._setState({
      status: "waiting",
      startedAt: now,
      expiresAt: now + this.ttlMs,
      qrDataUrl: renderQrSvgDataUrl(this._qrPayload, { ecLevel: "Q", margin: 4, moduleSize: 6 }),
      scannedUser: null,
      tenants: [],
      account: null,
      error: "",
    });
    return this.publicState();
  }

  selectTenant(userId) {
    const id = String(userId || "").trim();
    if (this.state.status !== "choose_tenant" || !this._tenantWaiter) {
      throw new QrLoginError("tenant_selection_not_pending");
    }
    const chosen = this._tenantsRaw.find((t) => t.userId === id);
    if (!chosen) {
      throw new QrLoginError("tenant_not_found");
    }
    const resolve = this._tenantWaiter;
    this._tenantWaiter = null;
    resolve(chosen);
    return { ok: true, userId: chosen.userId, tenantName: chosen.tenantName };
  }

  async _enterAppForTenant(chosen) {
    const isSwitch = chosen.itemType === 4 || chosen.itemType === 5 || chosen.itemType === "Logged" || chosen.itemType === "SessionRelated";
    const endpoint = isSwitch
      ? `${this.region.accountsBase}/accounts/web/switch`
      : `${this.region.accountsBase}/accounts/app`;
    const body = isSwitch
      ? {
          user_id: chosen.userId,
          credential_id: chosen.credentialId,
          redirect_uri: this.region.messengerUrl,
        }
      : {
          user_id: chosen.userId,
          flow_type: chosen.flowType || "",
        };

    const resp = await this._fetchChecked(
      endpoint,
      {
        method: "POST",
        headers: this._passportHeaders(),
        body: JSON.stringify(body),
      },
      15_000
    );
    if (!resp.ok) {
      throw new QrLoginError(`enter_app_http_${resp.status}`);
    }
    const payload = await resp.json().catch(() => ({}));
    if (Number(payload?.code ?? 0) !== 0) {
      throw new QrLoginError(`enter_app_code_${payload?.code}`);
    }
    return {
      data: payload?.data || {},
      hintUserId: chosen.userId,
      hintUserName: chosen.userName,
      hintTenantName: chosen.tenantName,
    };
  }

  async _finalizeCredentials(stepInfo, hints = {}) {
    this._setState({ status: "exchanging", qrDataUrl: "", tenants: [] });

    const localUri = String(stepInfo?.local_login_uri || "").trim();
    const crossUri = String(stepInfo?.cross_login_uri || "").trim();
    const redirectUrl = String(stepInfo?.redirect_url || "").trim();

    if (localUri) {
      await this._safeFollowRedirects(localUri);
    } else if (crossUri) {
      await this._safeFollowRedirects(crossUri);
    } else if (redirectUrl) {
      await this._safeFollowRedirects(redirectUrl);
    }

    if (!this._jar.has("session")) {
      // Best-effort messenger bootstrap if session cookie is issued on redirect
      await this._safeFollowRedirects(this.region.messengerUrl).catch(() => {});
    }

    // Verify session & obtain canonical Frontier device_id
    const localDid = this._jar.get("passport_web_did");
    const ticketUrl = `${this.region.ticketUrl}?${new URLSearchParams({ local_device_id: localDid }).toString()}`;
    const ticketResp = await this._fetchChecked(
      ticketUrl,
      {
        method: "GET",
        headers: {
          "user-agent": USER_AGENT,
          cookie: this._jar.header(),
        },
      },
      15_000
    );
    if (!ticketResp.ok) {
      throw new QrLoginError(`frontier_ticket_http_${ticketResp.status}`);
    }
    const ticketData = await ticketResp.json().catch(() => ({}));
    const ticket = String(ticketData?.ticket || "").trim();
    if (!ticket) {
      throw new QrLoginError("frontier_ticket_missing");
    }
    const deviceId = String(ticketData?.device_id || localDid || "").trim();
    if (!deviceId) {
      throw new QrLoginError("device_id_missing");
    }

    // Best-effort user profile lookup (non-fatal if omitted)
    let userId = String(hints.hintUserId || stepInfo?.user_id || "").trim();
    let userName = String(hints.hintUserName || this.state.scannedUser?.name || "").trim();
    let tenantName = String(hints.hintTenantName || "").trim();

    try {
      const userResp = await this._fetchChecked(
        this.region.userUrl,
        { method: "GET", headers: this._passportHeaders() },
        10_000
      );
      if (userResp.ok) {
        const userJson = await userResp.json().catch(() => ({}));
        const u = userJson?.data?.user || userJson?.user || {};
        if (u.id) userId = String(u.id);
        if (u.name) userName = String(u.name);
        if (u.tenant?.name) tenantName = String(u.tenant.name);
      }
    } catch {
      // Non-fatal: session ticket already proved the cookies work.
    }

    const cookies = this._jar.toObject();
    if (Object.keys(cookies).length === 0) {
      throw new QrLoginError("session_cookies_empty");
    }

    const creds = {
      region: this.regionName,
      cookies,
      device_id: deviceId,
      app_key: DEFAULT_FRONTIER_APP_KEY,
      web_app_id: this.region.webAppId,
      user_id: userId,
      user_name: userName,
      tenant_name: tenantName,
      logged_in_at: new Date().toISOString(),
    };

    await installCredentialsFile(this.pluginHome, creds);
    this._clearSecrets();

    const account = {
      region: this.regionName,
      userId,
      userName,
      tenantName,
    };
    this._setState({
      status: "confirmed",
      qrDataUrl: "",
      tenants: [],
      account,
      error: "",
    });
    await Promise.resolve(this.onConfirmed(account)).catch(() => {});
    return account;
  }

  async _handleStepData(data, hints = {}) {
    const nextStep = String(data?.next_step || "").trim();
    const stepInfo = data?.step_info && typeof data.step_info === "object" ? data.step_info : data || {};

    if (!nextStep || nextStep === "enter_app") {
      await this._finalizeCredentials(stepInfo, hints);
      return true;
    }

    if (nextStep === "enter_app_with_user_id" || nextStep === "do_login") {
      const resp = await this._fetchChecked(
        `${this.region.accountsBase}/accounts/app`,
        {
          method: "POST",
          headers: this._passportHeaders(),
          body: JSON.stringify({
            user_id: stepInfo.user_id || hints.hintUserId || "",
            flow_type: stepInfo.flow_type || "",
          }),
        },
        15_000
      );
      if (!resp.ok) {
        throw new QrLoginError(`enter_app_http_${resp.status}`);
      }
      const payload = await resp.json().catch(() => ({}));
      if (Number(payload?.code ?? 0) !== 0) {
        throw new QrLoginError(`enter_app_code_${payload?.code}`);
      }
      return this._handleStepData(payload?.data || {}, {
        ...hints,
        hintUserId: stepInfo.user_id || hints.hintUserId,
      });
    }

    if (nextStep === "user_list" || nextStep === "switch_user_list") {
      const tenants = extractTenants(stepInfo);
      if (tenants.length === 0) {
        throw new QrLoginError("tenant_list_empty");
      }
      let chosen;
      if (tenants.length === 1) {
        chosen = tenants[0];
      } else {
        this._tenantsRaw = tenants;
        this._setState({
          status: "choose_tenant",
          qrDataUrl: "",
          tenants: tenants.map((t) => ({
            userId: t.userId,
            userName: t.userName,
            tenantId: t.tenantId,
            tenantName: t.tenantName,
          })),
        });
        chosen = await new Promise((resolve, reject) => {
          const remaining = Math.max(5_000, this.state.expiresAt - Date.now());
          const timer = setTimeout(() => {
            this._tenantWaiter = null;
            reject(new QrLoginError("qr_expired"));
          }, remaining);
          const onAbort = () => {
            clearTimeout(timer);
            this._tenantWaiter = null;
            reject(new QrLoginError("login_cancelled"));
          };
          this._controller.signal.addEventListener("abort", onAbort, { once: true });
          this._tenantWaiter = (selected) => {
            clearTimeout(timer);
            this._controller.signal.removeEventListener("abort", onAbort);
            resolve(selected);
          };
        });
      }

      const entered = await this._enterAppForTenant(chosen);
      return this._handleStepData(entered.data, entered);
    }

    throw new QrLoginError(`unsupported_login_step:${nextStep}`);
  }

  pollUntilDone() {
    if (this._pollPromise) return this._pollPromise;
    this._pollPromise = this._pollLoop().finally(() => {
      this._clearSecrets();
    });
    return this._pollPromise;
  }

  async _pollLoop() {
    try {
      while (!this._controller.signal.aborted) {
        if (Date.now() >= this.state.expiresAt) {
          this._setState({ status: "expired", qrDataUrl: "", tenants: [], error: "qr_expired" });
          return this.publicState();
        }

        let resp;
        try {
          resp = await this._fetchChecked(
            `${this.region.accountsBase}/accounts/qrlogin/polling`,
            {
              method: "POST",
              headers: this._passportHeaders(),
              body: JSON.stringify({ biz_type: null }),
            },
            this.pollTimeoutMs
          );
        } catch (err) {
          if (this._controller.signal.aborted) {
            this._setState({ status: "cancelled", qrDataUrl: "", tenants: [], error: "" });
            return this.publicState();
          }
          if (err?.name === "TimeoutError" || err?.name === "AbortError") {
            continue;
          }
          throw err;
        }

        if (resp.status === 504 || resp.status === 408) {
          await sleepAbortable(this.pollIntervalMs, this._controller.signal);
          continue;
        }
        if (resp.status === 400) {
          this._setState({ status: "expired", qrDataUrl: "", tenants: [], error: "qr_token_invalid" });
          return this.publicState();
        }
        if (!resp.ok) {
          throw new QrLoginError(`qr_poll_http_${resp.status}`);
        }

        const payload = await resp.json().catch(() => ({}));
        if (Number(payload?.code) !== 0) {
          throw new QrLoginError(`qr_poll_code_${payload?.code ?? "unknown"}`);
        }
        const data = payload?.data || {};
        if (data.next_step === "qr_login_polling") {
          const info = data.step_info || {};
          const st = Number(info.status);
          if (st === STATUS_INIT) {
            if (this.state.status !== "waiting") {
              this._setState({ status: "waiting" });
            }
          } else if (st === STATUS_PENDING) {
            const name = String(info.user?.name || "").trim();
            this._setState({ status: "scanned", scannedUser: name ? { name } : {} });
          } else if (st === STATUS_CANCEL) {
            this._setState({ status: "cancelled", qrDataUrl: "", tenants: [], error: "user_cancelled" });
            return this.publicState();
          } else if (st === STATUS_EXPIRED) {
            this._setState({ status: "expired", qrDataUrl: "", tenants: [], error: "qr_expired" });
            return this.publicState();
          } else if (st === STATUS_ERROR) {
            this._setState({ status: "error", qrDataUrl: "", tenants: [], error: "qr_poll_error" });
            return this.publicState();
          }
          await sleepAbortable(this.pollIntervalMs, this._controller.signal);
          continue;
        }

        await this._handleStepData(data);
        return this.publicState();
      }

      if (this.state.status !== "confirmed") {
        this._setState({ status: "cancelled", qrDataUrl: "", tenants: [], error: "" });
      }
      return this.publicState();
    } catch (err) {
      if (this._controller.signal.aborted || err?.message === "login_cancelled") {
        this._setState({ status: "cancelled", qrDataUrl: "", tenants: [], error: "" });
        return this.publicState();
      }
      if (err?.message === "qr_expired") {
        this._setState({ status: "expired", qrDataUrl: "", tenants: [], error: "qr_expired" });
        return this.publicState();
      }
      const safeErr = err instanceof QrLoginError ? err.message : `${err?.name || "Error"}:${String(err?.message || err).slice(0, 120)}`;
      this._setState({ status: "error", qrDataUrl: "", tenants: [], error: safeErr });
      return this.publicState();
    }
  }

  _clearSecrets() {
    this._jar.clear();
    this._flowKey = "";
    this._qrPayload = "";
    this._tenantsRaw = [];
  }

  cancel() {
    this._controller.abort();
    this._clearSecrets();
    if (!["confirmed", "expired", "error"].includes(this.state.status)) {
      this._setState({ status: "cancelled", qrDataUrl: "", tenants: [], error: "" });
    }
  }
}

export class QrLoginManager {
  constructor({
    pluginHome,
    fetchFn = fetch,
    regionOverrides = {},
    allowLoopback = false,
    ttlMs = DEFAULT_TTL_MS,
    pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    onConfirmed = () => {},
    logFn = () => {},
  }) {
    this.pluginHome = pluginHome;
    this.fetchFn = fetchFn;
    this.regionOverrides = regionOverrides;
    this.allowLoopback = allowLoopback;
    this.ttlMs = ttlMs;
    this.pollTimeoutMs = pollTimeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.onConfirmed = onConfirmed;
    this.log = logFn;
    this._active = null;
  }

  getState() {
    if (!this._active) {
      return {
        status: "idle",
        region: "feishu",
        startedAt: 0,
        expiresAt: 0,
        qrDataUrl: "",
        scannedUser: null,
        tenants: [],
        account: null,
        error: null,
      };
    }
    return this._active.publicState();
  }

  async start({ region = "feishu" } = {}) {
    if (this._active) {
      this._active.cancel();
      this._active = null;
    }
    const session = new QrLoginSession({
      pluginHome: this.pluginHome,
      region,
      regionOverrides: this.regionOverrides,
      fetchFn: this.fetchFn,
      ttlMs: this.ttlMs,
      pollTimeoutMs: this.pollTimeoutMs,
      pollIntervalMs: this.pollIntervalMs,
      allowLoopback: this.allowLoopback,
      onConfirmed: async (account) => {
        this.log("qr_login_confirmed", { region: account.region, hasUserId: Boolean(account.userId) });
        await Promise.resolve(this.onConfirmed(account)).catch(() => {});
      },
    });
    this._active = session;
    try {
      const state = await session.init();
      this.log("qr_login_started", { region: state.region });
      // Drive background polling loop without blocking HTTP response
      session.pollUntilDone().catch(() => {});
      return state;
    } catch (err) {
      session.cancel();
      if (this._active === session) this._active = null;
      throw err;
    }
  }

  selectTenant(userId) {
    if (!this._active) {
      throw new QrLoginError("no_active_login");
    }
    return this._active.selectTenant(userId);
  }

  cancel() {
    if (this._active) {
      this._active.cancel();
    }
    return this.getState();
  }

  stop() {
    if (this._active) {
      this._active.cancel();
      this._active = null;
    }
  }
}
