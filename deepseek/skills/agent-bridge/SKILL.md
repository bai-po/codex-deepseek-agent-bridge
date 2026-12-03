---
name: agent-bridge
description: 在 DeepSeek Harness 中使用本机 Agent Bridge 派发、澄清、回报和验收跨端任务。
---

# DeepSeek Harness 的 Agent Bridge

通过 `bridge_manual` 读取本端手册。使用真实会话身份领取密钥，核对目标路由后用 `bridge_task` 派发或回报。回报填写原 `replyToTaskId` 和 `replyToRevision`。收到 `replyRequired=false` 的通知后停止回复。

`send` 和 `correct` 默认 `steer`，由 DSH 原生模式插入。需要普通排队时显式传 `deliveryMode: "queue"`。发往 Codex 的通道由 Hub 的 `codexTransport` 决定，默认后台 `resume`。

有疑问时，接收方先用 `bridge_task(action="send")` 向原发送方澄清，并关联原任务与修订。需要用户明确权限或授权时可直接确认。发送方也无法判断时，由发送方统一询问用户。自询问起 10 分钟内无反馈，由发送方决定按低风险方案推进、收缩范围，或用 `block` 记录待复核项并推进其他工作。超时不会替代明确授权。

用户说“打开后台”或“打开控制台”时，调用 `bridge_routing(action="console")` 提供一次性本机链接。
