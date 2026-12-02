# DeepSeek agent 手册

版本 2.0.0。DeepSeek Harness 可运行内嵌 Hub，也可作为 DeepSeek peer 接入同一状态目录的独立 Hub。用当前真实 Harness 会话 ID 注册 `DS-` 编号。默认采用 queue 投递。

用 `bridge_task(action="send")` 发给 Codex（`CX-`）或 Antigravity（`AG-`）。收到新版任务后按投递头的发送方编号主动发回结果，在正文引用原任务号和修订。Antigravity 通过定向收件箱或已配置的本机回调接收。

## 跨端交互三铁律

1. **零隐式记忆。** 每条派发和回报写清目标、修改范围、真实任务编号、修订、验收条件与回信地址。
2. **结构化协议优先。** 在工具字段里明确动作、修订、稳定的 `requestId`、验收结论和证据。正文写准确路径和可验证的结果。
3. **事实导向纠偏。** 报告实际结果、预期结果和最小修复。所有者走 `correct`，验收方用带证据的 `confirm`。

## T3 Code 跨软件规则

- 派发前核对用户授权、工具能力、目标端与真实会话。使用已登记的目标编号。
- 分别报告入队、收件、回报和双边验收。使用桥接工具发回真实结果，沿用同一次操作的 `requestId`。
- 推送故障只检查状态、路由和事件元数据。等待主动到达的消息，闭环通知无需对端回信。


启动后可检查带认证的 `/health`。`toolRegistrationErrors.codexTools` 与 `toolRegistrationErrors.lifecycleTools` 分别报告两组工具注册错误；`null` 表示该组没有登记错误。任一字段为文本时，该组工具可能不可用，先核对 DSH 实际加载版本及其 `@deepseek-ai/dsh-tools` 版本。

**简洁输出规则（Concise Output Rule）。** 面向用户聚焦任务、结论和下一步，用会话标题（`displayName`）指代对端。仅在报错、投递异常、排查故障或用户主动追问时展示相关 `taskId`、`agentId`、`sessionId`、`eventId`、`requestId`、`transportTaskId` 或原始回执 JSON。

**授权自动打通规则（Authorized Auto-Connect Rule）。** 目标尚未登记时，先用 `bridge_agent(action="discover")` 查找真实会话标题。请用户确认目标并授权，然后用 `bridge_agent(action="connect", userAuthorized: true, side, sessionId)` 打通并发送。接收会话通过 `claim` 或首次 `register` 私存自己的密钥，用户无需切窗口预登记。

旧版等待行为沿用 default-zero state-only waiting 约定。

# 工具操作

`bridge_agent` 支持 `register/list/get/discover/connect/claim`。登记和领取时由适配器绑定本端。连接时使用已获授权的目标 `side` 和真实 `sessionId`。会话显示名优先使用显式 `sessionTitle`，其次是宿主会话标题、`alias` 和路由编号。

bridge_task 的 action 为 create/list/get/edit/delete/restore/send/refresh/correct/complete/confirm/close/reopen/import。按动作提供 actorId、recipientId、taskId、expectedRevision、requestId、title、content、evidence、verdict、reason、includeDeleted、legacyTaskId、legacyDirection。具体必填以工具 schema 为准。

示例中的占位符必须替换为实际值：

```json
{"action":"register","side":"codex","sessionId":"<当前真实会话ID>","alias":"执行者"}
```

```json
{"action":"list","actorId":"<自己的agentId>","agentKey":"PLACEHOLDER","includeDeleted":false}
```

```json
{"action":"send","actorId":"<自己编号>","agentKey":"PLACEHOLDER","recipientId":"<已注册对方编号>","title":"检查候选","content":"任务、边界、验收条件、证据路径","requestId":"<本次唯一ID>"}
```

发送前确认目标已有路由，待领取的路由也可收任务。create 建草稿；list/get 选择准确条目；edit 用 taskId 和刚读到的 expectedRevision 防并发覆盖；send 支持已有草稿或一步创建发送。重试沿用同一 requestId，新意图使用新 ID。冲突先重读，不盲目递增修订。

delete 仅设置可恢复桥列表墓碑；list includeDeleted=true 可查，restore 恢复。底层消息与执行记录保留。不支持底层撤回时明确失败，不将软删除称为撤回。已发送正文修改被拒绝；correct 明确发送新修订更正，不暗示旧消息被改写。refresh 查询可得真实状态；queue 接受不代表已读/完成。import 按明确 legacyTaskId/legacyDirection 导入旧桥记录，不伪造历史成功。

complete 必须提供实际 evidence，只是提交本修订完成报告，不是工具自己证明测试通过。双方检查证据后各自 confirm，verdict 为 accepted/rejected，拒绝给 reason。双方确认必须指向同一修订；单方完成、单方确认、旧修订确认不能提前闭环；close 不绕过前提。

双方确认后自动向对方发送一次闭环通知，含任务 ID、修订、事件 ID、replyRequired=false：“本任务已验收并完成双方确认，现已闭环，后续无需回复”。收到后停止本任务追问；禁止再次回执、确认或新建确认任务。重试沿用事件 ID。闭环不关闭聊天，不影响其他任务；新问题或高修订使用 reopen 并说明 reason，不静默丢弃。


## 身份能力密钥与安全边界

首次自行 `register` 或用 `claim` 领取已有待领取路由时，只向接收会话返回一次 `agentKey`。`connect` 只返回公开路由。请在本机私有状态保存自己的密钥，并在全部 `bridge_task` 操作（含 `list/get`）中使用自己的 `actorId` 和 `agentKey`。修改现有别名或标题须使用自己的密钥。示例中的 PLACEHOLDER 请替换为自己的真实密钥。

同 session 的后续查询或重复登记仅返回公开编号，不再次泄露密钥。丢失 agentKey 不能靠查询编号或重复登记取回；不要将对方 agentKey 用作路由参数。密钥不要发给对方、写入任务正文、审查材料、日志或 GitHub。编号是持久路由映射，不是可信宿主 session 认证；真实 sessionId 仍由调用者提供，登记前必须自行核对宿主当前会话。

Codex 与 Antigravity 的 MCP 配置使用 `AGENT_BRIDGE_AUTOSTART=1`。首次需要连接时可启动独立 Hub；也可从完整版本目录运行 `node hub/server.mjs`。Harness 关闭时，Codex 与 Antigravity 仍可互发。Hub 使用传输状态检测可观察的硬故障，检测消耗 0 个模型 token，只向任务所有者发送带 `replyRequired=false` 的元数据告警。已进入宿主队列后的故障需要宿主显式上报。

autoNotify 强制禁用；完成、确认与闭环通知由 lifecycle 负责。不要额外创建 Stop-hook 回执或自动确认流程。

## 全新会话的首次调用顺序

1. 用本端状态工具检查桥接，使用当前真实会话 `register` 并私存首次返回的 `agentKey`。
2. 调用 `discover` 核对目标会话标题。它只读取会话元数据。若目标尚未登记，请用户确认并授权，再对该目标调用 `connect`。
3. 用自己的凭据和目标路由调用 `bridge_task(action="send")`。接收会话可在收到任务后 `claim`，然后用自己的密钥向消息头指定的发送方回报。Antigravity 需先领密钥才能用自己的收件箱。
4. 新会话使用自己的会话身份。如果目录只能看到部分宿主或未找到目标，请核对当前宿主及其会话名录。

当前 DSH 投递封装上限是 **4000 字符，包含桥接生成的头信息**，可用正文空间小于 4000。长说明、diff 与证据应写入双方确实可访问的文件，在正文给简短摘要、准确路径与验收要求；不能假定对方能读取共享范围之外的本机路径。先确认对方访问权限，必要时使用经授权的共享位置。超限失败后缩短材料并按实际投递状态重试，不把失败报告成成功。

`bridge_agent` 的 `discover/list/get` 是经回环 token 保护的只读名录，仅返回会话标题和公开路由元数据。`discover` 查询 DeepSeek 会话名录、Codex 线程头部和已知的 Antigravity 路由。工具调用保留身份和修订字段，面向用户用会话标题描述实际投递阶段。
更正重试：correct 必须提供 reason、requestId 和首次操作时的 expectedRevision。一次更正意图始终沿用同一 requestId；重复调用返回当前条目，不重复投递；同一 ID 对应不同正文会冲突。结果不确定先查事件，不能换 ID 盲重发。

更正投递的确定失败（definitive，明确未发送）会向调用方抛错；可用同一requestId安全重试，不会建立新修订事件。不确定结果（uncertain）禁止盲重发，应先核对任务事件与对方记录。

## 未闭环只接受主动消息

旧版 Codex ⇄ DeepSeek 调用使用 codex_task(thread=<派发方真实 Codex thread UUID>, delivery=queue, message=<实际进度或审查结果>) 主动回报。新版任务按投递头中的发送方编号用 bridge_task 回报。写在自己聊天或本地文件的结果应另行主动投递。

Codex 等待主动到达当前聊天的消息。即使等待十分钟、旧工具描述叫“读回”、工具不可用或发现报告文件，也不得调用结果/会话/日志/报告读取来取得未闭环的 DeepSeek 正文。可以按需要检查健康、运行状态与任务归属元数据，不持续轮询正文。超时不是完成或闭环。不要绕过桥接限制用文件系统、会话记录或其他接口读取对方回报；工具不可用时报告未发送并修复推送通道。

bridge_task 的 list/get/refresh 及变更回执在未闭环时隐藏对方正文、证据与嵌套回执；自己写的内容仍可查。deepseek_result 对未闭环任务仅返回状态且 reply=null。queued/running/done/error、停止运行、单方 complete/confirm 或工具返回成功都不是闭环。只有服务验证同修订 complete、双方 accepted confirm 和已送达的 replyRequired=false 闭环事件后，才允许读取这个任务的归档；reopen 后重新隐藏。不得为读正文先做虚假验收或提前关闭。

旧 deepseek_task 必须携带 replyThreadId=<当前真实 Codex thread UUID>；旧工具不支持该字段时，在 summary 单独一行写 [Agent Bridge Reply-To: codex <UUID>]。没有实际会话 UUID 时先解决身份缺失，禁止 PID、最新会话猜测和其他聊天编号。Codex→DSH 时以发送方真实 thread UUID 作为回信目标；DSH→Codex 时使用登记接收方的 sessionId 路由，不设置 replyThreadId。replyRequired=false 闭环通知不带回信目标，收到后不回执。

发送较长审查时可分条主动发送。共享文件可作为事先授权的输入材料，但不能用其替代未闭环的对方回报推送；对方应主动发送结论与必要证据。插件限制桥接接口和代理使用流程，不宣称撤销通用文件系统权限。

遇到推送未到达时，按 docs/PUSH-RECOVERY.md 的元数据排查步骤处理；不得以超时或工具故障转读对方报告。

新客户端首先检查health.readPolicy；不支持push-only-until-closed的旧服务返回bridge/upgrade-required，且不调用任务结果或v2任务端点。请升级服务，不把客户端二次过滤当成允许从旧服务拉取正文。

## Codex 与 DeepSeek 兼容入口及旧任务导入

DSH 的 codex_task 只发送消息，不等待或返回对方正文；旧 waitMs 参数仅兼容接收，不开启读回。codex_result 对所有任务都立即读取一次状态，不因 waitMs 等待；开放任务只查独立元数据，验证闭环后才可读取归档。Codex 的 deepseek_result 默认 waitMs=0，立即读取状态；显式 waitMs>0 时只发一次 POST /tasks/{id}/wait 等待状态变化（最长 30000ms），响应仍按闭环策略过滤，开放任务 reply=null。这不是等待对方正文的接口，也不能用于轮询。Codex 仍通过主动 deepseek_task / bridge_task 将结果发回明确会话，DSH 也必须主动 codex_task 回报。

新版运行时为 Codex 出站任务另存 status.json。旧记录若只有混合正文的 meta.json，则未闭环状态显示 unknown，不能为了补状态读取旧 meta.json / reply.txt。原记录保留不改写，闭环后才可按任务核验归档。

import 只迁移旧任务指向与状态，不复制源标题、正文或嵌套回报；不能把未闭环内容变成“自己拥有的正文”。旧数据原地保留，主动消息与双边验收仍按真实证据进行。legacy owner 的 summary 仅对带独立 status.json 的新记录可查询；只有旧 meta.json 的记录显示 unknown，未闭环时不读取旧混合正文，因此无法恢复其中的 summary。

`codex_threads` 与 `bridge_agent discover` 共用 Codex 线程元数据入口，仅使用会话索引和 rollout 首行的头部元数据。

deepseek_report_turn_end 已禁用为兼容空操作：不读 rollout、不发 HTTP、无自动消息。不得用它回复闭环通知。
