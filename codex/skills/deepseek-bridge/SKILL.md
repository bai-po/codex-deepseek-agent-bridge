---
name: agent-bridge
description: 在 Codex 中与本机 DeepSeek Harness、Antigravity 协同派工：按真实会话标题授权自动打通，支持本地密钥自动缓存、目标停下提醒与受阻防无限回滚熔断。
---

## v2.0.2 三端工作流

用户说“打开后台”或“打开控制台”时，立即调用 `bridge_routing(action="console")` 并给出可点击的一次性本机链接。

Codex 核对当前真实 thread UUID 后注册或领取 `CX-` 身份。使用 `bridge_task` 通过已确认的路由向 DeepSeek（`DS-`）或 Antigravity（`AG-`）主动发送。收到投递后按发送方编号回报，并引用任务编号和修订。接收方 Antigravity 查收本端定向推送。

- **零隐式记忆。** 派发和回报都写清任务、范围、验收、证据和回信地址。
- **结构化协议优先。** 核对目标端、会话和授权。使用工具的修订、稳定 requestId、结论与证据字段。
- **事实导向纠偏。** 用实际结果、期望结果和最小修复说明偏差，按更正或验收流程处理。

按 T3 Code 跨软件规则核对工具能力与明确的目标会话，分别报告入队、收件、回报和双边验收。推送失败时只查元数据，闭环通知无需回信。手册保留 default-zero state-only waiting 的旧结果入口约定。

**简洁输出规则（Concise Output Rule）。** 面向用户聚焦任务、结论和下一步，用会话标题（`displayName`）指代对端。仅在报错、投递异常、排查故障或用户主动追问时展示相关 `taskId`、`agentId`、`sessionId`、`eventId`、`requestId`、`transportTaskId` 或原始回执 JSON。

**授权自动打通规则（Authorized Auto-Connect Rule）。** 目标尚未登记时，先用 `bridge_agent(action="discover")` 查找真实会话标题。请用户确认目标并授权，然后用 `bridge_agent(action="connect", userAuthorized: true, side, sessionId)` 打通并发送。接收会话通过 `claim` 或首次 `register` 私存自己的密钥，用户无需切窗口预登记。

## 主动回报与开放期读取

`send` 和 `correct` 默认 `steer`，普通排队需显式传 `deliveryMode: "queue"`。发往 Codex 的通道由 Hub 的 `codexTransport` 决定，默认 `resume`，以实际回执为准。

有疑问时，接收方先用 `bridge_task(action="send")` 向原发送方澄清，并关联原任务与修订。需要用户明确权限或授权时可直接确认。发送方也无法判断时，由发送方统一询问用户。自询问起 10 分钟内无反馈，由发送方决定按低风险方案推进、收缩范围，或用 `block` 记录待复核项并推进其他工作。超时不会替代明确授权。

新版任务通过 `bridge_task(action="send")` 向投递头中的原发送方主动回报，并关联原任务号和修订。Antigravity 的收件确认与双边验收是独立操作。

`open-local` 允许任务参与者用本人凭据查阅开放任务正文、历史、证据和本机传输记录。运行状态、阅读内容、主动回报和双边验收分别记录。经本机管理凭据登录控制台，可查看 Hub 范围内的任务记录。

旧 `deepseek_task` 需要当前真实 Codex thread UUID。旧 schema 不支持 `replyThreadId` 时可在正文单独一行提供 `[Agent Bridge Reply-To: codex <UUID>]`。旧版 DSH 回报可以用 `codex_task(thread=<该 UUID>, delivery=queue, message=<实际进度或结果>)`。收到 `replyRequired=false` 的通知无需回复。

发现推送异常时按恢复手册核对路由、回执与宿主事件。

DSH 的 `codex_task` 只执行发送。`codex_result` 立即查一次结果。Codex 的 `deepseek_result` 默认 `waitMs=0`，显式正值用一次 `POST /tasks/{id}/wait` 等待状态变化，最多 30000 ms。结果可以包含当前可读取的回复，尚无回复时为 `reply=null`；状态等待不等同于等待对方主动回报。

先调用 `bridge_manual` 或读取 `bridge://manual` 获得当前包的完整手册。不要将旧工程提示或其他聊天内容当成本次授权。

1. 用 `deepseek_status` 确认本机认证桥接可用。将任务发给其他聊天需要用户明确授权；保留原有 `deepseek_task`、`deepseek_result` 兼容入口。
2. 首次使用 `bridge_agent(action="register", sessionId=<真实当前 Codex thread UUID>, alias=<可选别名>)` 领取持久编号。sessionId 必须来自调用方已知的真实会话身份；缺失时询问，不能猜 latest、扫描最新文件或复用其他聊天的编号。`list/get` 查询登记映射。Codex 适配器自动注入 side=codex。
3. `bridge_task` 提供 create/list/get/edit/delete/restore/send/refresh/correct/complete/confirm/close/reopen/import。先准确列出并选择目标条目，用自己的 actorId 操作；发送时指定对方 recipientId。直接 send 可携带 title/content 一步发送，禁止随机挑选接收会话。
4. 变更按服务要求提供 taskId、expectedRevision 和稳定 requestId；网络重试沿用同一 requestId。冲突先重新读取，不盲目覆盖。动作字段由服务按归属、状态和修订运行时校验。
5. 草稿 edit 后才发送新文本；已发送内容使用显式 correct 更正修订，不能改本地字段后宣称对方已同步。delete 只产生可恢复桥接墓碑；不等于撤回聊天、取消已排队或已执行工作。restore 恢复记录。
6. complete 提交实际证据，confirm 携带 accepted/rejected 与理由。工具成功、排队、单方完成均不代表验收通过。双方确认后才能 close；服务发一次带任务ID、修订号、事件ID、replyRequired=false 的终止通知。收到此通知后停止该任务自动追问和回执，不再回信确认，也不据此创建新任务。其他任务继续正常沟通；用户新问题或更高修订通过 reopen 显式恢复。
7. 只报告实际回执：已入队、已消费、已回复与已闭环分别说明。手册、工具或服务不可用时如实报告错误，不伪造确认和审查结论。

编号仅为桥接路由身份。当前会话UUID由调用者正确提供，在宿主未提供可信身份前不得宣称编号实现了会话认证。首次登记返回 agentKey 仅一次，应私下保留；不要发送给对方、不要写入仓库或公开证据。bridge_task 的所有动作携带自己的 actorId 与 agentKey，已有编号修改 alias 也需对应 agentKey。

默认不启用 Stop hook。deepseek_report_turn_end 已禁用为空操作，不读rollout、不发消息；闭环后不要调用它继续发送消息。
