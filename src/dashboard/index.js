/**
 * Zero-dependency Dashboard UI for Botmux User Channel plugin.
 *
 * Uses only host-injected Botmux Dashboard APIs (`api.react`, `api.getSettings`,
 * `api.saveSettings`, `api.serviceFetch`, `api.listBots`, `api.startService`,
 * `api.restartService`, `api.stopService`).
 * Never reads or displays credential cookie/token values.
 */
// Keep keys on the editable rows, not on their changing names or positions.
// The host serializes settings as JSON, so these UI-only keys are never saved.
const DRAFT_ROW_KEY = Symbol("draftRowKey");
const DRAFT_AGENT_KEY = Symbol("draftAgentKey");
const OWNER_KEYWORD_OPTION = "本人 @自己时免关键词";

const TRIGGER_TYPES = new Map([
  ["command", {
    label: "指令前缀",
    help: "消息以设定的指令开头才触发。例如触发值填 /coder，发送「/coder 帮我总结」；/coderx 不匹配。不需要 @；私聊和群聊均可，受触发范围和白名单限制。",
  }],
  ["mention", {
    label: "@我",
    help: "群聊（含话题群）和私聊均可。按飞书的提及信息判断 @我，也接受推送里的「提及我」（atMe）标记，因此界面没显示 @ 时也可能触发。受触发范围和白名单限制；只想在指定群启用时，请填写会话白名单。",
  }],
  ["dm_mention", {
    label: "仅一对一私聊 @我",
    help: "仅一对一私聊生效，包括自己给自己发消息；群聊、手打 @名字和未提及的私聊不触发。关键词留空时，真实 @ 当前登录账号即可；填写后，同一条消息须真实 @ 我且正文包含关键词（区分大小写，@ 显示名不算）。白名单可留空；只把触发消息交给 Agent。",
  }],
  ["keyword", {
    label: "关键词",
    help: "消息正文包含设定的关键词就能触发，区分大小写。例如触发值填「待跟进」，正文含「待跟进」即可。不需要 @；私聊和群聊均可，受触发范围和白名单限制。",
  }],
  ["mention_keyword", {
    label: "@我 + 关键词",
    help: `默认要求同一条消息真实 @ 当前登录账号，且正文包含所填关键词（区分大小写）。开启「${OWNER_KEYWORD_OPTION}」后，仅当前登录账号本人发的真实 @ 可省略关键词。手打 @名字、仅有提及标记或没有 @ 都不触发。支持私聊和群聊（含话题群）；仍受触发范围和白名单限制，只把触发消息交给 Agent。`,
  }],
]);

const ACTIVITY_STATUS = new Map([
  ["queued", ["排队中", "#f4f4f5", "#52525b"]],
  ["running", ["处理中", "#dbeafe", "#1e40af"]],
  ["replied", ["回写成功", "#dcfce7", "#166534"]],
  ["failed", ["处理失败", "#fee2e2", "#991b1b"]],
]);
const CHAT_TYPE_LABEL = new Map([["p2p", "私聊"], ["group", "群聊"], ["topic_group", "话题群"]]);
const FAILURE_LABEL = new Map([
  ["agent_missing", "未配置 Agent"],
  ["agent_start_timeout", "启动 Agent 超时"],
  ["agent_start_failed", "无法启动 Agent"],
  ["agent_accept_invalid", "BotMux 未确认接收任务"],
  ["agent_turn_failed", "Agent 执行失败"],
  ["agent_turn_interrupted", "Agent 执行被中断"],
  ["agent_turn_not_found", "未找到 Agent 任务"],
  ["agent_timeout", "等待 Agent 回复超时"],
  ["agent_no_response", "Agent 未返回正文"],
  ["agent_exception", "调用 Agent 时出错"],
  ["gateway_http", "飞书网关 HTTP"],
  ["gateway_rejected", "飞书拒绝回写，网关状态码"],
  ["gateway_timeout", "等待飞书回写结果超时"],
  ["writeback_error", "未能确认飞书回写成功"],
]);

function describeActivityFailure(error) {
  if (!error) return "";
  const phase = error.stage === "agent" ? "Agent" : error.stage === "edit" ? "原地改写" : "发送消息";
  const label = FAILURE_LABEL.get(error.code) || "处理失败";
  return `${phase}：${label}${Number.isInteger(error.status) ? ` ${error.status}` : ""}`;
}

function renderActivityRow(React, record, badge) {
  const h = React.createElement;
  const [label, background, color] = ACTIVITY_STATUS.get(record.status) || ["未知", "#f4f4f5", "#52525b"];
  const chatType = CHAT_TYPE_LABEL.get(record.chatType) || "会话";
  const chat = `${chatType} ID：${record.chatId || "未知"}`;
  const time = new Date(record.matchedAt).toLocaleString();
  const failure = describeActivityFailure(record.error);
  const elapsed = (record.finishedAt - record.matchedAt) / 1_000;
  const duration = Number.isFinite(elapsed) && elapsed >= 0 ? ` · 耗时 ${elapsed.toFixed(1)} 秒` : "";
  const preview = (title, text) =>
    h("div", { style: { marginTop: "6px" } },
      h("strong", null, title),
      h("div", { style: { background: "#f4f4f5", borderRadius: "6px", padding: "6px 8px", whiteSpace: "pre-wrap" } }, text)
    );
  return h(
    "li",
    { key: record.id, style: { padding: "8px 0", borderTop: "1px solid #e4e4e7", overflowWrap: "anywhere" } },
    h(
      "details",
      null,
      h(
        "summary",
        { style: { cursor: "pointer", fontSize: "13px" } },
        h("span", { style: badge(background, color) }, label),
        " ",
        h("strong", null, `规则：${record.rule}`),
        ` · ${chat} · ${time}`,
        failure ? h("span", { style: { color: "#991b1b" } }, ` · ${failure}`) : null
      ),
      h(
        "div",
        { style: { margin: "8px 0 0 12px", fontSize: "12px" } },
        `Agent：${record.agent} · ${record.mode === "edit" ? "原地改写" : "发送新消息"}${duration}`,
        h("div", null, [
          record.messageId && `触发消息 ID：${record.messageId}`,
          record.rootId && `话题消息 ID：${record.rootId}`,
          record.replyMessageId && `回写消息 ID：${record.replyMessageId}`,
        ].filter(Boolean).join(" · ")),
        preview("触发消息", record.messagePreview || "无正文预览"),
        typeof record.replyPreview === "string"
          ? preview(record.status === "failed" ? "已回写的占位消息" : "实际回写正文", record.replyPreview)
          : null
      )
    )
  );
}

function toEditableSettings(settings) {
  const editableRows = (rows) => Array.isArray(rows)
    ? rows.map((row, index) => ({ ...row, [DRAFT_ROW_KEY]: `loaded-${index}` }))
    : [];
  const agents = editableRows(settings?.agents);
  const keyByName = new Map(agents.map((agent) => [agent.name, agent[DRAFT_ROW_KEY]]));
  const rules = editableRows(settings?.rules).map((rule) => ({
    ...rule,
    [DRAFT_AGENT_KEY]: keyByName.get(rule.agent),
  }));
  return { ...settings, agents, rules };
}

export default function UserChannelSettings({ api }) {
  const React = api.react;
  const { useState, useEffect, useCallback, useRef } = React;

  const [state, setState] = useState(null);
  const [liveStatus, setLiveStatus] = useState(null);
  const [serviceOnline, setServiceOnline] = useState(null);
  const [activity, setActivity] = useState(null);
  const [activityFilter, setActivityFilter] = useState("all");
  const [bots, setBots] = useState([]);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [note, setNote] = useState("");
  const [rejected, setRejected] = useState([]);
  const [busy, setBusy] = useState(false);

  // Inline dry-run tester state
  const [testText, setTestText] = useState("/coder 帮我总结上面讨论的结论");
  const [testChat, setTestChat] = useState("");
  const [testChatType, setTestChatType] = useState("");
  const [testSenderRole, setTestSenderRole] = useState("");
  const [testAtMe, setTestAtMe] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const mountedRef = useRef(true);
  const nextDraftRow = useRef(0);
  const liveRefreshId = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const callService = useCallback(
    async (path, init = {}) => {
      if (typeof api.serviceFetch !== "function") {
        throw new Error("当前 Botmux 版本不支持插件服务代理（需 >= 3.59.38）");
      }
      const res = await api.serviceFetch(path, init);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.error || `HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      return data;
    },
    [api]
  );

  const refreshLiveStatus = useCallback(async () => {
    const requestId = ++liveRefreshId.current;
    const isCurrent = () => mountedRef.current && requestId === liveRefreshId.current;
    if (typeof api.serviceFetch !== "function") {
      setServiceOnline(false);
      setActivity(null);
      return null;
    }
    try {
      const data = await callService("/status");
      if (!isCurrent()) return null;
      setLiveStatus(data);
      setServiceOnline(true);
      // Browsing telemetry must not block login or service controls.
      void callService("/activity", { cache: "no-store" })
        .then((result) => {
          if (isCurrent()) setActivity({ records: Array.isArray(result?.records) ? result.records : [] });
        })
        .catch((err) => {
          if (isCurrent()) setActivity({ error: err.status === 404
            ? "当前后台服务版本不支持处理记录，请升级 User Channel。"
            : "暂时无法加载处理记录，请点击「刷新」重试。" });
        });
      return data;
    } catch {
      if (!isCurrent()) return null;
      setServiceOnline(false);
      setLiveStatus(null);
      setActivity(null);
      return null;
    }
  }, [api, callService]);

  const loadSettings = useCallback(async () => {
    const value = await api.getSettings();
    if (!mountedRef.current) return null;
    setState(toEditableSettings(value));
    return value;
  }, [api]);

  useEffect(() => {
    loadSettings().catch((e) => setError(String(e?.message || e)));
    refreshLiveStatus().catch(() => {});
    if (typeof api.listBots === "function") {
      api
        .listBots()
        .then((list) => {
          if (mountedRef.current && Array.isArray(list)) setBots(list);
        })
        .catch(() => {});
    }
  }, [api, loadSettings, refreshLiveStatus]);

  // Poll faster during active QR login, gently otherwise
  const loginStatus = liveStatus?.login?.status || "idle";
  const loginActive = ["waiting", "scanned", "choose_tenant", "exchanging"].includes(loginStatus);

  useEffect(() => {
    const intervalMs = loginActive ? 1500 : 6000;
    const timer = setInterval(() => {
      refreshLiveStatus()
        .then((data) => {
          if (data?.login?.status === "confirmed") {
            loadSettings().catch(() => {});
          }
        })
        .catch(() => {});
    }, intervalMs);
    return () => clearInterval(timer);
  }, [loginActive, refreshLiveStatus, loadSettings]);

  const waitForServiceUp = async () => {
    for (let i = 0; i < 12; i += 1) {
      const data = await refreshLiveStatus();
      if (data) return data;
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  };

  const handleServiceAction = async (kind) => {
    setBusy(true);
    setActionError("");
    try {
      if (kind === "start" && typeof api.startService === "function") {
        await api.startService();
        await waitForServiceUp();
        setNote("后台服务已启动");
      } else if (kind === "restart" && typeof api.restartService === "function") {
        await api.restartService();
        await waitForServiceUp();
        setNote("后台服务已重启");
      } else if (kind === "stop" && typeof api.stopService === "function") {
        await api.stopService();
        await refreshLiveStatus();
        setNote("后台服务已停止");
      }
    } catch (e) {
      setActionError("服务操作失败：" + String(e?.message || e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const startQrLogin = async () => {
    setBusy(true);
    setActionError("");
    try {
      if (!serviceOnline) {
        if (typeof api.startService === "function") {
          setNote("正在启动后台服务…");
          await api.startService();
          const up = await waitForServiceUp();
          if (!up) {
            throw new Error("后台服务启动超时，请稍后重试或使用 CLI `botmux user-channel:login`");
          }
        } else {
          throw new Error("后台服务未运行，请先启动服务");
        }
      }
      const region = state?.region || "feishu";
      await callService("/login/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ region }),
      });
      await refreshLiveStatus();
      setNote("二维码已生成，请使用手机 App 扫码");
    } catch (e) {
      setActionError("生成登录二维码失败：" + String(e?.message || e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const selectTenant = async (userId) => {
    setBusy(true);
    setActionError("");
    try {
      await callService("/login/select-tenant", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      await refreshLiveStatus();
    } catch (e) {
      setActionError("选择组织失败：" + String(e?.message || e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const cancelQrLogin = async () => {
    setBusy(true);
    setActionError("");
    try {
      await callService("/login/cancel", { method: "POST" });
      await refreshLiveStatus();
    } catch (e) {
      setActionError("取消登录失败：" + String(e?.message || e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    setActionError("");
    try {
      await callService("/logout", { method: "POST" });
      await Promise.all([refreshLiveStatus(), loadSettings()]);
      setNote("已退出登录并清除私有凭据");
    } catch (e) {
      setActionError("退出登录失败：" + String(e?.message || e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const runDryTest = async () => {
    setActionError("");
    try {
      const data = await callService("/test-match", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: testText,
          chat: testChat.trim(),
          chatType: testChatType,
          senderRole: testSenderRole,
          atMe: testAtMe,
        }),
      });
      setTestResult(data);
    } catch (e) {
      setActionError("规则测试失败：" + String(e?.message || e));
    }
  };

  const update = (key, val) => setState((prev) => Object.assign({}, prev, { [key]: val }));
  const agents = Array.isArray(state?.agents) ? state.agents : [];
  const rules = Array.isArray(state?.rules) ? state.rules : [];
  const agentsByKey = new Map(agents.map((agent) => [agent[DRAFT_ROW_KEY], agent]));

  const updateAgent = (idx, patch) => {
    setState((prev) => {
      const list = Array.isArray(prev?.agents) ? prev.agents.slice() : [];
      list[idx] = Object.assign({}, list[idx], patch);
      return Object.assign({}, prev, { agents: list });
    });
  };

  const addAgent = () => {
    const rowKey = `new-${nextDraftRow.current++}`;
    setState((prev) => {
      const list = Array.isArray(prev?.agents) ? prev.agents.slice() : [];
      let num = list.length + 1;
      let name = num === 1 ? "coder" : `agent_${num}`;
      const names = new Set(list.map((agent) => agent.name?.trim()));
      while (names.has(name)) name = `agent_${++num}`;
      const defaultBotId = bots[0]?.id || "";
      list.push({
        [DRAFT_ROW_KEY]: rowKey,
        name,
        bot_id: defaultBotId,
        working_dir: "",
        model: "",
        reasoning_effort: "",
        timeout_seconds: 600,
        badge_reaction: "",
      });
      return Object.assign({}, prev, { agents: list });
    });
  };

  const removeAgent = (idx) => {
    setState((prev) => {
      const list = Array.isArray(prev?.agents) ? prev.agents.slice() : [];
      list.splice(idx, 1);
      return Object.assign({}, prev, { agents: list });
    });
  };

  const updateRule = (idx, patch) => {
    setState((prev) => {
      const list = Array.isArray(prev?.rules) ? prev.rules.slice() : [];
      list[idx] = Object.assign({}, list[idx], patch);
      return Object.assign({}, prev, { rules: list });
    });
  };

  const addRule = () => {
    const rowKey = `new-${nextDraftRow.current++}`;
    setState((prev) => {
      const list = Array.isArray(prev?.rules) ? prev.rules.slice() : [];
      const firstAgent = prev?.agents?.[0];
      const num = list.length + 1;
      list.push({
        [DRAFT_ROW_KEY]: rowKey,
        [DRAFT_AGENT_KEY]: firstAgent?.[DRAFT_ROW_KEY],
        name: num === 1 ? "coder-cmd" : `rule-${num}`,
        trigger_kind: "command",
        trigger_value: num === 1 ? "/coder" : `/agent${num}`,
        scope: "self",
        reply: "send",
        chats: "",
        senders: "",
        description: "",
      });
      return Object.assign({}, prev, { rules: list });
    });
  };

  const removeRule = (idx) => {
    setState((prev) => {
      const list = Array.isArray(prev?.rules) ? prev.rules.slice() : [];
      list.splice(idx, 1);
      return Object.assign({}, prev, { rules: list });
    });
  };

  const appendChatToRule = (ruleIdx, chatId) => {
    setState((prev) => {
      const list = Array.isArray(prev?.rules) ? prev.rules.slice() : [];
      const target = list[ruleIdx];
      if (!target) return prev;
      const existing = String(target.chats || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!existing.includes(chatId)) existing.push(chatId);
      list[ruleIdx] = Object.assign({}, target, { chats: existing.join("\n") });
      return Object.assign({}, prev, { rules: list });
    });
    setNote(`已将群 ${chatId} 加入规则白名单（别忘了点击底部「保存」）`);
  };

  const save = async () => {
    const unbound = rules.find((rule) => !agentsByKey.has(rule[DRAFT_AGENT_KEY]));
    if (unbound) {
      setActionError(`请为规则「${unbound.name || "未命名"}」选择目标 Agent 后再保存。`);
      return;
    }
    if (rules.some((r) => r.trigger_kind === "mention_keyword" && !String(r.trigger_value || "").trim())) {
      setActionError("请为「@我 + 关键词」规则填写关键词后再保存。");
      return;
    }
    setBusy(true);
    setActionError("");
    try {
      // Bind by row identity while editing; serialize the current alias only at save.
      const next = await api.saveSettings({
        ...state,
        rules: rules.map(({ [DRAFT_AGENT_KEY]: key, dm_keyword, owner_skips_keyword, ...rule }) => ({
          ...rule,
          agent: agentsByKey.get(key).name,
          ...(rule.trigger_kind === "dm_mention" && dm_keyword !== undefined ? { dm_keyword } : {}),
          ...(rule.trigger_kind === "mention_keyword" && owner_skips_keyword !== undefined ? { owner_skips_keyword } : {}),
        })),
      });
      const rej = Array.isArray(next?.rejected) ? next.rejected : [];
      if (next?.saved === false) {
        setRejected([]);
        setNote("");
        setActionError("配置未保存：" + rej.join("；"));
        return;
      }
      setRejected(rej);
      const clean = Object.assign({}, next);
      delete clean.rejected;
      setState(toEditableSettings(clean));
      setNote("已保存 " + new Date().toLocaleTimeString());
      setError("");
      if (serviceOnline) {
        await callService("/reload", { method: "POST" }).catch(() => {});
        await refreshLiveStatus();
      }
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const box = { padding: "16px", fontFamily: "system-ui, sans-serif", maxWidth: "900px" };
  const labelStyle = { display: "block", fontSize: "13px", fontWeight: 600, marginBottom: "4px" };
  const inputStyle = {
    width: "100%",
    boxSizing: "border-box",
    padding: "7px 8px",
    fontFamily: "monospace",
    fontSize: "13px",
  };
  const cardStyle = {
    marginTop: "10px",
    padding: "12px",
    border: "1px solid #d4d4d8",
    borderRadius: "8px",
    background: "#fafafa",
  };
  const panelStyle = {
    marginTop: "12px",
    padding: "14px",
    border: "1px solid #d4d4d8",
    borderRadius: "10px",
    background: "#ffffff",
  };
  const badge = (bg, color) => ({
    display: "inline-block",
    padding: "2px 8px",
    borderRadius: "999px",
    fontSize: "12px",
    fontWeight: 600,
    background: bg,
    color,
  });
  const btn = { padding: "6px 12px", borderRadius: "6px", cursor: "pointer", fontSize: "13px" };
  const hint = { fontSize: "12px", color: "#666", marginTop: "4px" };

  if (error) {
    return React.createElement(
      "div",
      { style: box },
      React.createElement("h3", null, "User Channel 设置"),
      React.createElement("p", { style: { color: "#c00" } }, "加载或保存失败：" + error)
    );
  }
  if (!state) {
    return React.createElement("div", { style: box }, "加载中…");
  }

  const creds = liveStatus?.credentials || {
    configured: Boolean(state.credentials_status?.configured),
    valid: Boolean(state.credentials_status?.valid),
    region: state.credentials_status?.region || state.region,
    userId: state.credentials_status?.user_id || "",
    userName: state.credentials_status?.user_name || "",
    tenantName: state.credentials_status?.tenant_name || "",
    loggedInAt: state.credentials_status?.logged_in_at || "",
    reason: state.credentials_status?.reason || null,
  };
  const runtime = liveStatus?.runtime || null;
  const recentActivity = activity?.records || [];
  const visibleActivity = activityFilter === "failed"
    ? recentActivity.filter((record) => record.status === "failed")
    : recentActivity;
  const ruleWarnings = liveStatus?.warnings ?? state.warnings ?? [];
  const login = liveStatus?.login || { status: "idle" };
  const observedChats = Array.isArray(liveStatus?.observedChats) ? liveStatus.observedChats : [];
  const botIdSet = new Set(bots.map((b) => b.id));

  return React.createElement(
    "div",
    { style: box },
    React.createElement("h3", { style: { marginTop: 0 } }, "User Channel（本人身份收发与 Agent 唤醒）"),
    React.createElement(
      "p",
      { style: { color: "#555", fontSize: "13px", marginTop: "4px" } },
      "以你本人的飞书 / Lark 账号实时监听消息流，命中指令（如 /coder）、被 @ 提及或关键词后，自动携带近期上下文唤醒目标 Botmux Bot，并以本人身份发送或原地改写 Markdown 富文本回复。"
    ),

    // 1. Live Service Status & Controls
    React.createElement(
      "div",
      { style: panelStyle },
      React.createElement(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" } },
        React.createElement(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
          React.createElement("strong", { style: { fontSize: "14px" } }, "后台服务状态"),
          serviceOnline
            ? React.createElement("span", { style: badge("#dcfce7", "#166534") }, "服务在线")
            : React.createElement("span", { style: badge("#fee2e2", "#991b1b") }, serviceOnline === null ? "检测中" : "服务未运行"),
          runtime
            ? React.createElement(
                "span",
                {
                  style: badge(
                    runtime.linkState === "up" ? "#dbeafe" : "#f4f4f5",
                    runtime.linkState === "up" ? "#1e40af" : "#52525b"
                  ),
                },
                `状态: ${runtime.state} / 推送链路: ${runtime.linkState}`
              )
            : null
        ),
        React.createElement(
          "div",
          { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
          !serviceOnline
            ? React.createElement(
                "button",
                { type: "button", disabled: busy, onClick: () => handleServiceAction("start"), style: btn },
                "启动服务"
              )
            : React.createElement(
                React.Fragment,
                null,
                React.createElement(
                  "button",
                  { type: "button", disabled: busy, onClick: () => handleServiceAction("restart"), style: btn },
                  "重启"
                ),
                React.createElement(
                  "button",
                  { type: "button", disabled: busy, onClick: () => handleServiceAction("stop"), style: btn },
                  "停止"
                )
              ),
          React.createElement(
            "button",
            { type: "button", disabled: busy, onClick: () => refreshLiveStatus(), style: btn },
            "刷新"
          )
        )
      ),
      runtime?.stats
        ? React.createElement(
            "div",
            { style: { marginTop: "8px", fontSize: "12px", color: "#52525b" } },
            `已监听消息 ${runtime.stats.messagesObserved || 0} 条 · 命中规则 ${runtime.stats.matched || 0} 次 · 成功回复 ${runtime.stats.replied || 0} 次 · 失败 ${runtime.stats.failed || 0} 次`
          )
        : null,
      runtime?.lastError
        ? React.createElement(
            "div",
            { style: { marginTop: "6px", fontSize: "12px", color: "#b91c1c" } },
            "最近错误：" + runtime.lastError
          )
        : null
    ),

    React.createElement(
      "section",
      { "aria-label": "最近处理记录", style: { ...panelStyle, color: "#27272a" } },
      React.createElement(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" } },
        React.createElement("strong", { style: { fontSize: "14px" } }, "最近处理记录"),
        React.createElement(
          "select",
          {
            "aria-label": "处理结果筛选",
            value: activityFilter,
            onChange: (e) => setActivityFilter(e.target.value),
            style: { padding: "4px 8px", fontSize: "12px" },
          },
          React.createElement("option", { value: "all" }, "全部"),
          React.createElement("option", { value: "failed" }, "只看失败")
        )
      ),
      React.createElement(
        "p",
        { style: hint },
        "每次命中一条，最新在前，最多 50 条。展开可看消息预览；只保存在本次监听的内存中，重载或重启后清空。"
      ),
      visibleActivity.length
        ? React.createElement(
            "ul",
            { style: { listStyle: "none", padding: 0, margin: 0, maxHeight: "460px", overflowY: "auto" } },
            visibleActivity.map((record) => renderActivityRow(React, record, badge))
          )
        : React.createElement(
            "p",
            { style: hint },
            activity?.error || (serviceOnline === false ? "后台服务未运行，暂无记录可查看。"
              : !activity ? "正在读取记录…"
                : recentActivity.length ? "最近记录中没有失败。"
                  : "暂无规则命中记录。")
          )
    ),

    // 2. Built-in Feishu / Lark QR Login Panel
    React.createElement(
      "div",
      { style: panelStyle },
      React.createElement(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" } },
        React.createElement(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
          React.createElement("strong", { style: { fontSize: "14px" } }, "飞书 / Lark 账号登录"),
          creds.valid
            ? React.createElement("span", { style: badge("#dcfce7", "#166534") }, "已登录")
            : React.createElement("span", { style: badge("#fef3c7", "#92400e") }, "未登录"),
          creds.valid
            ? React.createElement(
                "span",
                { style: { fontSize: "13px", color: "#27272a" } },
                [
                  creds.userName || "",
                  creds.tenantName ? `@${creds.tenantName}` : "",
                  creds.userId ? `(${creds.userId})` : "",
                  `[${creds.region || state.region}]`,
                ]
                  .filter(Boolean)
                  .join(" ")
              )
            : null
        ),
        React.createElement(
          "div",
          { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
          React.createElement(
            "select",
            {
              value: state.region || "feishu",
              onChange: (e) => update("region", e.target.value),
              style: { padding: "5px 8px", fontSize: "13px" },
            },
            React.createElement("option", { value: "feishu" }, "飞书（feishu.cn）"),
            React.createElement("option", { value: "lark" }, "Lark（larksuite.com）")
          ),
          React.createElement(
            "button",
            { type: "button", disabled: busy, onClick: startQrLogin, style: btn },
            creds.valid ? "重新扫码登录" : "扫码登录"
          ),
          creds.valid && serviceOnline
            ? React.createElement(
                "button",
                {
                  type: "button",
                  disabled: busy,
                  onClick: handleLogout,
                  style: Object.assign({}, btn, { color: "#b91c1c" }),
                },
                "退出登录"
              )
            : null
        )
      ),
      loginActive || login.status === "expired" || login.status === "error"
        ? React.createElement(
            "div",
            { style: Object.assign({}, cardStyle, { textAlign: "center" }) },
            login.qrDataUrl
              ? React.createElement("img", {
                  src: login.qrDataUrl,
                  alt: "Feishu/Lark QR Login",
                  style: {
                    width: "210px",
                    height: "210px",
                    border: "1px solid #e4e4e7",
                    borderRadius: "8px",
                    background: "#fff",
                  },
                })
              : null,
            React.createElement(
              "div",
              { style: { marginTop: "8px", fontSize: "13px", fontWeight: 500 } },
              login.status === "waiting"
                ? `请使用手机 ${login.region === "lark" ? "Lark" : "飞书"} App「扫一扫」扫描二维码`
                : login.status === "scanned"
                  ? `已扫码${login.scannedUser?.name ? `（${login.scannedUser.name}）` : ""}，请在手机端点击确认登录…`
                  : login.status === "choose_tenant"
                    ? "请选择要登录的企业 / 组织："
                    : login.status === "exchanging"
                      ? "正在验证会话并写入 0600 私有凭据…"
                      : login.status === "expired"
                        ? "二维码已过期，请重新点击「扫码登录」"
                        : login.status === "error"
                          ? `登录出错：${login.error || "未知错误"}`
                          : ""
            ),
            login.status === "choose_tenant" && Array.isArray(login.tenants)
              ? React.createElement(
                  "div",
                  { style: { display: "flex", gap: "8px", justifyContent: "center", flexWrap: "wrap", marginTop: "10px" } },
                  login.tenants.map((t) =>
                    React.createElement(
                      "button",
                      {
                        key: t.userId,
                        type: "button",
                        disabled: busy,
                        onClick: () => selectTenant(t.userId),
                        style: btn,
                      },
                      `${t.tenantName || t.tenantId || "默认组织"}${t.userName ? ` (${t.userName})` : ""}`
                    )
                  )
                )
              : null,
            loginActive
              ? React.createElement(
                  "div",
                  { style: { marginTop: "10px" } },
                  React.createElement("button", { type: "button", disabled: busy, onClick: cancelQrLogin, style: btn }, "取消登录")
                )
              : null
          )
        : React.createElement(
            "p",
            { style: hint },
            "扫码成功后会自动将凭据安全保存在插件私有 0600 目录（也可通过 CLI `botmux user-channel:login` 终端扫码，或 `user-channel:creds-set --file` 导入）。"
          )
    ),

    actionError
      ? React.createElement(
          "div",
          { style: { marginTop: "10px", padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", color: "#b91c1c", fontSize: "13px" } },
          actionError
        )
      : null,

    ruleWarnings.map(({ code, message }) => React.createElement(
      "div",
      { key: code, role: "status", style: { marginTop: "10px", padding: "8px 10px", borderRadius: "6px", background: "#fffbeb", color: "#92400e", fontSize: "13px" } },
      message
    )),

    // 3. Core Toggle & Settings
    React.createElement(
      "div",
      { style: panelStyle },
      React.createElement(
        "div",
        { style: { display: "flex", gap: "20px", alignItems: "center", flexWrap: "wrap" } },
        React.createElement(
          "label",
          { style: { fontWeight: 600, fontSize: "14px" } },
          React.createElement("input", {
            type: "checkbox",
            checked: Boolean(state.enabled),
            onChange: (e) => update("enabled", e.target.checked),
          }),
          " 启用 User Channel 实时监听与唤醒"
        )
      ),
      React.createElement(
        "div",
        { style: { display: "grid", gridTemplateColumns: "1fr 1.6fr 0.7fr", gap: "12px", marginTop: "12px" } },
        React.createElement(
          "div",
          null,
          React.createElement("label", { style: labelStyle }, "本人 User ID（可选，默认自动从登录凭据读取）"),
          React.createElement("input", {
            type: "text",
            value: state.owner_id || "",
            placeholder: creds.userId || "留空则自动识别",
            onChange: (e) => update("owner_id", e.target.value),
            style: inputStyle,
          })
        ),
        React.createElement(
          "div",
          null,
          React.createElement("label", { style: labelStyle }, "自定义凭据路径（留空使用内置扫码私有路径）"),
          React.createElement("input", {
            type: "text",
            value: state.credentials_path || "",
            placeholder: state.default_credentials_path || "private/creds.json",
            onChange: (e) => update("credentials_path", e.target.value),
            style: inputStyle,
          })
        ),
        React.createElement(
          "div",
          null,
          React.createElement("label", { style: labelStyle }, "上下文条数（0–50）"),
          React.createElement("input", {
            type: "number",
            min: 0,
            max: 50,
            value: state.context_messages ?? 8,
            onChange: (e) => update("context_messages", Number(e.target.value)),
            style: inputStyle,
          })
        )
      ),
      React.createElement(
        "div",
        { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginTop: "12px" } },
        React.createElement(
          "div",
          null,
          React.createElement("label", { style: labelStyle }, "底部引用尾注（防循环标记）"),
          React.createElement("input", {
            type: "text",
            value: state.quote_footer ?? "",
            placeholder: "🤖 AI Reply",
            onChange: (e) => update("quote_footer", e.target.value),
            style: inputStyle,
          })
        ),
        React.createElement(
          "div",
          null,
          React.createElement("label", { style: labelStyle }, "Edit 模式处理中占位文案（可选）"),
          React.createElement("input", {
            type: "text",
            value: state.edit_progress_text ?? "",
            placeholder: "留空则仅贴 OnIt 表情，不改原消息",
            onChange: (e) => update("edit_progress_text", e.target.value),
            style: inputStyle,
          })
        )
      )
    ),

    // 4. Target Agents (with Botmux Bot dropdown!)
    React.createElement(
      "div",
      { style: panelStyle },
      React.createElement(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
        React.createElement("strong", { style: { fontSize: "14px" } }, "目标 Agents（选择要唤醒的 Botmux Bot）"),
        React.createElement("button", { type: "button", onClick: addAgent, style: btn }, "+ 新增 Agent")
      ),
      React.createElement("p", { style: hint }, "别名支持空格、引号、中文等。修改别名后，已关联的规则保存时会同步更新。"),
      agents.length === 0
        ? React.createElement("p", { style: hint }, "尚未配置 Agent。点击「+ 新增 Agent」并选择你已接入 Botmux 的机器人。")
        : null,
      agents.map((ag, idx) =>
        React.createElement(
          "div",
          { key: ag[DRAFT_ROW_KEY], style: cardStyle },
          React.createElement(
            "div",
            { style: { display: "grid", gridTemplateColumns: "0.9fr 1.6fr 0.8fr auto", gap: "10px", alignItems: "end" } },
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "Agent 别名"),
              React.createElement("input", {
                type: "text",
                value: ag.name || "",
                placeholder: "例如：zhxiqi's cli",
                onChange: (e) => updateAgent(idx, { name: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "目标 Botmux Bot（可下拉选择或手填 cli_...）"),
              bots.length > 0
                ? React.createElement(
                    "div",
                    { style: { display: "flex", gap: "6px" } },
                    React.createElement(
                      "select",
                      {
                        value: botIdSet.has(ag.bot_id) ? ag.bot_id : "",
                        onChange: (e) => {
                          if (e.target.value) updateAgent(idx, { bot_id: e.target.value });
                        },
                        style: Object.assign({}, inputStyle, { flex: 1 }),
                      },
                      React.createElement("option", { value: "" }, "-- 选择已配置 Bot --"),
                      bots.map((b) =>
                        React.createElement("option", { key: b.id, value: b.id }, `${b.name || b.id} (${b.id})`)
                      )
                    ),
                    React.createElement("input", {
                      type: "text",
                      value: ag.bot_id || "",
                      placeholder: "cli_...",
                      onChange: (e) => updateAgent(idx, { bot_id: e.target.value }),
                      style: Object.assign({}, inputStyle, { flex: 1 }),
                    })
                  )
                : React.createElement("input", {
                    type: "text",
                    value: ag.bot_id || "",
                    placeholder: "cli_xxxxxxxxxxxxxxxx",
                    onChange: (e) => updateAgent(idx, { bot_id: e.target.value }),
                    style: inputStyle,
                  })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "超时（秒）"),
              React.createElement("input", {
                type: "number",
                min: 30,
                max: 3600,
                value: ag.timeout_seconds ?? 600,
                onChange: (e) => updateAgent(idx, { timeout_seconds: Number(e.target.value) }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "button",
              { type: "button", onClick: () => removeAgent(idx), style: Object.assign({}, btn, { color: "#b91c1c" }) },
              "删除"
            )
          ),
          React.createElement(
            "div",
            { style: { display: "grid", gridTemplateColumns: "1.4fr 1fr 1fr", gap: "10px", marginTop: "8px" } },
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "工作目录（可选）"),
              React.createElement("input", {
                type: "text",
                value: ag.working_dir || "",
                placeholder: "/path/to/repo",
                onChange: (e) => updateAgent(idx, { working_dir: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "模型覆盖（可选）"),
              React.createElement("input", {
                type: "text",
                value: ag.model || "",
                onChange: (e) => updateAgent(idx, { model: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "徽章表情（可选）"),
              React.createElement("input", {
                type: "text",
                value: ag.badge_reaction || "",
                placeholder: "HAMMER",
                onChange: (e) => updateAgent(idx, { badge_reaction: e.target.value }),
                style: inputStyle,
              })
            )
          )
        )
      )
    ),

    // 5. Ordered Trigger Rules
    React.createElement(
      "div",
      { style: panelStyle },
      React.createElement(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
        React.createElement("strong", { style: { fontSize: "14px" } }, "有序触发规则（按顺序匹配，先命中先执行）"),
        React.createElement("button", { type: "button", onClick: addRule, style: btn }, "+ 新增规则")
      ),
      rules.length === 0
        ? React.createElement("p", { style: hint }, "尚未配置触发规则。建议先添加一条 scope=self 的指令规则（例如 /coder）。")
        : null,
      rules.map((r, idx) =>
        React.createElement(
          "div",
          { key: r[DRAFT_ROW_KEY], style: cardStyle },
          React.createElement(
            "div",
            { style: { display: "grid", gridTemplateColumns: "1fr 1fr 0.9fr 1fr auto", gap: "8px", alignItems: "end" } },
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "规则名"),
              React.createElement("input", {
                type: "text",
                value: r.name || "",
                onChange: (e) => updateRule(idx, { name: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "目标 Agent"),
              React.createElement(
                "select",
                {
                  "aria-label": "目标 Agent",
                  disabled: agents.length === 0,
                  value: agentsByKey.has(r[DRAFT_AGENT_KEY]) ? r[DRAFT_AGENT_KEY] : "",
                  onChange: (e) => updateRule(idx, { [DRAFT_AGENT_KEY]: e.target.value }),
                  style: inputStyle,
                },
                React.createElement("option", { value: "" }, agents.length ? "-- 选择 Agent --" : "-- 请先新增 Agent --"),
                agents.map((agent) =>
                  React.createElement("option", { key: agent[DRAFT_ROW_KEY], value: agent[DRAFT_ROW_KEY] }, agent.name || "（未命名）")
                )
              )
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "触发类型"),
              React.createElement(
                "select",
                {
                  value: r.trigger_kind || "command",
                  onChange: (e) => {
                    const kind = e.target.value;
                    const scope = kind === "dm_mention" ? "any" : r.trigger_kind === "dm_mention" ? "self" : r.scope;
                    const reply = kind === "dm_mention" ? "send" : r.reply;
                    const resetValue = kind !== r.trigger_kind
                      && (kind === "mention_keyword" || r.trigger_kind === "mention_keyword");
                    updateRule(idx, { trigger_kind: kind, scope, reply, ...(resetValue ? { trigger_value: "" } : {}) });
                  },
                  style: inputStyle,
                },
                Array.from(TRIGGER_TYPES, ([kind, { label }]) =>
                  React.createElement("option", { key: kind, value: kind }, `${kind}（${label}）`)
                )
              )
            ),
            r.trigger_kind === "dm_mention"
              ? React.createElement(
                  "div",
                  null,
                  React.createElement("label", { style: labelStyle }, "关键词（可选）"),
                  React.createElement("input", {
                    type: "text",
                    "aria-label": "关键词（可选）",
                    value: typeof r.dm_keyword === "string" ? r.dm_keyword : "",
                    placeholder: "留空则只需 @我",
                    onChange: (e) => updateRule(idx, { dm_keyword: e.target.value }),
                    style: inputStyle,
                  })
                )
              : React.createElement(
                  "div",
                  null,
                  React.createElement("label", { style: labelStyle }, r.trigger_kind === "mention_keyword" ? "关键词" : "触发值"),
                  React.createElement("input", {
                    type: "text",
                    disabled: r.trigger_kind === "mention",
                    value: r.trigger_kind === "mention" ? "me" : r.trigger_value || "",
                    placeholder: r.trigger_kind === "mention_keyword" ? "例如：待跟进" : "/coder",
                    onChange: (e) => updateRule(idx, { trigger_value: e.target.value }),
                    style: inputStyle,
                  })
                ),
            React.createElement(
              "button",
              { type: "button", onClick: () => removeRule(idx), style: Object.assign({}, btn, { color: "#b91c1c" }) },
              "删除"
            )
          ),
          React.createElement(
            "div",
            { style: { display: "grid", gridTemplateColumns: "0.8fr 0.8fr 1fr 1fr", gap: "8px", marginTop: "8px" } },
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "触发范围"),
              React.createElement(
                "select",
                {
                  disabled: r.trigger_kind === "dm_mention",
                  value: r.scope || "self",
                  onChange: (e) => updateRule(idx, { scope: e.target.value }),
                  style: inputStyle,
                },
                React.createElement("option", { value: "self" }, "self（仅本人）"),
                React.createElement("option", { value: "any" }, "any（含他人）")
              )
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "回写方式"),
              React.createElement(
                "select",
                {
                  disabled: r.trigger_kind === "dm_mention",
                  value: r.reply || "send",
                  onChange: (e) => updateRule(idx, { reply: e.target.value }),
                  style: inputStyle,
                },
                React.createElement("option", { value: "send" }, "send（发新消息）"),
                React.createElement("option", { value: "edit" }, "edit（原地改写）")
              )
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, r.trigger_kind === "dm_mention"
                ? "私聊会话白名单（可选，留空不限）"
                : "会话白名单（群或私聊的数字 ID）"),
              React.createElement("textarea", {
                rows: 1,
                spellCheck: false,
                value: r.chats || "",
                onChange: (e) => updateRule(idx, { chats: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "发送人白名单（每行一个 ID）"),
              React.createElement("textarea", {
                rows: 1,
                spellCheck: false,
                value: r.senders || "",
                onChange: (e) => updateRule(idx, { senders: e.target.value }),
                style: inputStyle,
              })
            )
          ),
          r.trigger_kind === "mention_keyword"
            ? React.createElement(
                "label",
                { style: { display: "block", marginTop: "8px", fontSize: "13px", color: "#27272a" } },
                React.createElement("input", {
                  type: "checkbox",
                  "aria-label": OWNER_KEYWORD_OPTION,
                  checked: r.owner_skips_keyword === true,
                  onChange: (e) => updateRule(idx, { owner_skips_keyword: e.target.checked }),
                }),
                ` ${OWNER_KEYWORD_OPTION}（默认关闭）`
              )
            : null,
          React.createElement(
            "p",
            { style: hint },
            TRIGGER_TYPES.get(r.trigger_kind || "command")?.help
          )
        )
      )
    ),

    // 6. Recently Observed Chats Helper
    observedChats.length > 0
      ? React.createElement(
          "section",
          { "aria-label": "最近活跃会话", style: { ...panelStyle, color: "#27272a" } },
          React.createElement("strong", { style: { fontSize: "14px" } }, "最近活跃会话（一键填入会话白名单）"),
          React.createElement(
            "p",
            { style: hint },
            "用当前登录账号只读查询群名，查不到时保留会话 ID。点击「+ 白名单」将 ID 填入第一条规则，保存后生效。"
          ),
          React.createElement(
            "div",
            { style: { display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "8px" } },
            observedChats.slice(0, 12).map((c) =>
              React.createElement(
                "div",
                {
                  key: c.chatId,
                  style: {
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "8px",
                    padding: "6px 8px",
                    maxWidth: "100%",
                    minWidth: 0,
                    border: "1px solid #d4d4d8",
                    borderRadius: "6px",
                    fontSize: "12px",
                    background: "#fafafa",
                  },
                },
                React.createElement(
                  "div",
                  { style: { minWidth: 0, overflowWrap: "anywhere" } },
                  React.createElement("strong", null, c.chatName || (
                    c.chatType === "group" || c.chatType === "topic_group" ? "群名暂未获取" : CHAT_TYPE_LABEL.get(c.chatType) || "类型未知"
                  )),
                  React.createElement(
                    "div",
                    { style: { marginTop: "2px", color: "#52525b" } },
                    `${CHAT_TYPE_LABEL.get(c.chatType) || "会话"} · `,
                    React.createElement("code", null, c.chatId),
                    ` · ${c.messageCount} 条`
                  )
                ),
                rules.length > 0
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        onClick: () => appendChatToRule(0, c.chatId),
                        style: { flexShrink: 0, fontSize: "11px", padding: "2px 6px", cursor: "pointer" },
                      },
                      "+ 白名单"
                    )
                  : null
              )
            )
          )
        )
      : null,

    // 7. Inline Dry-Run Rule Tester
    serviceOnline
      ? React.createElement(
          "div",
          { style: panelStyle },
          React.createElement("strong", { style: { fontSize: "14px" } }, "规则离线试跑（不发消息、不唤醒 Agent）"),
          React.createElement(
            "div",
            { style: { display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "8px", alignItems: "center" } },
            React.createElement("input", {
              type: "text",
              value: testText,
              placeholder: "/coder 帮我查一下…",
              onChange: (e) => setTestText(e.target.value),
              style: inputStyle,
            }),
            React.createElement("input", {
              type: "text",
              value: testChat,
              placeholder: "可选：数字会话 ID",
              onChange: (e) => setTestChat(e.target.value),
              style: inputStyle,
            }),
            React.createElement(
              "select",
              {
                "aria-label": "模拟会话类型",
                value: testChatType,
                onChange: (e) => setTestChatType(e.target.value),
                style: inputStyle,
              },
              React.createElement("option", { value: "" }, "会话类型未知"),
              React.createElement("option", { value: "p2p" }, "模拟一对一私聊"),
              React.createElement("option", { value: "group" }, "模拟群聊"),
              React.createElement("option", { value: "topic_group" }, "模拟话题群")
            ),
            React.createElement(
              "select",
              {
                "aria-label": "模拟发送人",
                value: testSenderRole,
                onChange: (e) => setTestSenderRole(e.target.value),
                style: inputStyle,
              },
              React.createElement("option", { value: "" }, "默认发送人"),
              React.createElement("option", { value: "login_owner" }, "当前登录账号本人"),
              React.createElement("option", { value: "peer" }, "他人")
            ),
            React.createElement(
              "label",
              { style: { fontSize: "12px", whiteSpace: "nowrap" } },
              React.createElement("input", {
                type: "checkbox",
                checked: testAtMe,
                onChange: (e) => setTestAtMe(e.target.checked),
              }),
              " 模拟真实 @我"
            ),
            React.createElement("button", { type: "button", onClick: runDryTest, style: btn }, "测试匹配")
          ),
          testResult
            ? React.createElement(
                "div",
                {
                  style: {
                    marginTop: "8px",
                    fontSize: "12px",
                    fontFamily: "monospace",
                    color: testResult.matched ? "#166534" : "#71717a",
                  },
                },
                testResult.matched
                  ? `命中规则 ${testResult.plan.rule} -> agent=${testResult.plan.agent} (reply=${testResult.plan.reply}) | prompt="${testResult.plan.prompt}"`
                  : `未命中任何已保存规则。${testResult.warnings?.[0]?.message || "修改规则后需先点「保存」。"}`
              )
            : null
        )
      : null,

    rejected.length
      ? React.createElement(
          "div",
          { style: { marginTop: "10px", color: "#b45309", fontSize: "12px" } },
          "以下无效项已忽略：" + rejected.join("；")
        )
      : null,
    React.createElement(
      "div",
      { style: { marginTop: "14px", display: "flex", alignItems: "center", gap: "12px" } },
      React.createElement(
        "button",
        {
          type: "button",
          disabled: busy,
          onClick: save,
          style: Object.assign({}, btn, { fontWeight: 600 }),
        },
        "保存配置"
      ),
      note ? React.createElement("span", { style: { color: "#15803d", fontSize: "13px" } }, note) : null
    )
  );
}
