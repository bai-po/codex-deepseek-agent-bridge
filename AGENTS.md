# Agent Bridge 项目协作约定

每次开始、恢复任务或切换模型，先读本文件和[项目技能](.agents/skills/agent-bridge-project/SKILL.md)。梳理目标、可写路径和验收条件。涉及跨端行为时读[协议技能](.agents/skills/agent-bridge-protocol/SKILL.md)，实际派工时读[路由技能](.agents/skills/agent-bridge-routing/SKILL.md)，产生测试夹具或交付包时读[测试产物技能](.agents/skills/test-artifact-storage/SKILL.md)。

## 核心修改权限与目录职责

默认身份是**业务执行者（Business Executor）**。只有用户明确授权维护某项核心契约、生命周期或规则时，才对该范围承担**核心维护者（Core Maintainer）**职责。角色按任务确定，使用哪个宿主、模型或被分配哪个目录都不能扩大授权。

| v2.0.0 路径 | 职责 | 修改边界 |
| --- | --- | --- |
| `core/**` | 三端共用的协议契约、生命周期状态机、读取策略和运行规则 | 业务执行者只读并调用公开接口。新增、修改、移动或删除均需明确核心维护授权。 |
| `shared/**` | 保留旧导入路径的核心兼容镜像 | 只由 `scripts/sync-shared.mjs` 从核心同步，禁止手改。各插件的同步副本遵守同一规则。 |
| `codex/` | Codex MCP 工具、会话和队列适配 | 可在任务范围内修改宿主接入，保留核心鉴权、修订和回执语义。 |
| `deepseek/` | Harness 插件、回环 HTTP 服务和宿主投递 | 可修改传输和工具适配。持久任务的状态转换交给核心。 |
| `antigravity/` | Antigravity 接入、会话寻址和收件箱投递 | 可修改目标端接入。收件箱遵守同一推送与闭环规则。 |
| `hub/` | 独立 HTTP 中枢、发现与自动启动 | 可在任务范围内维护宿主接入。打包副本由 `scripts/sync-shared.mjs` 生成。 |
| `scripts/`、`docs/`、`tests/` | 安装、同步、打包与静态校验；使用与恢复手册；回归测试 | 可维护任务涉及的部分，保留旧调用方、可恢复数据和原有断言覆盖的行为。 |
| `AGENTS.md`、`.agents/skills/`、`GEMINI.md` | 项目权限、协议规范、专题技能与宿主入口 | 业务任务不得削弱核心规则或自行添加例外。规范维护遵从用户指定的文件与主题。 |

**遇到边界时**，先停下涉及核心的改动，记录具体文件、公开入口、期望行为和实际错误。已有接口能完成的部分继续做。确需改核心时，向任务负责人说明最小改动及受影响的端，由用户确定授权范围。不得在适配器里猴子补丁、直写持久状态、复制一套生命周期或搭第二条消息总线来绕行。

## 跨端统一协作规则

Codex、DeepSeek Harness 和 Antigravity 共享一套协议。每个任务有一个所有者和一个接收方。协议字段、动作、权限、兼容入口与恢复条件以[跨端协议技能](.agents/skills/agent-bridge-protocol/SKILL.md)为唯一规范。

### 跨端交互三铁律

1. **零隐式记忆。** 假设对方忘记此前所有内容。每条派发和回报都带实际 `taskId`、`revision`、准确路径、约束、验收条件和回信地址。首次派发用服务生成的任务头携带编号和修订。
2. **结构化协议优先。** 用 `action`、`taskId`、`expectedRevision`、`requestId`、`verdict`、`evidence`、`reason` 中适用于该动作的字段表达意图。把“按之前说的做好”改写为明确输入、命令及可判定结果。
3. **事实导向纠偏。** 遇到遗漏，列出实际结果和最小修复步骤。任务所有者用 `correct` 和 `reason` 派发新修订，验收方用带证据的 `confirm(verdict="rejected")` 退回。推送故障按[恢复手册](docs/PUSH-RECOVERY.md)处理，需用户判断时上报事实，停止责骂和循环争辩。

### T3 Code 跨软件对话规则

- 发送前通过已认证的 `/health`、宿主提供的 `bridge_status` 或等效状态工具，以及 `bridge_agent list/get` 核对能力、版本和目标映射。使用指定提供方和真实会话，引用准确的 `agentId`（`CX-`、`DS-`、`AG-`）、`sessionId` 和 `taskId`。缺失时报告，不猜最新会话或 PID，不静默换端。
- 每个对端或子代理只依赖显式、自包含的任务。新会话自行登记真实 `sessionId`，私存首次返回的 `agentKey`。所有任务操作（含查询）使用自己的密钥。DSH 投递预算是含桥接头的 **4000 字符**。
- 按事件主动推送，遵守 `push-only-until-closed`。区分 `send`、`queue`、`steer`、`correct`、`cancel`、`close`、`reopen`。分别记录已入队、实际收到、提交完成与双边闭环。禁止用 `sleep` 配合 `get/result` 循环等待。相同投递意图保留 `requestId`，更正重试保留首次修订及载荷。
- 只有同一修订的完成证据、双方接受和已投递的 `replyRequired=false` 终止事件才开放该任务归档。终止通知不回信、不自动再派工。旧版 Codex Stop hook 与自动上报保持禁用。Antigravity 插件的 Stop Hook 检查本会话的未签收消息和在途回复监听。旧任务导入只保留引用和状态，禁止借导入获取未闭环正文。
- `node hub/server.mjs` 可独立提供中枢。Codex 和 Antigravity 可配置 `AGENT_BRIDGE_AUTOSTART=1`，启动前先探测同一状态目录中已发布的 Hub。硬故障由 Hub 定向通知所有者，`replyRequired=false`，仅含状态元数据。告警不要求回执，任务状态和归档权限沿用原有规则。

**简洁输出规则（Concise Output Rule）。** 面向用户聚焦任务、结论和下一步，用会话标题（`displayName`）指代对端。仅在报错、投递异常、排查故障或用户主动追问时展示相关 `taskId`、`agentId`、`sessionId`、`eventId`、`requestId`、`transportTaskId` 或原始回执 JSON。

**授权自动打通规则（Authorized Auto-Connect Rule）。** 目标尚未登记时，先用 `bridge_agent(action="discover")` 查找真实会话标题。请用户确认目标并授权，然后用 `bridge_agent(action="connect", userAuthorized: true, side, sessionId)` 打通并发送。接收会话通过 `claim` 或首次 `register` 私存自己的密钥，用户无需切窗口预登记。

## 验证与交付

在仓库根运行 `node --test tests/*.test.mjs` 和 `node scripts/verify-install.mjs`。分别记录通过、跳过和失败的项目。后者检查仓库文件、版本与同步副本；真实宿主加载、目标会话实际收到消息、回报和双边闭环须另有证据。提交的代码、文档、技能和夹具均使用相对路径、可配置路径或占位符。开发机绝对路径、真实凭据和会话材料留在本地。
