# Tri-Party Agent Bridge（三端任务桥）

> **一句话介绍**：把你电脑上的 **Codex（GPT）**、**DeepSeek Harness（DSH）** 和 **Antigravity（Gemini）** 连成一支本地协作小队——谁擅长什么就把任务直接派给谁，本地中枢负责转交、盯进度、防死循环，全程在 `127.0.0.1` 本机完成，**0 额外模型 token 消耗**。

兼容目标：DeepSeek Harness `0.2.2-rc.5`、Codex Desktop `26.1120` / `codex-cli 0.167`，以及支持 stdio MCP 插件的 Antigravity。

## 简易架构图

> 本插件的多端会话协同与任务流转方式参考了 **T3 Code** 的跨软件会话协作理念（真实会话寻址、结构化派发与显式验收闭环）。

```mermaid
flowchart LR
  User["你（任意一端下达任务）"] --> AG["Antigravity (Gemini)<br/>MCP 插件 + 收件箱"]
  User --> CX["Codex (GPT)<br/>MCP 插件 + 队列投递"]
  User --> DS["DeepSeek Harness (DSH)<br/>原生工具 + 会话控制"]

  AG <-->|"127.0.0.1 回环 HTTP<br/>本机自动缓存密钥"| Hub["本地中枢 Agent Bridge Hub<br/>独立自启 / DSH 内嵌<br/>0 Token · 路由 · 生命周期 · 防无限回滚"]
  CX <-->|"127.0.0.1 回环 HTTP<br/>本机自动缓存密钥"| Hub
  DS <-->|"同机接入 / 内嵌"| Hub

  Hub -.->|"目标停下提示 / 受阻熔断提醒<br/>(replyRequired=false)"| AG
  Hub -.->|"目标停下提示 / 受阻熔断提醒<br/>(replyRequired=false)"| CX
  Hub -.->|"目标停下提示 / 受阻熔断提醒<br/>(replyRequired=false)"| DS
```

## 核心亮点（通俗版）

1. **三端自由互派，不开 DSH 也能用**：内置独立本地中枢（`hub/server.mjs` + `AGENT_BRIDGE_AUTOSTART=1`），哪怕没开 DeepSeek Harness，Codex 和 Antigravity 也能直接互通。
2. **用会话标题认人，不再刷屏一堆编码**：界面与汇报默认用真实会话标题（`displayName`）指代对端，只说进展、结论和下一步，出错排障时才展示内部编号。
3. **一次授权自动打通，不用切窗口预登记**：目标会话还没接进来时，助手先列出真实标题请你确认，你点头后自动打通并发送，接收端自动领取并本地缓存密钥（不怕会话变长或重启丢失凭据）。
4. **目标停下自动提醒 + 防无限回滚熔断**：对方停下但任务没回报时，中枢自动提醒发起方自查；支持显式标记受阻（`block`），连续退回/更正达上限（默认 3 次）自动熔断停转，防止两端 AI 无限来回改死循环。
5. **同机协同可按需互看**：默认仍走主动推送协作，但在同一台电脑上允许按需查看开放任务正文、回报证据与本机会话记录。

## 快速上手（3 步）

1. 按[安装指南](docs/INSTALL.md)启用要使用的两端，在当前助手窗口直接说：“把这个任务发给 Codex/DeepSeek 的某个会话”。
2. 助手自动查找真实会话标题；目标尚未打通时，确认标题并授权即可自动打通并派发。
3. 进度按会话标题与状态汇报；若对方停下或多次退回触发熔断，发起方会立刻收到提示；双方确认同一修订即可闭环。

## 工作方式

本机 HTTP Hub 提供路由身份和持久任务状态。可使用 DeepSeek Harness 内嵌 Hub，也可用 `npm run hub`（`node hub/server.mjs`）独立运行。Codex 与 Antigravity 的 MCP 配置启用了 `AGENT_BRIDGE_AUTOSTART=1`，发现不到运行中的 Hub 时会启动独立 Hub，两端可在 Harness 关闭时互发任务。Antigravity 通过持久化的定向收件箱或本机 HTTP 回调接收推送。

两种模式共用 `endpoint.json` 和 `token`。可用 `AGENT_BRIDGE_HOME` 指定状态目录，兼容 `DSH_AGENT_BRIDGE_HOME`，默认使用 `~/.dsh/agent-bridge`。独立 Hub 监听 `127.0.0.1`，可用 `AGENT_BRIDGE_PORT` 指定端口，默认由系统分配。Harness 启动时发现同目录的独立 Hub，会作为 DeepSeek 投递端接入。

- [安装、卸载与回滚](docs/INSTALL.md)
- [三端协议](.agents/skills/agent-bridge-protocol/SKILL.md) · [兼容工具示例](docs/USAGE.md)
- [Codex 手册](codex/MANUAL.md) · [DeepSeek 手册](deepseek/MANUAL.md) · [Antigravity 手册](antigravity/MANUAL.md)
- [测试范围和限制](docs/TESTING.md)

队列接受不证明已读、回复或验收通过。删除仅隐藏可恢复的桥接列表条目，不撤回聊天消息。双方确认同一修订后只发一次无需回信通知，接收方不再回执。

运行时使用 Node.js 22+ 内置模块，DeepSeek 插件由 Harness 提供 `@deepseek-ai/dsh-tools`。Windows 安装器使用 PowerShell 7+。运行 `npm test` 和 `npm run verify` 检查仓库，真实宿主加载及交付需要单独验证。仓库采用 MIT 许可。[项目仓库](https://github.com/bai-po/codex-deepseek-agent-bridge)

## 安装 Antigravity

保存工作并退出相关宿主，在仓库根目录运行下列命令。默认目录是 `~/.gemini/config/plugins/agent-bridge`，可用 `-AntigravityPluginDir` 指定。安装器备份已有桥接插件，再核对新版本和文件。

```powershell
pwsh -File scripts/install.ps1 -Target Antigravity -HostStopped
pwsh -File scripts/install.ps1 -Target All -HostStopped
```

`Both` 仍表示安装 Codex 和 DeepSeek。添加 `-DryRun` 可查看计划。在 Antigravity 用 `bridge_status`、在 Codex 用 `deepseek_status` 检查连接和各端能力。

## 分层运行时

参照 BlockLoom 的分层方式，`core/` 定义三端共同的契约、生命周期、读取策略和规则。`node scripts/sync-shared.mjs` 将所需模块同步至 `shared/` 与各端 `lib/`，保持旧导入路径并让插件独立部署。`node scripts/verify-install.mjs` 校验版本、安装文件与镜像字节。

维护规则从 [AGENTS.md](AGENTS.md) 进入，Antigravity 同时使用 [GEMINI.md](GEMINI.md)。[四份项目技能](.agents/skills/) 分别维护项目边界、三端协议、派工路由和测试产物。

## 跨端交互三铁律

1. **零隐式记忆。** 每条派发和回报写清目标、修改范围、真实任务编号、修订、验收条件与回信地址。
2. **结构化协议优先。** 在工具字段里明确动作、修订、稳定的 `requestId`、验收结论和证据。正文写准确路径和可验证的结果。
3. **事实导向纠偏。** 报告实际结果、预期结果和最小修复。所有者走 `correct`，验收方用带证据的 `confirm`。

## T3 Code 跨软件规则

- 派发前核对用户授权、工具能力、目标端与真实会话。使用已登记的目标编号。
- 分别报告入队、收件、回报和双边验收。使用桥接工具发回真实结果，沿用同一次操作的 `requestId`。
- 推送故障只检查状态、路由和事件元数据。等待主动到达的消息，闭环通知无需对端回信。


首次身份登记只返回一次能力密钥 agentKey，后续查询/重复登记不泄漏密钥。所有 bridge_task（含 list/get）需要 actorId 与 agentKey；修改 alias 也需要密钥。将自己的密钥保存在自己会话的本机私有状态，不发给对方，不写入 GitHub；丢失不能靠查编号取回。编号不构成可信宿主 session 认证，真实 sessionId 由调用者提供并核对。

任务列表参数示例（PLACEHOLDER 必须换成自己的密钥）：

```json
{"action":"list","actorId":"<自己的agentId>","agentKey":"PLACEHOLDER","includeDeleted":false}
```

Stop hook 和 `autoNotify` 保持禁用。Hub 根据传输事件检测 DSH 回合失败、超时或重启中断，以及桥接所跟踪的 Codex CLI 失败，无需模型生成或读取会话正文。同一任务、修订和错误码只推送一次已接受的 `replyRequired=false` 告警给发起方。告警只含状态元数据，任务保留原状态，归档仍由双方验收解锁。

## 全新会话的首次调用顺序

1. 发起会话用 `bridge_agent(action="register")` 登记自己的真实会话，私存首次返回的 `agentKey`。
2. 用 `discover` 核对目标会话标题。用户批准后，以 `connect`、`userAuthorized: true` 和选定的 `side/sessionId` 为尚未登记的会话建立公开路由。
3. 用自己的 `actorId/agentKey` 和目标的 `recipientId` 发送。接收会话用 `claim` 或首次 `register` 领取自己的密钥。已领取的密钥只发放一次。

当前 DSH 投递封装上限是 **4000 字符，包含桥接生成的头信息**，可用正文空间小于 4000。长说明、diff 与证据应写入双方确实可访问的文件，在正文给简短摘要、准确路径与验收要求；不能假定对方能读取共享范围之外的本机路径。先确认对方访问权限，必要时使用经授权的共享位置。超限失败后缩短材料并按实际投递状态重试，不把失败报告成成功。

`discover/list/get` 由回环 token 保护，只返回公开会话和路由元数据。`connect` 也只返回公开路由。私有密钥由接收会话领取，用于任务操作和更新已登记的身份资料。
更正重试：correct 必须提供 reason、requestId 和首次操作时的 expectedRevision。一次更正意图始终沿用同一 requestId；重复调用返回当前条目，不重复投递；同一 ID 对应不同正文会冲突。结果不确定先查事件，不能换 ID 盲重发。

## 未闭环只接受主动消息

三条跨端路径沿用 `push-only-until-closed`。新版任务通过结构化投递头寻址回报。Antigravity 的 `bridge_inbox` 提供 `list`、一次最长 30 秒的 `wait` 与本地 `ack`，只处理已推送到本编号的消息。收件确认和双边验收是独立操作。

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
