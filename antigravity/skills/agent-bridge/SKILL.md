---
name: agent-bridge
description: 在 Antigravity 中登记真实会话，通过本机任务桥向 Codex 或 DeepSeek Harness 派发、接收、回报和验收任务。
---

# Antigravity Agent Bridge

1. 读 `bridge://manual` 或调用 `bridge_manual`，用 `bridge_status` 核对桥接和目标能力。
2. 使用真实当前会话注册 `AG-` 编号。私存首次返回的 `agentKey`。通过 `bridge_agent list/get` 核对用户授权的接收端和目标会话。
3. 用 `bridge_task(action="send")` 主动发送，写明范围和验收条件。收到 `bridge_inbox` 的普通消息时，按 `header.agentId` 路由回报，正文引用任务号及修订。等待使用一次 `wait`，收件确认使用 `ack`。
4. 用证据和同一修订推进 `complete`、双边 `confirm`、闭环。收到 `replyRequired=false` 后停止回复。

**简洁输出规则（Concise Output Rule）。** 面向用户聚焦任务、结论和下一步，用会话标题（`displayName`）指代对端。仅在报错、投递异常、排查故障或用户主动追问时展示相关 `taskId`、`agentId`、`sessionId`、`eventId`、`requestId`、`transportTaskId` 或原始回执 JSON。

**授权自动打通规则（Authorized Auto-Connect Rule）。** 目标尚未登记时，先用 `bridge_agent(action="discover")` 查找真实会话标题。请用户确认目标并授权，然后用 `bridge_agent(action="connect", userAuthorized: true, side, sessionId)` 打通并发送。接收会话通过 `claim` 或首次 `register` 私存自己的密钥，用户无需切窗口预登记。

三条铁律贯穿流程：零隐式记忆、结构化协议优先、事实导向纠偏。闭环前保持主动推送，推送异常时核对状态和路由。修订、回调、恢复和 T3 Code 跨软件规则见手册。
