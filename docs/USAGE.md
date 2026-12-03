# 工具操作

Codex 与 Antigravity 的 MCP 配置使用 `AGENT_BRIDGE_AUTOSTART=1`。首次需要连接时可启动独立 Hub，也可从完整版本目录运行 `node hub/server.mjs`。Harness 关闭时，Codex 与 Antigravity 仍可互发。Hub 使用本机传输状态和回合事件检测中断，消耗 0 个模型 token。提示只向原任务所有者发送，带 `replyRequired=false`。

## 回复要求与停下提示

- `bridge_task(action="send")` 默认 `replyRequired=true`，投递正文显示【需要回复】。单向通知设为 `false`，正文显示【无需回复】，Hub 不监听该投递的回合。
- 回报时向原发送方发送，用 `replyToTaskId` 和 `replyToRevision` 关联原任务。兼容旧客户端在正文写 `taskId=<原编号> revision=<原修订>`。回报本身若无需应答，可设为 `replyRequired=false`。
- DSH 使用宿主的 `turn/end`。Codex 队列从派发前的位置尾随目标 `rollout-*.jsonl`，记录本次消息被消费后的回合结束。Antigravity 从派发前的位置尾随目标 `transcript.jsonl`，识别状态为 `DONE` 且没有工具调用的 `PLANNER_RESPONSE`。
- 回合结束后默认等待 10 秒。回报的投递被接受，或者原任务进入待验收、闭环或受阻，都会取消该修订的等待。超时后向发起方发送一次 `target/stopped`。同一修订第二次停下且仍无进展，会将任务标记为 `blocked` 并发送 `task/stalled`。双方可以用 `block` 主动报告受阻，发起方用 `reopen` 恢复。
- Hub 的 `stopNoticeGraceMs` 和环境变量 `AGENT_BRIDGE_STOP_NOTICE_GRACE_MS` 接受毫秒值。Antigravity 默认日志路径为 `~/.gemini/antigravity/brain/<sessionId>/.system_generated/logs/transcript.jsonl`，隔离测试可用 `AGENT_BRIDGE_ANTIGRAVITY_BRAIN_DIR` 指向其他 `brain` 根目录。
- 三端会将领取的密钥缓存在桥接状态目录的 `agent-keys.json`，并在任务调用中按自己的 `actorId` 补齐。丢失密钥时可在真实当前会话用 `bridge_agent` 的 `recoverKey=true` 恢复。

## 本机控制台、分工与模型

从任一端运行 `bridge_routing(action="console")`，用返回的一次性入口打开控制台。默认 Hub 也提供 `/agent-bridge/ui` 登录页，独立 Hub 的 `/ui` 会跳转至该页。入口有效期为 60 秒。

- **总览与会话**查看宿主、模型、推理强度及发布者。建会话需明确确认。Codex 使用 CLI 指定模型和推理强度，标题登记为桥接显示名。DSH 使用 `sessionController.create` 建会话，并按宿主模型目录调用 `selectModel`。模型编号有重名时可填写提供者，宿主的选模操作可能同步更新默认模型。Antigravity 需要在 Hub 启动环境提供 `ANTIGRAVITY_LS_ADDRESS` 和 `ANTIGRAVITY_CSRF_TOKEN`。其建会话 RPC 接受项目、标题、模型与初始指令。
- **分工配置**保存角色、模型、推理强度、并发设置和每个会话的普通排队上限 `maxQueuedPerTarget`。三端共用 Hub 中的 `routing-policy.json`。`bridge_routing` 支持 `get`、`update`、`models` 和 `console`。更新可带 `expectedRevision` 防止覆盖其他端刚保存的版本。Codex 从模型缓存、配置及近期会话读取模型，DSH 从宿主目录和会话投影读取模型，Antigravity 展示会话记录的原始模型字符串。自定义条目是供宿主验证的候选模型。
- **沟通与工时**显示正文、修订、验收证据与通知。排队时间取派发至观察到消费的间隔，工作时间取观察到的回合起止。只合计成对时间点，旧记录或缺少可识别事件的派发显示未知。
- **运行日志**查看脱敏审计和错误码。**缓存与清理**先按项目预览，再确认应用。清理范围是有实际回合结束的旧 DSH 缓存、已签收的 Antigravity 缓存、结束至少一分钟的 Codex 运行缓存，以及至少七天、无任务引用且未领取的失效路由。正式任务记录、活跃任务关联数据和用户源码始终保留。

`GET/POST /v2/routing`、`GET /v2/models`、`POST /v2/session/create`、`GET /v2/communications`、`GET /v2/logs` 和 `POST /v2/maintenance/cleanup` 使用本机认证。建会话请求必须包含 `userAuthorized: true`。

## 会话占用与派发保护

`bridge_agent` 的 `discover`、`list`、`get` 会返回 `busy`、`activeTaskCount` 和 `activeTask`。占用只计入该会话接收的、需要回复的已入队、已投递、待更正、待验收任务。最新任务摘要包括任务号、标题、状态、发布者编号、会话标题、宿主及更新时间。空闲会话的计数为 0，摘要为 `null`。

目标被其他发布者占用时，新投递或更正会返回 `recipient/busy`，并显示冲突的发布者和任务标题。目标只有同一发布者的任务时，可以继续发送和更正。若确认需要在其他发布者占用期间投递，可显式传 `forceBusy: true`。它仅允许这次投递，已有任务仍保持原状态。完成闭环、受阻或软删除会从占用计数中移除该任务。

DeepSeek 启动后可检查带认证的 `/health`。其中 `toolRegistrationErrors.codexTools` 和 `toolRegistrationErrors.lifecycleTools` 分别报告两组工具的注册失败原因；`null` 表示该组没有登记错误。工具未显示时优先核对实际加载的插件版本与 `@deepseek-ai/dsh-tools` 宿主版本。

`bridge_agent` 支持 `register/list/get/discover/connect/claim`。同一真实会话复用持久编号，目录用会话标题（`displayName`）展示目标。面向用户报告实际投递阶段，排障时再列出相关编号。登记或领取时用本端真实会话身份。

投递抬头使用 `来自【项目名 · 会话标题（所属端）】的任务：…`。Codex 和 DeepSeek Harness 从发送方会话记录中的工作目录取项目名。Antigravity 使用当前项目或工作区元数据，也可设置 `ANTIGRAVITY_PROJECT_NAME`。Antigravity 在缺标题且本机语言服务地址和 CSRF 凭据可用时查询 `GetConversation`。缺项目名时省略项目部分，缺宿主标题时使用已设别名或“未命名会话”。

bridge_task 的 action 为 create/list/get/edit/delete/restore/send/refresh/correct/complete/confirm/block/close/reopen/import。具体字段和必填项以工具 schema 为准。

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

发送前确认目标已有可投递路由。create 建草稿；list/get 选择准确条目；edit 用 taskId 和刚读到的 expectedRevision 防并发覆盖；send 支持已有草稿或一步创建发送。重试沿用同一 requestId，新意图使用新 ID。冲突先重读，不盲目递增修订。

delete 仅设置可恢复桥列表墓碑；list includeDeleted=true 可查，restore 恢复。底层消息与执行记录保留。不支持底层撤回时明确失败，不将软删除称为撤回。已发送正文修改被拒绝；correct 明确发送新修订更正，不暗示旧消息被改写。refresh 查询可得真实状态；queue 接受不代表已读/完成。import 按明确 legacyTaskId/legacyDirection 导入旧桥记录，不伪造历史成功。

`send` 与 `correct` 默认 `steer`。DeepSeek Harness 使用原生插入，Antigravity 将优先消息放在定向收件箱顶部。`unreadInbox` 提示全部未签收消息，`pendingSteer` 单列优先消息。显式传 `deliveryMode: "queue"` 才使用普通队列的准入规则。

控制台“分工配置”和 `/v2/routing` 可设置 `codexTransport`。默认 `resume` 在后台唤醒目标线程，同一线程的桥接 CLI 按序运行，尚未启动的回合重启后继续排队。可能已经开始的回合会记录为结果不确定，需核对目标会话。选择 `queue` 时，由桌面会话消费普通 Codex 队列。CLI 创建的 `source="exec"` 线程优先尝试 `resume`。若 CLI 在回合开始前报告活动写入冲突，桥接器自动改走 `queue`。查看回执的 `delivery`、`fallbackMode` 和说明识别实际通道。

会话总览的“忙碌”仅统计待执行或有近期进展的派发。当前派发失败、目标停下、完成回合或已回报时会释放占用。默认连续 30 分钟没有观测到进展也会释放，可用 Hub 环境变量 `AGENT_BRIDGE_BUSY_STALE_MS` 设置毫秒阈值。待闭环仍保留原有任务状态，待验收数量可通过 `bridge_agent` 的 `awaitingAcceptance` 字段查看。

在“会话总览”中可以一次释放该接收会话已停下或待闭环的任务，批量操作会跳过仍占用会话的任务。在“沟通与工时”中可以确认结束指定任务。两种操作都保留消息、验收记录和宿主执行进程，任务标为“已释放”并记入审计日志。若需继续，派发者可用 `reopen` 开启新修订。双边闭环仍通过验收流程完成。

有疑问时，接收方先用 `bridge_task(action="send")` 向原发送方澄清，并关联原任务与修订。需要用户明确权限或授权时可直接确认。发送方也无法判断时，由发送方统一询问用户。自询问起 10 分钟内无反馈，由发送方决定按低风险方案推进、收缩范围，或用 `block` 记录待复核项并推进其他工作。超时不会替代明确授权。

单目标会话默认可积压 3 条尚待消费的普通投递。超限返回 `recipient/queue-full` 并显示条数。等待目标消费或确认收件后可用原 `requestId` 重试。Steer 可绕过普通队列上限，跨发布者仍遵守现有 `recipient/busy` 占用检查。软删除任务无法撤回已经投递的消息，也不会释放该消息占用的名额。控制台可修改上限，服务可用环境变量 `AGENT_BRIDGE_MAX_QUEUED_PER_TARGET` 设置尚未保存设置时的初始值。

complete 必须提供实际 evidence，只是提交本修订完成报告，不是工具自己证明测试通过。双方检查证据后各自 confirm，verdict 为 accepted/rejected，拒绝给 reason。双方确认必须指向同一修订；单方完成、单方确认、旧修订确认不能提前闭环；close 不绕过前提。

双方确认后自动向对方发送一次闭环通知，含任务 ID、修订、事件 ID、replyRequired=false：“本任务已验收并完成双方确认，现已闭环，后续无需回复”。收到后停止本任务追问；禁止再次回执、确认或新建确认任务。重试沿用事件 ID。闭环不关闭聊天，不影响其他任务；新问题或高修订使用 reopen 并说明 reason，不静默丢弃。

## 身份能力密钥与安全边界

首次 register 创建身份时仅返回一次 agentKey。请在自己的会话、本机私有状态中保留该能力密钥；所有 bridge_task 操作（包括 list/get）都必须同时提供 actorId 与 agentKey。修改已注册身份的 alias 也必须提供正确密钥。示例中的 agentKey 字符串 PLACEHOLDER 必须替换为自己的真实密钥，不能直接执行占位值。

同 session 的后续查询或重复登记仅返回公开编号，不再次泄露密钥。丢失 agentKey 不能靠查询编号或重复登记取回；不要将对方 agentKey 用作路由参数。密钥不要发给对方、写入任务正文、审查材料、日志或 GitHub。编号是持久路由映射，不是可信宿主 session 认证；真实 sessionId 仍由调用者提供，登记前必须自行核对宿主当前会话。

可使用独立 Hub 或内嵌 Hub。autoNotify 和旧版 Codex Stop hook 保持禁用，完成、确认与闭环通知由 lifecycle 负责。Antigravity 插件的 PreInvocation 和 Stop Hook 会在本会话有未签收消息时提示先查看并签收。正常收尾时若仍有在途任务等待回复且无后台任务运行，会提示先启动 `watch-inbox.mjs`。

## 全新会话的首次调用顺序

1. 发起会话自行 `register` 并私存密钥。
2. 用 `discover` 核对目标的真实会话标题。目标未登记时，在用户授权后用 `connect`、`userAuthorized: true` 和选定的 `side/sessionId` 创建公开路由。
3. 使用自己的凭据和目标路由发送。接收会话用 `claim` 或首次 `register` 领取自己的密钥。

当前 DSH 投递封装上限是 **4000 字符，包含桥接生成的头信息**，可用正文空间小于 4000。长说明、diff 与证据应写入双方确实可访问的文件，在正文给简短摘要、准确路径与验收要求；不能假定对方能读取共享范围之外的本机路径。先确认对方访问权限，必要时使用经授权的共享位置。超限失败后缩短材料并按实际投递状态重试，不把失败报告成成功。

bridge_agent list/get 是回环 token 保护下的公开只读名录，提供路由和任务占用元数据。所有 bridge_task 操作（包括任务 list/get）及修改身份别名均要求自己的 agentKey。
更正重试：correct 必须提供 reason、requestId 和首次操作时的 expectedRevision。一次更正意图始终沿用同一 requestId；重复调用返回当前条目，不重复投递；同一 ID 对应不同正文会冲突。结果不确定先查事件，不能换 ID 盲重发。

更正投递的确定失败（definitive，明确未发送）会向调用方抛错；可用同一requestId安全重试，不会建立新修订事件。不确定结果（uncertain）禁止盲重发，应先核对任务事件与对方记录。

## 主动回报与开放期读取

新版任务通过 `bridge_task(action="send")` 向投递头中的原发送方主动回报，并关联原任务号和修订。Antigravity 的收件确认与双边验收是独立操作。

`open-local` 允许任务参与者用本人凭据查阅开放任务正文、历史、证据和本机传输记录。运行状态、阅读内容、主动回报和双边验收分别记录。经本机管理凭据登录控制台，可查看 Hub 范围内的任务记录。

旧 `deepseek_task` 需要当前真实 Codex thread UUID。旧 schema 不支持 `replyThreadId` 时可在正文单独一行提供 `[Agent Bridge Reply-To: codex <UUID>]`。旧版 DSH 回报可以用 `codex_task(thread=<该 UUID>, delivery=queue, message=<实际进度或结果>)`。收到 `replyRequired=false` 的通知无需回复。

发现推送异常时按恢复手册核对路由、回执与宿主事件。

## 双端兼容入口与导入

DSH 的 `codex_task` 只执行发送。`codex_result` 立即查一次结果。Codex 的 `deepseek_result` 默认 `waitMs=0`，显式正值用一次 `POST /tasks/{id}/wait` 等待状态变化，最多 30000 ms。结果可以包含当前可读取的回复，尚无回复时为 `reply=null`；状态等待不等同于等待对方主动回报。

新版运行时为 Codex 出站任务另存 status.json。旧记录若只有混合正文的 meta.json，则未闭环状态显示 unknown，不能为了补状态读取旧 meta.json / reply.txt。原记录保留不改写，闭环后才可按任务核验归档。

import 只迁移旧任务指向与状态，不复制源标题、正文或嵌套回报；不能把未闭环内容变成“自己拥有的正文”。旧数据原地保留，主动消息与双边验收仍按真实证据进行。legacy owner 的 summary 仅对带独立 status.json 的新记录可查询；只有旧 meta.json 的记录显示 unknown，未闭环时不读取旧混合正文，因此无法恢复其中的 summary。

`codex_threads` 与 `bridge_agent discover` 共用 Codex 线程元数据入口，使用会话索引、rollout 会话头和近期模型元数据。

deepseek_report_turn_end 已禁用为兼容空操作：不读 rollout、不发 HTTP、无自动消息。不得用它回复闭环通知。
