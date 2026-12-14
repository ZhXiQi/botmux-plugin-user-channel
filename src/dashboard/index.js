/**
 * Zero-dependency Dashboard Settings UI for Botmux User Channel plugin.
 *
 * Uses only host-injected `api.react`, `api.getSettings()`, and `api.saveSettings()`.
 * Never reads or displays credential cookie contents.
 */
export default function UserChannelSettings({ api }) {
  const React = api.react;
  const { useState, useEffect } = React;
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [rejected, setRejected] = useState([]);

  useEffect(() => {
    api
      .getSettings()
      .then((value) => setState(value || {}))
      .catch((e) => setError(String(e && e.message ? e.message : e)));
  }, []);

  const update = (key, val) => setState((prev) => Object.assign({}, prev, { [key]: val }));
  const agents = Array.isArray(state?.agents) ? state.agents : [];
  const rules = Array.isArray(state?.rules) ? state.rules : [];

  const updateAgent = (idx, patch) => {
    setState((prev) => {
      const list = Array.isArray(prev?.agents) ? prev.agents.slice() : [];
      list[idx] = Object.assign({}, list[idx], patch);
      return Object.assign({}, prev, { agents: list });
    });
  };

  const addAgent = () => {
    setState((prev) => {
      const list = Array.isArray(prev?.agents) ? prev.agents.slice() : [];
      const num = list.length + 1;
      list.push({
        name: `agent_${num}`,
        bot_id: "",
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
    setState((prev) => {
      const list = Array.isArray(prev?.rules) ? prev.rules.slice() : [];
      const firstAgent = Array.isArray(prev?.agents) && prev.agents[0]?.name ? prev.agents[0].name : "";
      const num = list.length + 1;
      list.push({
        name: `rule-${num}`,
        agent: firstAgent,
        trigger_kind: "command",
        trigger_value: `/agent${num}`,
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

  const save = async () => {
    try {
      const next = await api.saveSettings(state);
      const rej = Array.isArray(next?.rejected) ? next.rejected : [];
      setRejected(rej);
      const clean = Object.assign({}, next);
      delete clean.rejected;
      setState(clean);
      setNote("已保存 " + new Date().toLocaleTimeString());
      setError("");
    } catch (e) {
      setError(String(e && e.message ? e.message : e));
    }
  };

  const box = { padding: "16px", fontFamily: "system-ui, sans-serif", maxWidth: "860px" };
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

  return React.createElement(
    "div",
    { style: box },
    React.createElement("h3", null, "User Channel（本人身份收发与 Agent 唤醒）设置"),
    React.createElement(
      "p",
      { style: { color: "#555", fontSize: "13px" } },
      "以你本人的飞书 / Lark 网页会话实时读取消息流，命中自定义指令（如 /coder）、被 @ 提及或关键词后，自动携带近期群聊上下文唤醒对应 Botmux headless Agent，并以本人身份发送或原地改写 Markdown 富文本回复。"
    ),
    React.createElement(
      "div",
      { style: { display: "flex", gap: "20px", marginTop: "12px", alignItems: "center", flexWrap: "wrap" } },
      React.createElement(
        "label",
        null,
        React.createElement("input", {
          type: "checkbox",
          checked: Boolean(state.enabled),
          onChange: (e) => update("enabled", e.target.checked),
        }),
        " 启用 User Channel 监听"
      ),
      React.createElement(
        "label",
        null,
        "区域：",
        React.createElement(
          "select",
          {
            value: state.region || "feishu",
            onChange: (e) => update("region", e.target.value),
            style: { marginLeft: "6px", padding: "4px 6px" },
          },
          React.createElement("option", { value: "feishu" }, "feishu"),
          React.createElement("option", { value: "lark" }, "lark")
        )
      )
    ),
    React.createElement(
      "div",
      { style: { display: "grid", gridTemplateColumns: "1fr 1.6fr 0.7fr", gap: "12px", marginTop: "12px" } },
      React.createElement(
        "div",
        null,
        React.createElement("label", { style: labelStyle }, "本人 User ID（可选，默认从凭据读取）"),
        React.createElement("input", {
          type: "text",
          value: state.owner_id || "",
          placeholder: "留空则自动使用 creds.json 中的 user_id",
          onChange: (e) => update("owner_id", e.target.value),
          style: inputStyle,
        })
      ),
      React.createElement(
        "div",
        null,
        React.createElement("label", { style: labelStyle }, "凭据文件路径（0600 JSON，留空用默认私有路径）"),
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
    ),
    React.createElement(
      "div",
      { style: { marginTop: "16px", paddingTop: "12px", borderTop: "1px solid #e4e4e7" } },
      React.createElement(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
        React.createElement("strong", { style: { fontSize: "14px" } }, "目标 Agents（Botmux Headless）"),
        React.createElement("button", { type: "button", onClick: addAgent }, "+ 新增 Agent")
      ),
      agents.map((ag, idx) =>
        React.createElement(
          "div",
          { key: `${ag.name || idx}-${idx}`, style: cardStyle },
          React.createElement(
            "div",
            { style: { display: "grid", gridTemplateColumns: "1fr 1.4fr 1fr auto", gap: "10px", alignItems: "end" } },
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "名称"),
              React.createElement("input", {
                type: "text",
                value: ag.name || "",
                placeholder: "coder",
                onChange: (e) => updateAgent(idx, { name: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "目标 Bot App ID"),
              React.createElement("input", {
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
              { type: "button", onClick: () => removeAgent(idx), style: { color: "#b91c1c", padding: "6px 10px" } },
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
    React.createElement(
      "div",
      { style: { marginTop: "16px", paddingTop: "12px", borderTop: "1px solid #e4e4e7" } },
      React.createElement(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
        React.createElement("strong", { style: { fontSize: "14px" } }, "有序触发规则（先命中先执行）"),
        React.createElement("button", { type: "button", onClick: addRule }, "+ 新增规则")
      ),
      rules.map((r, idx) =>
        React.createElement(
          "div",
          { key: `${r.name || idx}-${idx}`, style: cardStyle },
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
              React.createElement("input", {
                type: "text",
                value: r.agent || "",
                onChange: (e) => updateRule(idx, { agent: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "触发类型"),
              React.createElement(
                "select",
                {
                  value: r.trigger_kind || "command",
                  onChange: (e) => updateRule(idx, { trigger_kind: e.target.value }),
                  style: inputStyle,
                },
                React.createElement("option", { value: "command" }, "command"),
                React.createElement("option", { value: "mention" }, "mention"),
                React.createElement("option", { value: "keyword" }, "keyword")
              )
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "触发值"),
              React.createElement("input", {
                type: "text",
                disabled: r.trigger_kind === "mention",
                value: r.trigger_kind === "mention" ? "me" : r.trigger_value || "",
                placeholder: "/coder",
                onChange: (e) => updateRule(idx, { trigger_value: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "button",
              { type: "button", onClick: () => removeRule(idx), style: { color: "#b91c1c", padding: "6px 10px" } },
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
              React.createElement("label", { style: labelStyle }, "群白名单（每行一个数字 ID）"),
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
          )
        )
      )
    ),
    rejected.length
      ? React.createElement(
          "div",
          { style: { marginTop: "10px", color: "#b45309", fontSize: "12px" } },
          "以下无效项已忽略：" + rejected.join("；")
        )
      : null,
    React.createElement(
      "div",
      { style: { marginTop: "14px" } },
      React.createElement("button", { type: "button", onClick: save }, "保存"),
      note ? React.createElement("span", { style: { marginLeft: "12px", color: "#080" } }, note) : null
    ),
    React.createElement(
      "p",
      { style: hint },
      "凭据文件请通过 CLI `botmux user-channel:creds-set --file <path>` 导入至 0600 私有目录；保存配置后后台服务会自动热重载。"
    )
  );
}
