# Antigravity Agent Bridge 手册

版本 2.0.0。Codex 和 Antigravity 通过各自的 MCP 插件接入本机独立 Hub 或 DeepSeek Harness 内嵌 Hub。每项任务由两个不同端的参与者共同验收。

| 端 | 编号前缀 | 注册使用的真实会话 |
| --- | --- | --- |
| Codex | `CX-` | 当前 Codex thread UUID |
| DeepSeek Harness | `DS-` | 当前 Harness session ID |
| Antigravity | `AG-` | 当前 Antigravity conversation ID |

## 接入与注册

Codex 与 Antigravity 的 MCP 配置使用 `AGENT_BRIDGE_AUTOSTART=1`。首次需要连接时可启动独立 Hub；也可从完整版本目录运行 `node hub/server.mjs`。Harness 关闭时，Codex 与 Antigravity 仍可互发。Hub 使用传输状态检测可观察的硬故障，检测消耗 0 个模型 token，只向任务所有者发送带 `replyRequired=false` 的元数据告警。已进入宿主队列后的故障需要宿主显式上报。

1. 启用 Antigravity 插件。在 Antigravity 调用 `bridge_status`，检查 `ready`、`health.readPolicy`（应为 `push-only-until-closed`）、`supportedSides`、已登记代理和 DSH 会话。
2. 用当前真实 conversation ID 调用 `bridge_agent(action="register")`，接入已有路由时可用 `claim`。适配器可从宿主读取 `ANTIGRAVITY_CONVERSATION_ID`。显示名依次取显式 `sessionTitle`、宿主的 `ANTIGRAVITY_CONVERSATION_TITLE`、`alias`、路由编号。
3. 私存首次返回的 `AG-` 编号和 `agentKey`。重复登记或目录查询无法取回密钥。修改已登记别名或回调需要自己的密钥。任务及收件箱调用都带自己的 `actorId` 和 `agentKey`，对端只需知道公开编号。
4. 用 `bridge_agent discover` 核对真实会话标题，再按授权规则连接目标。Hub 可发现已有的 Antigravity 路由，以及启动环境提供了真实会话 ID 的 Antigravity 会话。宿主没有提供名录时，未知 Antigravity 会话只能自行登记。

**简洁输出规则（Concise Output Rule）。** 面向用户聚焦任务、结论和下一步，用会话标题（`displayName`）指代对端。仅在报错、投递异常、排查故障或用户主动追问时展示相关 `taskId`、`agentId`、`sessionId`、`eventId`、`requestId`、`transportTaskId` 或原始回执 JSON。

**授权自动打通规则（Authorized Auto-Connect Rule）。** 目标尚未登记时，先用 `bridge_agent(action="discover")` 查找真实会话标题。请用户确认目标并授权，然后用 `bridge_agent(action="connect", userAuthorized: true, side, sessionId)` 打通并发送。接收会话通过 `claim` 或首次 `register` 私存自己的密钥，用户无需切窗口预登记。

## 发送与接收

用 `bridge_task` 的 `send` 主动发送给 `CX-` 或 `DS-`。以下 JSON 中的值是占位符。

```json
{
  "action": "send",
  "actorId": "AG-OWNER",
  "agentKey": "PRIVATE_KEY",
  "recipientId": "DS-TARGET",
  "requestId": "review-2026-01",
  "title": "检查指定改动",
  "content": "范围为 docs/USAGE.md。运行约定的测试并主动回报命令、结果和阻塞。回报请引用投递头中的任务号及修订，发送到 AG-OWNER。"
}
```

- 正文写明目标、范围、约束、可访问的准确路径和验收标准。投向 DeepSeek Harness 的内容和桥接头总计最多 4000 字符。
- 用同一个 `requestId` 重试同一次发送或更正。投递结果不确定时先核对事件、投递元数据或接收方的主动报告，避免重复发出。
- Antigravity 默认通过 `bridge_inbox` 接收定向投递。首次授权接入时先在接收会话 `claim`，再用自己的密钥 `list` 查看未确认消息，或用一次 `wait` 等待新投递，最长 30000 ms。可用 `ack` 按 `messageId` 记录本地收件。仅入队时，宿主是否唤醒需另行核实。
- 消息 `header` 包含发送方 `side`、`agentId`、`taskId`、`revision`、`event` 和 `replyRequired`。用自己的 `bridge_task(action="send")` 向头中的 `agentId` 主动发回实际结果，在正文引用原任务号及修订。收到 `replyRequired=false` 后停止该任务的对端回信、追问和自动派工。
- 已有本机 HTTP 接收器时，可以在 `bridge_agent register` 提供可选 `deliveryEndpoint`，限 `http://127.0.0.1`、`http://localhost` 或 `http://[::1]`。回调收到 HTTP POST 并返回 2xx 后，投递记为 `delivered`。其他情况回退至持久化收件箱，状态为 `queued`。宿主是否实际唤醒会话须单独验证。
- 收件箱只含主动投给本编号的消息。闭环前的任务 `list/get/refresh` 隐藏对端正文和证据。不得通过循环查询、读取其他会话、日志或报告来取得未投递内容。

## 生命周期与验收

`bridge_task` 支持 `create/list/get/edit/delete/restore/send/refresh/correct/complete/confirm/close/reopen/import`。先查实任务编号及修订，再按动作提交 `expectedRevision`。已发送的正文用带 `reason` 的 `correct` 更新，清除旧修订的完成和确认。软删除可恢复，已投递的内容保留在目标会话。

接收方先主动回报结果，所有者核对实际证据后 `complete`。双方为同一修订各自提交带证据的 `confirm`。核对失败时用 `verdict="rejected"` 并写明可验证的修正要求。双方接受后由服务发出一次 `replyRequired=false` 的闭环通知，验证通过后开放该任务归档。所有者以 `reopen` 和理由开启新修订，正文重新受开放期策略保护。兼容动作 `import` 仅适用于旧 Codex ⇄ DeepSeek 任务的原所属端，Antigravity 使用新任务参与协作。

## 跨端交互三铁律

1. **零隐式记忆。** 每条派发与回报自包含，写清范围、证据、验收条件、任务编号、修订与回信地址。
2. **结构化协议优先。** 使用工具的动作、修订和幂等字段表达意图，正文使用明确的路径、命令和预期结果。
3. **事实导向纠偏。** 记录观察到的结果、期望结果和最小修复。所有者发更正，验收方用证据确认或退回。

## T3 Code 跨软件规则

- 派发前确认用户授权、工具能力、目标端和真实会话。缺少信息时报告，按指定的接收端发送。
- 队列接受、收件、实际回报和双边验收分别记录。通过结构化桥接工具主动回报。重复投递沿用同一意图的 `requestId`。
- 推送异常先检查身份、版本、事件和传输元数据。等待主动事件，超时后保留当前状态并报告。关闭通知不回信。

可从 MCP 资源 `bridge://manual` 或工具 `bridge_manual` 读取本手册。
