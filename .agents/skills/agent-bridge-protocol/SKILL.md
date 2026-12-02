---
name: agent-bridge-protocol
description: 在 Codex、DeepSeek Harness 与 Antigravity 之间登记身份、派发或回报任务、处理投递重试、验收闭环及维护协议兼容性时使用。
---

# 三端任务桥协议（v2.0.0）

三端使用同一核心状态机。每个任务绑定两个不同端的参与者，`ownerId` 发起，`recipientId` 接收。这两方对同一修订验收；第三端没有该任务的查询或确认权。以下规则也适用于适配器、旧入口和恢复操作。具体调用须使用已加载工具公开的 schema。

`node hub/server.mjs` 可单独提供本机中枢。Codex 和 Antigravity 的 MCP 配置通过 `AGENT_BRIDGE_AUTOSTART=1` 在找不到现有服务时启动它。两种模式共用 `endpoint.json` 和 `token`，状态目录按 `AGENT_BRIDGE_HOME`、`DSH_AGENT_BRIDGE_HOME`、`~/.dsh/agent-bridge` 的顺序确定。独立模式在 `/health` 中公开 `hubMode: "standalone"` 和 DSH peer 可用性。

## 发送前发现能力并核对身份

| side | 持久编号前缀 | 由本端从宿主核对的 sessionId |
| --- | --- | --- |
| `codex` | `CX-` | 当前 Codex thread UUID |
| `deepseek` | `DS-` | 当前 Harness 会话 ID |
| `antigravity` | `AG-` | 当前 Antigravity conversation ID，可由宿主的 `ANTIGRAVITY_CONVERSATION_ID` 提供 |

1. 检查已认证的回环 `/health` 或宿主公开的 `bridge_status` / `deepseek_status`，核对服务、工具、目标方向与版本。新客户端先检查 `health.readPolicy`。旧服务未声明 `push-only-until-closed` 时返回 `bridge/upgrade-required`，升级前停止调用任务结果和 v2 任务端点。DSH 的 `toolRegistrationErrors.codexTools` 和 `toolRegistrationErrors.lifecycleTools` 分别报告两组工具的注册错误，值为 `null` 表示该组无登记错误。有错误时核对实际加载的插件和 `@deepseek-ai/dsh-tools` 版本。
2. 每端自行 `bridge_agent(action="register")`，用当前真实 `sessionId`。宿主适配器可注入 `side`。同端同会话复用编号，新会话重新登记。缺 ID 时先向宿主或用户核实，禁止猜最新会话、PID、别名或借用其他聊天的编号。公开编号只用于寻址，宿主会话身份仍需调用者核对。
3. 首次创建身份时私存一次性返回的 `agentKey`。重复登记和名录查询无法找回它。带回环 token 的 `bridge_agent list/get` 无需能力密钥，只公开编号、side、sessionId、alias 等路由信息。修改已登记别名要出示对应密钥。所有 `bridge_task` 动作，包括 `list/get`，均用自己的 `actorId` 和 `agentKey`。禁止把 token、密钥或哈希交给对端、写入消息、报告、日志或仓库。
4. 用 `discover` 获取真实会话标题及公开路由元数据。用户授权后用 `connect` 创建待领取路由，即可用返回的编号发送。待领取路由的 `claimed=false`，仅接收端用真实会话身份 `claim` 或首次 `register` 时获得一次私钥。跨软件发送使用用户指定的目标和提供方，切换目标或提供方须获得授权。

**简洁输出规则（Concise Output Rule）。** 面向用户聚焦任务、结论和下一步，用会话标题（`displayName`）指代对端。仅在报错、投递异常、排查故障或用户主动追问时展示相关 `taskId`、`agentId`、`sessionId`、`eventId`、`requestId`、`transportTaskId` 或原始回执 JSON。

**授权自动打通规则（Authorized Auto-Connect Rule）。** 目标尚未登记时，先用 `bridge_agent(action="discover")` 查找真实会话标题。请用户确认目标并授权，然后用 `bridge_agent(action="connect", userAuthorized: true, side, sessionId)` 打通并发送。接收会话通过 `claim` 或首次 `register` 私存自己的密钥，用户无需切窗口预登记。

## 跨端交互三铁律

1. **零隐式记忆。** 按“对方会忘记一切”准备每条派发和回报。写全 `taskId`、`revision`、双方编号和会话、回信地址、目标、允许修改的准确路径、输入范围与可验证的验收条件。首次 `send` 可由服务生成任务头，接收方和后续报告沿用头中的实际编号、修订和事件 ID。回报附本次结论、已执行的命令及实际结果。每条消息单独可执行，无需父会话历史。
2. **结构化协议优先。** 不指望对端从寒暄、暗示或“照上次办”推导意图。工具里填适用于本动作的 `action`、`taskId`、`expectedRevision`、`requestId`、`verdict`、`evidence`、`reason`。文件范围、命令、预期输出和回信地址用明确的键值写进正文。仅在 schema 声明的位置传工具参数，勿为便利私加顶层字段。
3. **事实导向纠偏。** 对偏差指出“哪个文件或命令、实际结果、预期结果、最小修复”。所有者用 `correct` 给出完整替代内容和原因，由服务生成新修订。验收阶段按 `confirm(verdict="rejected", evidence=...)` 给出事实、原因与修复步骤。通道故障走[推送恢复](../../../docs/PUSH-RECOVERY.md)，无法继续时向用户报告。禁止辱骂、反复训斥或在两端循环争论。

## 动作、状态与重试

| 动作 | 调用条件与可观察结果 |
| --- | --- |
| `create / list / get` | 指定另一端已登记的接收方创建草稿。列表按参与者过滤，用返回的准确编号选择任务。 |
| `edit / send` | 所有者用最新 `expectedRevision` 修改草稿、按编号发送；也可用 `recipientId`、`title/content`、稳定 `requestId` 一步创建并发送。已发送正文只能显式更正。 |
| `queue / steer` | 宿主传输模式。默认排队；仅在目标支持且任务明确要求干预进行中的工作时使用 steer。不得对活动 Codex 聊天用 `exec resume` 抢占 writer。 |
| `refresh` | 按需刷新指定任务的传输元数据。分别记录入队、实际到达、已读、已回报、已完成和已闭环，只有观察到的阶段可声称达成。 |
| `correct` | 所有者针对已发送的开放任务提交完整更正、`reason`、首次调用时的 `expectedRevision` 和稳定 `requestId`。核心递增修订，清除先前完成与确认，产生新的更正事件。原聊天保留旧消息。 |
| `delete / restore` | 所有者软删除、恢复列表条目。用 `list(includeDeleted=true)` 查墓碑。底层消息、排队和执行记录保留。 |
| `cancel` | 只有宿主实际支持时，按传输任务编号请求取消，并报告真实结果。队列中的消息可能已消费。不得把删除、取消或停止运行当作验收。 |
| `complete / confirm / close` | 所有者以实际证据提交完成；双方分别确认；由核心验证终止事件。见下节。 |
| `reopen` | 所有者给出 `reason` 和当前修订，显式开启新修订，清空完成与确认，重新执行开放期读取策略。 |
| `import` | 所有者以明确的旧任务编号及方向登记引用，保留旧记录。见兼容规则。 |

`queue`、`steer` 是投递方式，`cancel` 的入口取决于宿主，调用前检查实际能力，勿作为通用 `bridge_task.action` 传入。状态变更按 schema 和生命周期提供 `taskId`、`expectedRevision` 及相应字段。修订冲突时只读一次必要元数据，核对后决定新操作，禁止猜修订号覆盖。

直接发送与更正以同一意图、同一 `requestId` 重试，保持目标和载荷一致。相同 ID 绑定不同请求会冲突。更正重试即使已产生新修订，也沿用首次的 `expectedRevision`。已接受的重复请求返回当前条目；确定未发送（`definitive`）的失败抛错，按指示可重试原事件。结果不确定（`uncertain` 或在途）先核对事件、传输元数据或目标端主动确认的收件事实，禁止换 ID 或盲重发。新意图才使用新 ID。

## 主动回报与 Antigravity 收件箱

- 开放任务的进度、结果与必要证据由作者主动投递到明确的回信会话。自己聊天里的答复、落盘报告、工具成功或写下 DONE 都不能代替投递。接收方等宿主事件，不以 `sleep`、反复 `get/result`、文件时间戳或会话扫描等待。
- 三端生命周期信封的 `header` 含 `side`、`agentId`、`taskId`、`revision`、`event` 和 `replyRequired`。需要回报时，用自己的凭据向头中已核实的发送方编号定向 `bridge_task send`，在回报正文引用原任务号和修订，区分回报自身的投递编号。终止通知不附回信地址，按头中的 `replyRequired=false` 停止。
- 兼容的 Codex → DSH 投递使用发送方真实 thread UUID 作回信地址；旧 `deepseek_task` 传 `replyThreadId`，旧 schema 无此字段时在 `summary` 单独一行写 `[Agent Bridge Reply-To: codex <UUID>]`。DSH → Codex 按已登记接收方的 `sessionId` 寻址，不设置 `replyThreadId`。DSH 可用 `codex_task(thread=<派发方真实 UUID>, delivery=queue, message=<含任务号和结论的回报>)` 主动回报，Codex 可用 `deepseek_task` 主动发送。禁止将旧 Codex UUID 字段用于 Antigravity。
- Antigravity 可登记本机回环 HTTP `deliveryEndpoint`，更新已登记地址须用自己的密钥。直接推送获端点接受时记录 `delivered`；未配置或端点未确认时，桥将同一事件写入该接收方的持久收件箱，回执为 `queued`。按收件人和事件去重，处理时识别 `messageId`。两种回执都不能证明宿主已唤醒或已执行。
- `bridge_inbox`（`POST /v2/inbox`）只允许用自己的 `AG-` 编号和 `agentKey` 消费已经主动推给该编号的信封。`list` 取本端待处理消息，`wait` 可按需做一次最长 30000 ms 的事件等待，`ack(messageId)` 幂等记录本地收件。收件确认不发对端消息、不提交任务验收。对 `replyRequired=false` 的信封同样只做本地收件处理。禁止遍历其他会话或循环调用 `list/wait` 模拟宿主唤醒。
- DSH 投递封装上限是 **4000 字符（包含桥生成的头信息）**。给头部留出空间。长指令、diff 或预先授权的输入可放在双方可访问的共享路径，正文写明摘要、准确路径及验收要求。长回报可分条主动推送结论和必要证据。超限时核对是否实际发送，再缩短内容并按请求幂等约束处理。

- Hub 从 DSH 的回合失败、超时、重启中断和桥所跟踪的 Codex CLI 失败检测硬故障。它向原任务的 `ownerId` 推送 `alert` 事件，包含任务号、修订、接收方编号、安全错误码和时间。告警的 `replyRequired=false`，同修订同错误码的已接受告警去重。无需回信或自动派工，任务维持原状态，归档仍由双方验收控制。
- 自动检测使用传输状态，无需模型生成。已入 Codex 队列后的宿主回合故障需要宿主显式上报。回环 `POST /v2/alert` 可由运行时使用桥 token，或由任务接收方使用自己的 `actorId` 和 `agentKey` 上报，只接受任务标识和错误码。

## 开放期视图与双边闭环

`push-only-until-closed` 适用于 `list/get/refresh` 及所有变更回执。参与者可查归属、修订、事件阶段和有限传输元数据，作者可见自己写的内容。隐藏对方标题、正文、历史正文、完成或拒绝证据，以及嵌套回执与错误中的正文。收到定向主动消息是开放期取得对方回报的途径；等待超时、工具不可用或拥有文件权限都不能成为读取对方会话、日志或报告的理由。

1. 接收方主动推送实际结果。任务所有者核实后用 `complete` 提交本修订真实 `evidence`，进入 `awaiting_acceptance`。该动作会清空此前确认。工具返回成功只说明证据已提交。
2. 双方各用自己的身份独立核查同一修订并 `confirm`，均须提供 `verdict` 和 `evidence`。拒绝时将原因写入证据并给出可执行的修复条件，进入 `needs_changes`。单方完成、旧修订的确认、传输状态 `queued/running/done/error` 或单次 turn 结束都不能关闭任务。
3. 同修订具备完成证据和双方 `accepted` 后，核心向另一方发送一次带任务号、修订号、事件 ID、`replyRequired=false` 的闭环通知；重试沿用事件 ID。`close` 同样检查前提。只有服务验证 `closed`、关闭时间、上述完成/确认及该修订被传输层接受的终止事件，才开放这一个任务的 `closed-archive`。队列接受终止事件仍不证明人已阅读。禁止虚假验收以解锁归档。
4. 收到 `replyRequired=false` 即停止本任务的自动回复、确认、追问和派工。其他任务与聊天可继续。新问题需要继续此任务时用 `reopen` 说明原因，归档视图重新隐藏。禁止两端自动逐级转派或生成“确认已确认”的任务。

## 旧入口与故障恢复

- DSH 的 `codex_task` 只发送，兼容的 `waitMs` 不开启读回。`codex_result` 立即查一次状态，忽略等待参数。Codex 的 `deepseek_result` 默认 `waitMs=0`；显式正值只发一次 `POST /tasks/{id}/wait`（最长 30000 ms）等待状态变化。开放任务的 `reply=null`，仅闭环后可定向读归档。
- `import` 按 `legacyTaskId`、`legacyDirection`（`codex-to-deepseek` 或 `deepseek-to-codex`）核验所有者与来源，仅迁移引用及状态，保留旧数据。禁止复制旧标题、正文、嵌套回报，或借所有者可读权限洗出内容。旧出站记录若有独立 `status.json`，可查状态及 legacy owner 的 summary。只有混合正文的 `meta.json` 时，开放期状态记 `unknown`，不读 `meta.json` 或 `reply.txt` 补值。
- `codex_threads` 和 `bridge_agent discover` 共用头部元数据入口。Stop hook、`autoNotify` 均禁用；`deepseek_report_turn_end` 是兼容空操作，不读 rollout、不发 HTTP 或自动消息。闭环通知和硬故障告警由生命周期生成。
- 推送未到达时保留任务号、目标与回信会话、修订及事件 ID。只检查认证、endpoint 配置、工具注册和运行/投递元数据，诊断日志仅提取连接错误。运行中等待事件，一次观察超时不触发重发、换会话或重启。仅在状态变化、明确失败或用户要求时复查。确需重载宿主先保护会话、确认无工作运行。无法解释时向用户报告“尚未收到主动消息”和具体错误，保留任务与旧版本。[完整恢复步骤](../../../docs/PUSH-RECOVERY.md)
