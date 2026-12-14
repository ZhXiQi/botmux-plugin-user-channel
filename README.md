# User Channel — Botmux 社区插件（v0.1.2）

以**你本人的飞书 / Lark 身份**实时读取消息流、按有序规则唤醒对应的 Botmux Headless Agent，并以**本人身份**回复或原地改写原生 Markdown 富文本结果（附带 `OnIt` / Agent 徽章 / `DONE` 表情生命周期）。

---

## 为什么需要它

Botmux 原生基于官方 Bot API，适合「一个 Agent 一个机器人、显式拉机器人进群」的协作模式。但在以下场景里，Bot 侧通道天然存在限制：

- **不想把所有机器人拉进每个群**：在任意已加入的群聊或单聊中，直接发一条 `/coder 查一下这个问题` 或 `/review ...`，即可唤醒背后的 Botmux Agent，群里无需挤满机器人；
- **「有人 @ 我」场景**：官方 Bot 收不到他人 `@` 你的事件；使用 User Channel 可以在白名单群中感知他人对你的 `@` 提及并按需交由助理处理；
- **以本人身份自然回写**：支持回复为新消息（自动保持话题 `root_id` / `parent_id`）或原地改写你发出的指令消息，并渲染为飞书原生 RichText（加粗、斜体、删除线、行内代码、代码块、链接、引用块、列表与可选底部 AI 声明尾注）。

> **重要说明与边界**
>
> - 本插件通过用户自行提供的飞书 / Lark 网页会话凭据（`creds.json`）直连网页版 WebSocket 与 `/im/gateway/` 协议；**不附带任何第三方非开源代码**，完全基于 Node.js `>= 22` 标准库实现。
> - **默认关闭（`enabled: false`）**、**默认仅响应本人消息（`scope: "self"`）**、内置防自触发循环尾注检查、消息级持久去重账本与单实例互斥锁。
> - 仅适用于已获得授权的自托管个人或内部环境；凭据文件以 `0600` 权限存放在插件私有目录，**绝不写入 `config.json`、日志或 Dashboard 响应**。

---

## 安全与克制默认项

| 护栏 | 默认值 | 说明 |
| --- | --- | --- |
| 默认关闭 | `enabled: false` | 安装后不会建立任何连接，直到显式配置 Agent、规则、凭据并启用。 |
| 仅响应本人 | `scope: "self"` | 默认只匹配自己发出的指令；响应他人（如「有人 @ 我」）必须显式设为 `scope: "any"`，并建议配合 `chats` / `senders` 白名单。**安全提示**：在 `scope: "any"` 下，他人消息会直接进入 Agent 提示词（存在提示词注入面），切勿在不可信群聊中对高权限 Agent 开启 `scope: "any"`。 |
| 同群串行队列 | 按 `chatId` 串行 | 同一会话内连续命中的多条指令严格按顺序逐条执行与回写，避免并发交错或乱序；不同会话之间仍可并发处理。 |
| 防循环保护 | `quoteFooter` / `suffix` | 任何以配置 AI 尾注或后缀结尾的消息都不会再次命中规则。 |
| 持久去重账本 | `ledger.json` (`0600`) | 原子落盘记录已处理消息 ID（保留 30 天 / 最多 10,000 条），重启或重连不会重复执行。 |
| 单实例互斥锁 | `user-channel.lock` | 同一插件目录仅允许一个进程持有账号长连接，自动清理失效 PID 锁。 |
| 私有凭据隔离 | `private/creds.json` (`0600`) | 目录 `0700`、文件 `0600`、拒绝符号链接；每次重连自动热重读，轮换凭据无需重启。 |
| 回环 HTTP fail-closed | 强制 Bearer 校验 | `/status`、`/reload`、`/test-match` 强制要求 `BOTMUX_PLUGIN_CARD_ACTION_TOKEN`（常量时间比较）；缺 token 时返回 `503`，同时拒绝非回环 `Host` 与任何 `Origin` 跨站请求。 |

---

## 前置条件

1. Botmux `>= 3.59.38`（支持 GitHub Release 分发安装与固定端口服务回环令牌注入），Node.js `>= 22`。
2. 至少一个已在线并可执行 `botmux headless run` 的目标 Botmux Bot。
3. 一份你本人的飞书 / Lark 网页会话凭据 JSON（包含 `cookies` 对象与 `device_id`，可选 `region`、`user_id`、`app_key`、`web_app_id`）。

---

## 安装与构建

### 从 Botmux 插件市场安装

```bash
botmux plugin install user-channel
botmux plugin enable user-channel
```

### 从源码构建并本地安装

```bash
git clone https://github.com/yeyitech/botmux-plugin-user-channel.git
cd botmux-plugin-user-channel
npm run build
botmux plugin install ./dist/user-channel
botmux plugin enable user-channel
```

---

## 配置方式

配置保存在 `${BOTMUX_PLUGIN_HOME}/config.json`（权限 `0600`），后台服务监听配置变动并自动热重载。

### 方式一：CLI 子命令（推荐首次初始化）

```bash
# 1. 安全导入本人网页态凭据（自动校验并以 0600 落盘到 private/creds.json）
botmux user-channel:creds-set --file /path/to/creds.json

# 2. 注册目标 Botmux Agent
botmux user-channel:agent-add --name coder --bot cli_a1b2c3d4e5f60001 --timeout 600 --badge StatusFlashOfInspiration
botmux user-channel:agent-add --name reviewer --bot cli_a1b2c3d4e5f60002 --reasoning-effort medium --badge HAMMER

# 3. 添加有序触发规则（支持 --command / --mention / --keyword）
botmux user-channel:rule-add --name my-coder --agent coder --command /coder --scope self --reply send
botmux user-channel:rule-add --name my-review --agent reviewer --command /review --scope self --reply edit
botmux user-channel:rule-add --name at-me --agent coder --mention --scope any --chats 7000000000000000001 --reply send

# 4. 离线验证规则命中（不联网、不触发 Agent）
botmux user-channel:test-match --text "/coder 总结一下刚才的讨论"

# 5. 开启通道并查看状态
botmux user-channel:configure --enable --context 8 --footer "🤖 AI Reply"
botmux user-channel:status
```

### 方式二：Botmux Dashboard

打开 **Botmux Dashboard → 插件 → User Channel**，可视化维护区域、上下文条数、尾注、目标 Agents 与触发规则。Dashboard 不读取也不回显凭据文件内容。

---

## 本地 HTTP 观测端点

Host Service 仅监听 `127.0.0.1:9364`（可通过环境变量 `PORT` 覆盖）：

- `GET /health`：返回最小存活信息（`enabled`、`state`、`linkState`、`credentialsReady`、`authConfigured`、`lastError`，不含任何凭据或聊天正文）。
- `GET /status`：返回脱敏配置摘要、连接状态、处理计数与最近事件摘要（强制 Bearer 校验，未注入 token 返回 `503`）。
- `POST /reload`：触发配置与凭据热重载（强制 Bearer 校验）。
- `POST /test-match`：离线测试一条消息是否命中当前规则（强制 Bearer 校验）。

---

## 本地测试

```bash
npm test
```

全部测试完全离线（使用本地回环 socket 与假执行器），覆盖 protobuf 编解码与 Markdown → RichText（含 `inlineOnly` 降级）、RFC6455 WebSocket 帧与回环握手/心跳/分片、触发规则边界与防循环、完整消息编排与表情生命周期、耐久去重账本与单实例锁、Botmux 宿主 CLI 契约（9 个子命令）、Dashboard Settings 校验以及回环 HTTP 安全门控。

---

## License

[MIT](./LICENSE)
