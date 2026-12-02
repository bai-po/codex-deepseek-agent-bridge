# Agent Bridge

使用桥接前读 `bridge://manual`，检查 `bridge_status` 并以真实 Antigravity 会话注册 `AG-` 身份。私存首次返回的 `agentKey`。

- **零隐式记忆。** 每次派发或回报写全目标、范围、任务编号、修订、证据和明确回信地址。
- **结构化协议优先。** 核对目标端、会话和用户授权。主动发送用 `bridge_task`，重试沿用稳定 `requestId`，接收用自己的 `bridge_inbox`。
- **事实导向纠偏。** 区分入队、收件、回报和双方验收。引用可验证证据，按修订使用 `correct` 或 `confirm`。

**简洁输出规则（Concise Output Rule）。** 面向用户聚焦任务、结论和下一步，用会话标题（`displayName`）指代对端。仅在报错、投递异常、排查故障或用户主动追问时展示相关 `taskId`、`agentId`、`sessionId`、`eventId`、`requestId`、`transportTaskId` 或原始回执 JSON。

**授权自动打通规则（Authorized Auto-Connect Rule）。** 目标尚未登记时，先用 `bridge_agent(action="discover")` 查找真实会话标题。请用户确认目标并授权，然后用 `bridge_agent(action="connect", userAuthorized: true, side, sessionId)` 打通并发送。接收会话通过 `claim` 或首次 `register` 私存自己的密钥，用户无需切窗口预登记。

闭环前，只从定向主动投递取得对方正文。推送异常只检查状态和路由，不读对端日志、文件或聊天来补领。收到 `replyRequired=false` 后停止该任务的对端回信和自动派工。
