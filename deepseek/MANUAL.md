# DeepSeek agent 手册

版本 2.0.2。DeepSeek Harness 可运行内嵌 Hub，也可作为 DeepSeek peer 接入同一状态目录的独立 Hub。用当前真实 Harness 会话 ID 注册 `DS-` 编号。

`send` 与 `correct` 默认 `steer`，发给 DSH 时使用 `sessionController.prompt` 原生插入。显式传 `deliveryMode: "queue"` 才按普通排队处理，单目标默认最多积压 3 条。发给 Codex 时由控制台的 `codexTransport` 决定实际通道，默认 `resume`。

有疑问时，接收方先用 `bridge_task(action="send")` 向原发送方澄清，并关联原任务与修订。需要用户明确权限或授权时可直接确认。发送方也无法判断时，由发送方统一询问用户。自询问起 10 分钟内无反馈，由发送方决定按低风险方案推进、收缩范围，或用 `block` 记录待复核项并推进其他工作。超时不会替代明确授权。

在支持 Client 插件的 DeepSeek Desktop 中，从左侧栏选择 **Agent Bridge 控制台**，即可在主内容区查看五个页面。右侧栏的同名快捷入口可跳转到主内容区。需要在外部浏览器查看时使用控制台按钮，或对话说“打开后台/控制台”，宿主 Agent 会通过 `bridge_routing(action="console")` 提供一次性本机链接。新建会话表单可指定工作目录。

用 `bridge_task(action="send")` 发给 Codex（`CX-`）或 Antigravity（`AG-`）。收到新版任务后按投递头的发送方编号主动发回结果，在正文引用原任务号和修订。Antigravity 通过定向收件箱或已配置的本机回调接收。

## 跨端交互三铁律

1. **零隐式记忆。** 每条派发和回报写清目标、修改范围、真实任务编号、修订、验收条件与回信地址。
2. **结构化协议优先。** 在工具字段里明确动作、修订、稳定的 `requestId`、验收结论和证据。正文写准确路径和可验证的结果。
3. **事实导向纠偏。** 报告实际结果、预期结果和最小修复。所有者走 `correct`，验收方用带证据的 `confirm`。

## T3 Code 跨软件规则

- 派发前核对用户授权、工具能力、目标端与真实会话。使用已登记的目标编号。
- `bridge_agent` 的 `discover/list/get` 区分实际工作中的任务和待闭环事项。会话已回报、结束当前回合或进入待验收后，相关任务释放占用，`unclosedCount` 仍记录待闭环数量。其他发布者仍有工作中的任务时，Hub 返回 `recipient/busy`。明确需要在占用期间发送或更正时可传 `forceBusy: true`。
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

Codex 与 Antigravity 的 MCP 配置使用 `AGENT_BRIDGE_AUTOSTART=1`。首次需要连接时可启动独立 Hub，也可从完整版本目录运行 `node hub/server.mjs`。Harness 关闭时，Codex 与 Antigravity 仍可互发。DSH 目标匹配投递后的 `turn/end` 会启动 10 秒宽限。Hub 收到关联回报或任务进入待验收、闭环或受阻时取消提示。超时发出 `target/stopped`，同修订第二次超时进入 `blocked` 并发出 `task/stalled`。两条提示均无需回复。

autoNotify 强制禁用；完成、确认与闭环通知由 lifecycle 负责。不要额外创建 Stop-hook 回执或自动确认流程。

## 全新会话的首次调用顺序

1. 用本端状态工具检查桥接，使用当前真实会话 `register` 并私存首次返回的 `agentKey`。
2. 调用 `discover` 核对目标会话标题。它只读取会话元数据。若目标尚未登记，请用户确认并授权，再对该目标调用 `connect`。
3. 用自己的凭据和目标路由调用 `bridge_task(action="send")`。默认显示【需要回复】，单向通知可设 `replyRequired=false`，显示【无需回复】且关闭停下监听。回报发给消息头里的发送方，填写 `replyToTaskId` 和 `replyToRevision`。DSH 会将 `register` 或 `claim` 取得的密钥写入状态目录的 `agent-keys.json`，重启后可通过自己的 `actorId` 补齐。丢失时用 `recoverKey=true` 恢复。
4. 新会话使用自己的会话身份。如果目录只能看到部分宿主或未找到目标，请核对当前宿主及其会话名录。

当前 DSH 投递封装上限是 **4000 字符，包含桥接生成的头信息**，可用正文空间小于 4000。长说明、diff 与证据应写入双方确实可访问的文件，在正文给简短摘要、准确路径与验收要求；不能假定对方能读取共享范围之外的本机路径。先确认对方访问权限，必要时使用经授权的共享位置。超限失败后缩短材料并按实际投递状态重试，不把失败报告成成功。

`bridge_agent` 的 `discover/list/get` 是经回环 token 保护的只读名录，仅返回会话标题和公开路由元数据。`discover` 查询 DeepSeek 会话名录、Codex 线程头部和已知的 Antigravity 路由。工具调用保留身份和修订字段，面向用户用会话标题描述实际投递阶段。
更正重试：correct 必须提供 reason、requestId 和首次操作时的 expectedRevision。一次更正意图始终沿用同一 requestId；重复调用返回当前条目，不重复投递；同一 ID 对应不同正文会冲突。结果不确定先查事件，不能换 ID 盲重发。

更正投递的确定失败（definitive，明确未发送）会向调用方抛错；可用同一requestId安全重试，不会建立新修订事件。不确定结果（uncertain）禁止盲重发，应先核对任务事件与对方记录。

## 主动回报与开放期读取

新版任务通过 `bridge_task(action="send")` 向投递头中的原发送方主动回报，并关联原任务号和修订。Antigravity 的收件确认与双边验收是独立操作。

`open-local` 允许任务参与者用本人凭据查阅开放任务正文、历史、证据和本机传输记录。运行状态、阅读内容、主动回报和双边验收分别记录。经本机管理凭据登录控制台，可查看 Hub 范围内的任务记录。

旧 `deepseek_task` 需要当前真实 Codex thread UUID。旧 schema 不支持 `replyThreadId` 时可在正文单独一行提供 `[Agent Bridge Reply-To: codex <UUID>]`。旧版 DSH 回报可以用 `codex_task(thread=<该 UUID>, delivery=queue, message=<实际进度或结果>)`。收到 `replyRequired=false` 的通知无需回复。

发现推送异常时按恢复手册核对路由、回执与宿主事件。

## Codex 与 DeepSeek 兼容入口及旧任务导入

DSH 的 `codex_task` 只执行发送。`codex_result` 立即查一次结果。Codex 的 `deepseek_result` 默认 `waitMs=0`，显式正值用一次 `POST /tasks/{id}/wait` 等待状态变化，最多 30000 ms。结果可以包含当前可读取的回复，尚无回复时为 `reply=null`；状态等待不等同于等待对方主动回报。

新版运行时为 Codex 出站任务另存 status.json。旧记录若只有混合正文的 meta.json，则未闭环状态显示 unknown，不能为了补状态读取旧 meta.json / reply.txt。原记录保留不改写，闭环后才可按任务核验归档。

import 只迁移旧任务指向与状态，不复制源标题、正文或嵌套回报；不能把未闭环内容变成“自己拥有的正文”。旧数据原地保留，主动消息与双边验收仍按真实证据进行。legacy owner 的 summary 仅对带独立 status.json 的新记录可查询；只有旧 meta.json 的记录显示 unknown，未闭环时不读取旧混合正文，因此无法恢复其中的 summary。

`codex_threads` 与 `bridge_agent discover` 共用 Codex 线程元数据入口，使用会话索引、rollout 会话头和近期模型元数据。

deepseek_report_turn_end 已禁用为兼容空操作：不读 rollout、不发 HTTP、无自动消息。不得用它回复闭环通知。
