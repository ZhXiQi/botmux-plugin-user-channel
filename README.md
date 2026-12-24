# User Channel — Botmux 社区插件（v0.2.1-dm.13）

以**你本人的飞书 / Lark 身份**实时读取消息流、按有序规则唤醒对应的 Botmux Headless Agent，并以**本人身份**回复或原地改写原生 Markdown 富文本结果（附带 `OnIt` / Agent 徽章 / `DONE` 表情生命周期）。

内置**零依赖飞书 / Lark 网页扫码登录**（支持 Botmux Dashboard 页面扫码与 CLI 终端扫码，兼容多组织选租户）、**Botmux 已有 Bot 下拉选择**、**最近活跃群 ID 自动发现**与**规则离线试跑**，开箱即用，无需借助外部第三方登录脚本。

---

## 为什么需要它

Botmux 原生基于官方 Bot API，适合「一个 Agent 一个机器人、显式拉机器人进群」的协作模式。但在以下场景里，Bot 侧通道天然存在限制：

- **不想把所有机器人拉进每个群**：在任意已加入的群聊或单聊中，直接发一条 `/coder 查一下这个问题` 或 `/review ...`，即可唤醒背后的 Botmux Agent，群里无需挤满机器人；
- **「有人 @ 我」场景**：官方 Bot 收不到他人 `@` 你的事件；使用 User Channel 可以在白名单群中感知他人对你的 `@` 提及并按需交由助理处理；
- **以本人身份自然回写**：支持回复为新消息（自动保持话题 `root_id` / `parent_id`）或原地改写你发出的指令消息，并渲染为飞书原生 RichText（加粗、斜体、删除线、行内代码、代码块、链接、引用块、列表与可选底部 AI 声明尾注）。

> **重要说明与边界**
>
> - 本插件内置纯标准库实现的飞书 / Lark 网页扫码登录、纯 JS 二维码编码、WebSocket 推送客户端与 `/im/gateway/` 协议；**零 npm 运行时依赖**，**不附带任何第三方非开源代码**，完全基于 Node.js `>= 22` 标准库实现。
> - **默认关闭（`enabled: false`）**、**默认仅响应本人消息（`scope: "self"`）**、内置防自触发循环尾注检查、消息级持久去重账本与单实例互斥锁。
> - 仅适用于已获得授权的自托管个人或内部环境；扫码或导入的凭据文件以 `0600` 权限存放在插件私有目录，**绝不写入 `config.json`、日志或 Dashboard 响应**。

---

## 安全与克制默认项

| 护栏 | 默认值 | 说明 |
| --- | --- | --- |
| 默认关闭 | `enabled: false` | 安装后不会建立任何连接，直到显式完成登录、配置 Agent 与规则并启用。 |
| 仅响应本人 | `scope: "self"` | 原有规则默认只匹配自己。使用 `scope: "any"` 或新增 `dm_mention`，会把他人消息交给 Agent；建议使用低权限、只读 Agent，可用 `chats` / `senders` 进一步限制。 |
| 扫码重定向域名白名单 | 仅 `*.feishu.cn` / `*.larksuite.com` | 扫码登录手动处理跳转（`redirect: "manual"`），仅允许 HTTPS 且同区域官方域名，绝不向第三方主机泄露登录 Cookie。 |
| 同群串行队列 | 按 `chatId` 串行 | 同一会话内连续命中的多条指令严格按顺序逐条执行与回写，避免并发交错或乱序；不同会话之间仍可并发处理。 |
| 防循环保护 | `quoteFooter` / `suffix` | 任何以配置 AI 尾注或后缀结尾的消息都不会再次命中规则。 |
| 持久去重账本 | `ledger.json` (`0600`) | 原子落盘记录已处理消息 ID（保留 30 天 / 最多 10,000 条），重启或重连不会重复执行。 |
| 隐私友好会话发现 | `observed-chats.json` (`0600`) | 仅记录最近活跃会话的数字 ID、会话类型等元数据，**不落盘任何聊天正文**，方便配置规则白名单。 |
| 单实例互斥锁 | `user-channel.lock` | 同一插件目录仅允许一个进程持有账号长连接，自动清理失效 PID 锁。 |
| 私有凭据隔离 | `private/creds.json` (`0600`) | 目录 `0700`、文件 `0600`、拒绝符号链接；每次重连自动热重读，重新扫码或退出登录即时生效。 |
| 回环 HTTP fail-closed | 强制 Bearer 校验 | `/status`、`/chats`、`/login/*`、`/logout`、`/reload`、`/test-match` 强制要求 `BOTMUX_PLUGIN_CARD_ACTION_TOKEN`（常量时间比较）；缺 token 时返回 `503`，同时拒绝非回环 `Host` 与任何 `Origin` 跨站请求。 |

---

## 前置条件

1. Botmux `>= 3.59.38`（支持 GitHub Release 分发安装、固定端口服务回环令牌注入与 Dashboard 插件服务代理），Node.js `>= 22`。
2. 至少一个已在线并可执行 `botmux headless run` 的目标 Botmux Bot。
3. 手机端飞书或 Lark App（用于直接扫码登录；也继续兼容手动导入已有 `creds.json`）。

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

### 从 v0.2.0 本地升级

把安装包解压成 `user-channel/`，该目录应包含 `package.json` 和 `dist/`。在宿主终端执行：

```bash
botmux plugin service stop user-channel
botmux plugin install ./user-channel
botmux plugin service start user-channel
```

这里是同一个插件 ID 的覆盖安装，不要先 `uninstall`。升级不会自动开启新规则。安装包会隔离不同版本的 Dashboard 设置依赖，避免覆盖安装后仍加载旧模块。

## 仅一对一私聊 @我

在 **Dashboard → 插件 → User Channel** 中，新增或编辑触发类型为 **`dm_mention（仅一对一私聊 @我）`** 的规则。此规则只在一对一私聊中生效，不影响已有群聊规则。

- 只匹配真人用客户端直接 @ 当前扫码账号的文字或富文本，不区分谁发的，包括自己给自己发消息并 @ 自己。普通私聊、手打 `@名字`、机器人和群聊不命中这条规则。
- **关键词（可选）**：留空时沿用原行为。填写后（例如「待跟进」），必须在**同一条私聊消息**中真实 @ 当前登录账号，且正文包含关键词（区分大小写）。只在 @ 显示名里出现关键词，或分两条消息发，不算命中。保存空白值即可取消关键词限制；已有规则无需迁移。
- 新规则的 `scope` 固定为 `any`、回写固定为 `send`。两个白名单可留空，不用预先收集私聊 ID；填了则作为额外限制。没有证据证明是单聊、真人或 @ 到本人的消息不处理。
- 只把触发消息交给 BotMux Agent，不附带同一私聊的其他消息。回复由现有用户通道发回原私聊，保留 AI 尾注。
- 缺少登录账号的 `user_id` 时，Dashboard 和 CLI 会提示 `dm_mention` 暂不可用。这不影响其他规则；扫码或导入带 `user_id` 的有效凭据后即可恢复。手动设置 `owner_id` 不会代替登录账号 ID。
- 离线试跑只能验证规则；实际仍依赖飞书客户端生成真正的 @、推送带有会话类型和提及元数据。可在一对一私聊对照发两条消息（手打 @名字、从客户端 @ 候选中选人），确认只有后者触发。

CLI 等价操作（将 `coder` 换成已配置的回复 Agent）：

```bash
botmux user-channel:rule-add --name dm-at-me --agent coder --dm-mention
botmux user-channel:rule-add --name dm-at-me --dm-keyword '待跟进'
botmux user-channel:test-match --chat-type p2p --at-me --text '待跟进：请帮我确认'
# 清空可选关键词，不删除私聊 @我 规则
botmux user-channel:rule-add --name dm-at-me --dm-keyword=
```

配置文件中，关键词是规则的可选 `dmKeyword` 字段，`on` 仍为 `{ "dm_mention": "me" }`。CLI 更新规则时，不传 `--dm-keyword` 会保留原关键词。

用 CLI 把已有的 `dm_mention` 改为其他触发类型时，新触发器默认恢复 `scope:self`。需要允许他人触发时，请显式指定 `--scope any`。

协议依据（仅参考字段与枚举，无运行时依赖）：[`lark-bridge 0.6.0`](https://pypi.org/project/lark-bridge/0.6.0/) 的 `Message.chatType`/`FromType`；[`feishu-user-plugin 1.4.1`](https://www.npmjs.com/package/feishu-user-plugin/v/1.4.1) 的 `MessageEntity`、`TextContent` 和 `RichText`。

## @我 + 关键词

在 Dashboard 新增 **`mention_keyword（@我 + 关键词）`**，填写一个非空关键词，例如「待跟进」。默认要求**同一条文字或富文本消息**由真人从候选列表 `@` 当前登录账号，且正文包含该关键词（区分大小写）。关键词只出现在 `@` 的显示名里，或两项分开出现在两条消息里，都不算同时满足条件。手打 `@名字` 或只有飞书推送的 `atMe` 标记不算真实 @。

私聊和群聊（含话题群）都可使用。只想在一对一私聊里使用组合条件，请编辑 `dm_mention` 的可选关键词，而不是另加这条规则。`mention_keyword` 默认范围是 `self`；要响应他人需选 `any`，建议用会话和发送人白名单缩小范围，并选择低权限 Agent。只把当前消息交给 Agent，不带聊天历史。缺少登录凭据的 `user_id` 时，规则暂不触发。

**本人 @自己时免关键词（可选，默认关闭）**：开启后，当前扫码账号本人发的消息只需真实 @ 自己即可；他人仍需真实 @ 你且同一条正文包含关键词。以登录凭据 `user_id` 判断「本人」，不是手动设置的 `owner_id`。关键词仍须配置；触发范围、会话和发送人白名单均不变。配置文件中使用规则级布尔字段 `ownerSkipsKeyword`，不改变 `on` 结构。

```bash
botmux user-channel:rule-add --name at-follow-up --agent coder --mention-keyword '待跟进'
botmux user-channel:test-match --chat-type group --at-me --text '待跟进：请帮我确认'
# 对已有的 mention_keyword 规则开启免关键词；关闭时传 false
botmux user-channel:rule-add --name at-follow-up --owner-skips-keyword=true
botmux user-channel:test-match --chat-type group --sender-role login_owner --at-me --text '请帮我确认'
```

已有规则不会自动变更。如果希望某个会话**只在同时满足两个条件时**回复，请修改已有规则而非叠加一条新规则，并确认没有其他更宽的规则仍能独立触发。

---

## 快速上手（3 分钟开箱即用）

### 方式一：Botmux Dashboard 可视化操作（最推荐）

打开 **Botmux Dashboard → 插件 → User Channel**：

1. **启动与扫码登录**：在「飞书 / Lark 账号登录」卡片选择区域（`飞书` 或 `Lark`），点击 **「扫码登录」**（若后台服务未运行会自动启动），用手机 App 扫一扫并确认；若账号归属多个企业/组织，直接在页面点选目标组织即可完成登录。
2. **添加目标 Agent**：点击 **「+ 新增 Agent」**，从下拉菜单直接选择你已接入 Botmux 的机器人（无需手敲 `cli_...`）。别名可填 `zhxiqi's cli` 或 `研发助手（珠海）`；修改已有别名后，已关联的规则会在保存时一起更新。别名不能重复，去除首尾空白后须为 1–64 个单行可见字符（不能使用 `__proto__`）。目标 Bot ID 和触发指令的格式不变。
3. **添加触发规则**：点击 **「+ 新增规则」**，设置指令（如 `/coder`）、选择对应 Agent、范围（建议先用 `self`）与回写模式（`send` / `edit`）。
4. **启用并保存**：勾选 **「启用 User Channel 实时监听与唤醒」** → 点击 **「保存配置」**。
5. **试跑与白名单**：可在页面底部直接输入消息点击 **「测试匹配」** 验证规则；「最近活跃会话」面板会显示群名、数字会话 ID 和计数。点击 **「+ 白名单」** 填入的仍是 ID，不受群改名或重名影响。

群名由当前登录账号在后台按需只读查询，仅补全列表里的已观察群聊和话题群，不读取历史消息或查询私聊名称。名称只在内存中缓存，通常随面板下一次刷新出现；取不到时仍可按 ID 使用白名单。旧的会话记录不需要重新收消息即可尝试补全。

### 方式二：CLI 子命令（12 个命令全覆盖）

CLI 中含空格或单引号的别名可用双引号包裹，例如 `--name "zhxiqi's cli"` 或 `--agent "zhxiqi's cli"`。

```bash
# 1. 终端直接扫码登录飞书（国际版加 --region lark；多组织可附带 --tenant <序号|组织名>）
botmux user-channel:login

# 2. 注册目标 Botmux Agent
botmux user-channel:agent-add --name coder --bot cli_a1b2c3d4e5f60001 --timeout 600 --badge StatusFlashOfInspiration
botmux user-channel:agent-add --name reviewer --bot cli_a1b2c3d4e5f60002 --reasoning-effort medium --badge HAMMER

# 3. 添加有序触发规则（支持 --command / --mention / --keyword）
botmux user-channel:rule-add --name my-coder --agent coder --command /coder --scope self --reply send
botmux user-channel:rule-add --name my-review --agent reviewer --command /review --scope self --reply edit
botmux user-channel:rule-add --name at-me --agent coder --mention --scope any --chats 7000000000000000001 --reply send

# 4. 离线验证规则命中（不联网、不触发 Agent）
botmux user-channel:test-match --text "/coder 总结一下刚才的讨论"

# 5. 开启通道、查看状态或查看最近活跃群 ID
botmux user-channel:configure --enable --context 8 --footer "🤖 AI Reply"
botmux user-channel:status
botmux user-channel:chats

# 其他运维命令：退出登录 / 手动导入已有 creds.json / 列表与删除
botmux user-channel:logout
botmux user-channel:creds-set --file /path/to/creds.json
botmux user-channel:rules
```

---

## Dashboard 最近处理记录

在 **后台服务状态** 下方查看「最近处理记录」。每次实际命中并通过去重的消息对应一条记录，按命中时间最新在前。可筛选「只看失败」，列表随后台状态自动刷新，也可手动点「刷新」。

- 列表展示命中时间、规则名、会话类型与 ID，以及排队中、处理中、回写成功或处理失败。消息推送没有可靠群名时只显示会话 ID，不额外联网查群名。
- 展开后查看 Agent、耗时、发新消息 / 原地改写、触发消息和回写正文预览，以及网关返回的消息 ID（话题消息也展示根消息 ID）。失败时区分 Agent 未返回或超时，以及发送 / 改写失败，并显示可用的 HTTP / 网关状态码。未成功回写的候选内容不显示为已回复；已发送的空回复占位会单独标注。
- 只保留当前监听实例最近 50 条，单条正文预览最长 1000，记录不写磁盘、不回填旧消息。重载、停止或重启监听会清空，不会在普通状态接口、健康检查或服务日志中输出消息预览。

## 本地 HTTP 观测与控制端点

Host Service 仅监听 `127.0.0.1:9364`（可通过环境变量 `PORT` 覆盖）；除 `/health` 外均强制 Bearer 令牌校验（未注入 token 返回 `503`）：

- `GET /health`：最小存活信息（`enabled`、`state`、`linkState`、`credentialsReady`、`authConfigured`、`lastError`，不含任何凭据或正文）。
- `GET /status`：脱敏配置摘要、登录态与当前账号信息、活跃扫码登录状态、连接状态、计数、最近事件与最近活跃会话列表（适用时后台补全群名）。
- `GET /activity`：当前监听实例最近 50 条处理记录（含限长正文预览），仅限已认证管理请求，响应禁止缓存。
- `GET /chats`：返回最近活跃会话数字 ID 列表及已缓存的群名。
- `POST /login/start`：启动飞书 / Lark 扫码登录，返回内联 SVG 二维码 `qrDataUrl`。
- `POST /login/select-tenant`：多组织账号选择目标组织。
- `POST /login/cancel`：取消进行中的扫码登录。
- `POST /logout`：断开监听并安全清除插件私有 `0600` 凭据。
- `POST /reload`：触发配置与凭据热重载。
- `POST /test-match`：离线测试一条消息是否命中当前规则。

---

## 本地测试

```bash
npm test
```

全部测试完全离线（使用本地回环 socket 与假执行器 / 假网关），覆盖纯 JS QR 码生成、飞书 / Lark 扫码登录状态机（含多组织选租户、过期、取消与恶意跨站跳转拦截）、protobuf 编解码与 Markdown → RichText（含 `inlineOnly` 降级）、RFC6455 WebSocket 帧与回环握手/心跳/分片、触发规则边界与防循环、完整消息编排与表情生命周期、耐久去重账本与单实例锁、隐私友好会话发现、Botmux 宿主 CLI 契约（12 个子命令）、Dashboard Settings 校验以及回环 HTTP 安全门控。

---

## License

[MIT](./LICENSE)
