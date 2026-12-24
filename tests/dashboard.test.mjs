import test from "node:test";
import assert from "node:assert/strict";
import UserChannelSettings from "../src/dashboard/index.js";
import { getSettings, saveSettings } from "../src/server/settings.js";

// Drive the host-injected React props without depending on a DOM or React package.
async function mountSettings(t, settings, overrides = {}) {
  const slots = [];
  const effects = [];
  let cursor = 0;
  let mounted = false;
  let saved;
  const react = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
    useRef(initial) {
      const i = cursor++;
      return (slots[i] ??= { current: initial });
    },
    useCallback: (fn) => fn,
    useEffect(fn) { if (!mounted) effects.push(fn); },
  };
  const api = {
    react,
    async getSettings() { return settings; },
    async saveSettings(value) {
      saved = JSON.parse(JSON.stringify(value));
      return saved;
    },
    ...overrides,
  };
  const render = () => {
    cursor = 0;
    const tree = UserChannelSettings({ api });
    mounted = true;
    return tree;
  };
  render();
  for (const effect of effects) {
    const cleanup = effect();
    if (typeof cleanup === "function") t.after(cleanup);
  }
  await new Promise((resolve) => setImmediate(resolve));
  return { render, savedSettings: () => saved };
}

function* elements(tree) {
  if (Array.isArray(tree)) {
    for (const child of tree) yield* elements(child);
  } else if (tree?.type) {
    yield tree;
    yield* elements(tree.children);
  }
}

function nameFields(tree, label) {
  return [...elements(tree)].flatMap((row) => {
    if (row.type !== "div" || row.props.key === undefined) return [];
    const field = [...elements(row.children)].find((el) =>
      el.type === "div" && el.children.some((child) => child?.type === "label" && child.children[0] === label)
    );
    return field ? [{ row, input: field.children.find((el) => el?.type === "input") }] : [];
  });
}

function button(tree, text) {
  return [...elements(tree)].find((el) => el.type === "button" && el.children[0] === text);
}

function textContent(tree) {
  if (Array.isArray(tree)) return tree.map(textContent).join("");
  if (tree?.type) return textContent(tree.children);
  return typeof tree === "string" ? tree : "";
}

function activityPanel(tree) {
  return [...elements(tree)].find((el) => el.type === "section" && el.props["aria-label"] === "最近处理记录");
}

function targetAgents(tree) {
  return [...elements(tree)].filter((el) => el.type === "select" && el.props["aria-label"] === "目标 Agent");
}

test("Dashboard keeps an editable row's key stable while typing, adding, or deleting other rows", async (t) => {
  const settings = {
    agents: [{ name: "coder" }, { name: "helper" }],
    rules: [
      { name: "r1", agent: "coder", trigger_kind: "dm_mention" },
      { name: "r2", agent: "helper", trigger_kind: "dm_mention" },
    ],
  };
  const { render, savedSettings } = await mountSettings(t, settings);
  for (const [label, add, finalName] of [
    ["规则名", "+ 新增规则", "owner-dm"],
    ["Agent 别名", "+ 新增 Agent", "owner_helper"],
  ]) {
    const second = nameFields(render(), label)[1];
    const stableKey = second.row.props.key;
    for (const value of ["", "o", "ow", finalName]) {
      nameFields(render(), label)[1].input.props.onChange({ target: { value } });
      const updated = nameFields(render(), label)[1];
      assert.equal(updated.input.props.value, value);
      assert.equal(updated.row.props.key, stableKey, `${label} must not remount while typing`);
    }

    button(render(), add).props.onClick();
    const added = nameFields(render(), label);
    assert.equal(added.length, 3);
    assert.equal(new Set(added.map(({ row }) => row.props.key)).size, 3);

    button(added[0].row, "删除").props.onClick();
    const remaining = nameFields(render(), label);
    assert.deepEqual(remaining.map(({ row }) => row.props.key), [stableKey, added[2].row.props.key]);
    assert.equal(remaining[0].input.props.value, finalName);
  }

  // The newly added rule initially pointed to the deleted Agent.
  const newRuleTarget = targetAgents(render())[1];
  const helper = [...elements(newRuleTarget)].find((el) => el.type === "option" && el.children[0] === "owner_helper");
  newRuleTarget.props.onChange({ target: { value: helper.props.value } });
  await button(render(), "保存配置").props.onClick();
  const saved = savedSettings();
  assert.deepEqual(saved.rules[0], { ...settings.rules[1], name: "owner-dm", agent: "owner_helper" });
  assert.deepEqual(saved.agents[0], { name: "owner_helper" });
});

test("Dashboard keeps rules bound to the same Agent while a special-character alias is edited and saved", async (t) => {
  const botId = "cli_a1b2c3d4e5f60001";
  let config = {
    enabled: true,
    agents: { coder: { botId }, helper: { botId: "cli_a1b2c3d4e5f60002" } },
    rules: [
      { name: "r1", agent: "coder", on: { command: "/coder" } },
      { name: "r2", agent: "helper", on: { dm_mention: "me" }, dmKeyword: "OPS" },
    ],
  };
  const api = {
    settingsPath: "/tmp/user-channel-dashboard-test/settings.json",
    config: { get: () => config, replace: (next) => { config = next; } },
  };
  const original = config;
  const { render } = await mountSettings(t, getSettings(api), {
    async saveSettings(value) { return saveSettings(api, JSON.parse(JSON.stringify(value))); },
  });
  const aliasField = () => nameFields(render(), "Agent 别名")[0];
  const choose = () => targetAgents(render())[0];
  const edit = (value) => aliasField().input.props.onChange({ target: { value } });
  const save = () => button(render(), "保存配置").props.onClick();
  const key = choose().props.value;

  edit("helper ");
  await save();
  assert.strictEqual(config, original, "duplicate alias leaves the original routing untouched");
  assert.match(textContent(render()), /配置未保存：Agent 别名重复/);

  const alias = "zhxiqi's cli";
  for (const name of ["", "z", "zhxiqi'", "zhxiqi's ", ` ${alias} `]) {
    edit(name);
    assert.equal(aliasField().input.props.value, name, "do not trim while typing");
    assert.equal(choose().props.value, key, "rename does not change the selected Agent identity");
  }
  await save();
  assert.equal(config.enabled, true);
  assert.equal(config.agents[alias].botId, botId);
  assert.equal(Object.hasOwn(config.agents, "coder"), false);
  assert.deepEqual(config.rules.map(({ agent, on }) => ({ agent, on })), [
    { agent: alias, on: { command: "/coder" } },
    { agent: "helper", on: { dm_mention: "me" } },
  ]);
  assert.equal(config.rules[1].dmKeyword, "OPS");
  assert.equal(aliasField().input.props.value, alias, "outer spaces are trimmed when saving");
  assert.equal([...elements(choose())].find((el) => el.props.value === choose().props.value && el.type === "option").children[0], alias);
});

test("Dashboard does not silently rebind a rule when a former Agent alias is reused", async (t) => {
  const { render, savedSettings } = await mountSettings(t, {
    agents: [{ name: "coder" }, { name: "helper" }],
    rules: [{ name: "r1", agent: "coder", trigger_kind: "command", trigger_value: "/coder" }],
  });
  button(nameFields(render(), "Agent 别名")[0].row, "删除").props.onClick();
  nameFields(render(), "Agent 别名")[0].input.props.onChange({ target: { value: "coder" } });
  const select = targetAgents(render())[0];
  assert.equal(select.props.value, "", "the replacement has a different row identity");
  await button(render(), "保存配置").props.onClick();
  assert.equal(savedSettings(), undefined);
  assert.match(textContent(render()), /请为规则「r1」选择目标 Agent/);
  const replacement = [...elements(select)].find((el) => el.type === "option" && el.children[0] === "coder");
  select.props.onChange({ target: { value: replacement.props.value } });
  await button(render(), "保存配置").props.onClick();
  assert.equal(savedSettings().rules[0].agent, "coder");
});

test("Dashboard shows the selected trigger's explanation at the bottom of each rule card", async (t) => {
  const { render, savedSettings } = await mountSettings(t, {
    agents: [{ name: "coder" }],
    rules: [
      { name: "r1", agent: "coder", trigger_kind: "command", trigger_value: "/coder" },
      { name: "r2", agent: "coder", trigger_kind: "dm_mention", scope: "any", reply: "send" },
    ],
  });
  const cards = () => nameFields(render(), "规则名").map(({ row }) => row);
  const triggerSelect = () => [...elements(cards()[0])].find((el) =>
    el.type === "select" && [...elements(el.children)].some((option) => option.props.value === "dm_mention")
  );
  const explanation = (card) => {
    const last = card.children.at(-1);
    assert.equal(last?.type, "p", "explanation belongs at the bottom of the card");
    return last.children[0];
  };

  assert.match(explanation(cards()[0]), /\/coder/);
  assert.deepEqual([...elements(triggerSelect().children)].map(({ props }) => props.value),
    ["command", "mention", "dm_mention", "keyword", "mention_keyword"]);
  const otherExplanation = explanation(cards()[1]);
  for (const [kind, expected] of [
    ["mention", /含话题群.*提及我/],
    ["dm_mention", /一对一私聊.*自己给自己.*群聊.*不触发/],
    ["keyword", /关键词.*区分大小写/],
    ["command", /指令开头.*\/coder/],
    ["mention_keyword", /同一条消息.*真实 @.*正文包含.*关键词/],
  ]) {
    triggerSelect().props.onChange({ target: { value: kind } });
    assert.equal(triggerSelect().props.value, kind);
    assert.match(explanation(cards()[0]), expected);
    assert.equal(explanation(cards()[1]), otherExplanation);
  }
  assert.equal(savedSettings(), undefined, "switching types only edits the local draft");

  const keywordInput = () => [...elements(cards()[0])].find((el) =>
    el.type === "input" && el.props.placeholder === "例如：待跟进"
  );
  assert.equal(keywordInput().props.disabled, false);
  assert.equal(keywordInput().props.value, "", "do not reuse the previous trigger's value");
  await button(render(), "保存配置").props.onClick();
  assert.equal(savedSettings(), undefined, "a blank keyword does not save or replace the old rules");
  keywordInput().props.onChange({ target: { value: "待跟进" } });
  await button(render(), "保存配置").props.onClick();
  assert.equal(savedSettings().rules[0].trigger_kind, "mention_keyword");
  assert.equal(savedSettings().rules[0].trigger_value, "待跟进");
  assert.equal(savedSettings().rules[1].trigger_kind, "dm_mention");
});

test("Dashboard exposes an editable optional keyword only on DM rules and saves a blank to clear it", async (t) => {
  const { render, savedSettings } = await mountSettings(t, {
    agents: [{ name: "coder" }],
    rules: [
      { name: "private", agent: "coder", trigger_kind: "dm_mention", trigger_value: "me", scope: "any", reply: "send" },
      { name: "group", agent: "coder", trigger_kind: "mention_keyword", trigger_value: "待跟进" },
    ],
  });
  const fields = () => nameFields(render(), "关键词（可选）");
  const change = (value) => fields()[0].input.props.onChange({ target: { value } });
  const selectKind = (value) => {
    const { row } = nameFields(render(), "规则名")[0];
    const select = [...elements(row)].find((el) =>
      el.type === "select" && [...elements(el.children)].some((option) => option.props.value === "dm_mention")
    );
    select.props.onChange({ target: { value } });
  };
  const save = () => button(render(), "保存配置").props.onClick();

  assert.equal(fields().length, 1);
  const { input, row } = fields()[0];
  assert.equal(input.props.value, "");
  assert.equal(input.props.disabled, undefined);
  assert.match(row.children.at(-1).children[0], /关键词留空.*同一条消息.*正文包含关键词/);
  for (const text of ["报", "报销"]) {
    change(text);
    assert.equal(fields()[0].input.props.value, text);
    assert.equal(fields()[0].row.props.key, row.props.key);
  }
  assert.equal(savedSettings(), undefined);

  selectKind("mention");
  assert.equal(fields().length, 0);
  selectKind("dm_mention");
  assert.equal(fields()[0].input.props.value, "报销");
  await save();
  assert.equal(savedSettings().rules[0].dm_keyword, "报销");
  assert.equal(savedSettings().rules[0].trigger_value, "me");
  assert.equal(Object.hasOwn(savedSettings().rules[1], "dm_keyword"), false);

  change("");
  await save();
  assert.equal(savedSettings().rules[0].dm_keyword, "");

  change("报销");
  selectKind("mention");
  await save();
  assert.equal(savedSettings().rules[0].trigger_kind, "mention");
  assert.equal(Object.hasOwn(savedSettings().rules[0], "dm_keyword"), false);
});

test("Dashboard only offers the owner keyword exception on the combined trigger and saves an explicit checkbox value", async (t) => {
  const { render, savedSettings } = await mountSettings(t, {
    agents: [{ name: "coder" }],
    rules: [
      { name: "group", agent: "coder", trigger_kind: "mention_keyword", trigger_value: "OPS" },
      { name: "private", agent: "coder", trigger_kind: "dm_mention", dm_keyword: "DM" },
    ],
  });
  const boxes = () => [...elements(render())].filter((el) => el.props["aria-label"] === "本人 @自己时免关键词");
  const groupRule = () => nameFields(render(), "规则名")[0].row;
  const keyword = () => [...elements(groupRule())].find((el) => el.props.placeholder === "例如：待跟进");
  const save = () => button(render(), "保存配置").props.onClick();

  assert.equal(boxes().length, 1);
  assert.equal(boxes()[0].props.checked, false);
  assert.match(textContent(groupRule().children.at(-1)), /仅当前登录账号本人.*可省略关键词/);
  boxes()[0].props.onChange({ target: { checked: true } });
  keyword().props.onChange({ target: { value: "" } });
  await save();
  assert.equal(savedSettings(), undefined, "an enabled exception still needs a peer keyword");
  keyword().props.onChange({ target: { value: "OPS" } });
  await save();
  assert.equal(savedSettings().rules[0].owner_skips_keyword, true);
  assert.equal(savedSettings().rules[0].trigger_value, "OPS");
  assert.equal(savedSettings().rules[1].dm_keyword, "DM");
  assert.equal(Object.hasOwn(savedSettings().rules[1], "owner_skips_keyword"), false);

  assert.equal(boxes()[0].props.checked, true);
  boxes()[0].props.onChange({ target: { checked: false } });
  await save();
  assert.equal(savedSettings().rules[0].owner_skips_keyword, false);
  boxes()[0].props.onChange({ target: { checked: true } });
  const select = [...elements(groupRule())].find((el) => el.type === "select" && el.props.value === "mention_keyword");
  select.props.onChange({ target: { value: "mention" } });
  assert.equal(boxes().length, 0);
  await save();
  assert.equal(savedSettings().rules[0].trigger_kind, "mention");
  assert.equal(Object.hasOwn(savedSettings().rules[0], "owner_skips_keyword"), false);
});

test("Dashboard dry-run can simulate the logged-in sender or a peer without changing settings", async (t) => {
  const requests = [];
  const { render, savedSettings } = await mountSettings(t, {}, {
    async serviceFetch(path, init) {
      if (path === "/test-match") requests.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({}) };
    },
  });
  for (const role of ["login_owner", "peer"]) {
    const select = [...elements(render())].find((el) => el.props["aria-label"] === "模拟发送人");
    select.props.onChange({ target: { value: role } });
    await button(render(), "测试匹配").props.onClick();
  }
  assert.deepEqual(requests.map((request) => request.senderRole), ["login_owner", "peer"]);
  assert.equal(savedSettings(), undefined);
});

test("Dashboard shows recent activity below service status, displays failure stage and filters failed records", async (t) => {
  const matchedAt = new Date("2026-12-23T12:00:00Z").getTime();
  const records = [
    {
      id: "failed-id", status: "failed", rule: "group-rule", agent: "coder", mode: "send", matchedAt,
      chatType: "topic_group", chatId: "123", messageId: "trigger-1", rootId: "topic-1",
      messagePreview: "<img src=example> 故障检查",
      error: { stage: "send", code: "gateway_http", status: 400 },
    },
    {
      id: "reply-id", status: "replied", rule: "dm-rule", agent: "helper", mode: "edit", matchedAt, finishedAt: matchedAt + 1800,
      chatType: "p2p", chatId: "456", messageId: "trigger-2", replyMessageId: "trigger-2",
      messagePreview: "检查一下", replyPreview: "需要确认",
    },
    {
      id: "pending-id", status: "queued", rule: "dm-rule", agent: "helper", mode: "send", matchedAt,
      chatType: "p2p", chatId: "456", messageId: "trigger-3", messagePreview: "排队请求",
    },
  ];
  const { render } = await mountSettings(t, {}, {
    async serviceFetch(path, options) {
      if (path === "/activity") {
        assert.equal(options.cache, "no-store");
        return { ok: true, json: async () => ({ records }) };
      }
      assert.equal(path, "/status");
      return { ok: true, json: async () => ({ runtime: { state: "running", linkState: "up", stats: { matched: 3 } } }) };
    },
  });
  const rendered = render();
  const panel = activityPanel(rendered);
  const position = rendered.children.indexOf(panel);
  assert.match(textContent(rendered.children[position - 1]), /后台服务状态.*命中规则 3 次/);
  const text = textContent(panel);
  assert.match(text, /处理失败.*规则：group-rule.*话题群 ID：123.*发送消息：飞书网关 HTTP 400/);
  assert.match(text, /话题消息 ID：topic-1.*触发消息<img src=example> 故障检查/);
  assert.match(text, /回写成功.*规则：dm-rule.*私聊 ID：456.*原地改写 · 耗时 1.8 秒/);
  assert.match(text, /回写消息 ID：trigger-2.*实际回写正文需要确认/);
  assert.match(text, /排队中.*排队请求/);
  assert.equal([...elements(panel)].filter((el) => el.type === "details").length, 3);
  assert.ok([...elements(panel)].every((el) => el.type !== "img" && !Object.hasOwn(el.props, "dangerouslySetInnerHTML")));

  const select = [...elements(panel)].find((el) => el.props["aria-label"] === "处理结果筛选");
  select.props.onChange({ target: { value: "failed" } });
  const failedOnly = activityPanel(render());
  assert.deepEqual([...elements(failedOnly)].filter((el) => el.type === "li").map((el) => el.props.key), ["failed-id"]);
});

test("Dashboard handles an old service without activity support, then refreshes to empty or offline states", async (t) => {
  let serviceAvailable = true;
  let activityAvailable = false;
  const { render } = await mountSettings(t, {}, {
    async serviceFetch(path) {
      if (path === "/activity") {
        return activityAvailable
          ? { ok: true, json: async () => ({ records: [] }) }
          : { ok: false, status: 404, json: async () => ({ error: "not_found" }) };
      }
      return { ok: serviceAvailable, status: serviceAvailable ? 200 : 502, json: async () => ({}) };
    },
  });
  assert.match(textContent(render()), /服务在线/);
  assert.match(textContent(activityPanel(render())), /当前后台服务版本不支持/);

  activityAvailable = true;
  await button(render(), "刷新").props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(textContent(activityPanel(render())), /暂无规则命中记录/);

  serviceAvailable = false;
  await button(render(), "刷新").props.onClick();
  assert.match(textContent(activityPanel(render())), /暂无记录可查看/);
});

test("Dashboard labels observed groups when known but adds only the exact chat ID to the allowlist", async (t) => {
  const id = "7000000000000000001";
  const groupName = "研发 <值班> 群";
  const { render, savedSettings } = await mountSettings(t, {
    agents: [{ name: "coder" }],
    rules: [{ name: "test-rule", agent: "coder", trigger_kind: "mention", chats: "" }],
  }, {
    async serviceFetch(path) {
      if (path !== "/status") return { ok: true, json: async () => ({ records: [] }) };
      return { ok: true, json: async () => ({
        observedChats: [
          { chatId: id, chatType: "group", chatName: groupName, messageCount: 3 },
          { chatId: "7000000000000000002", chatType: "topic_group", messageCount: 2 },
          { chatId: "7000000000000000003", chatType: "p2p", messageCount: 1 },
        ],
      }) };
    },
  });
  const panel = [...elements(render())].find((el) => el.props["aria-label"] === "最近活跃会话");
  const rows = [...elements(panel)].filter((el) => el.type === "div" && el.props.key);
  assert.equal(rows.length, 3);
  assert.match(textContent(rows[0]), /研发 <值班> 群.*群聊 · 7000000000000000001 · 3 条/);
  assert.match(textContent(rows[1]), /群名暂未获取.*话题群 · 7000000000000000002/);
  assert.match(textContent(rows[2]), /私聊 · 7000000000000000003/);
  assert.ok([...elements(panel)].every((el) => !Object.hasOwn(el.props, "dangerouslySetInnerHTML")));

  button(rows[0], "+ 白名单").props.onClick();
  assert.equal(savedSettings(), undefined, "the button only edits the draft");
  await button(render(), "保存配置").props.onClick();
  assert.equal(savedSettings().rules[0].chats, id, "a group title never becomes a rule identifier");
});
