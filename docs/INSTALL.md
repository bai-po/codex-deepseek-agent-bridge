# 安装、升级、卸载与回滚

运行时需要 Node.js 22+。Windows 安装使用 PowerShell 7。Windows PowerShell 5.1（系统自带 `powershell.exe`）不兼容安装器，请通过 `pwsh` 执行。只需准备所选目标的宿主。使用 Codex 时，其 CLI 需要支持插件与 marketplace 的 JSON 命令。

v2.0.0 的兼容目标为 DeepSeek Harness 0.2.2-rc.5、Codex Desktop 26.1120 系列 / codex-cli 0.167 系列，以及支持插件目录与 stdio MCP 的 Antigravity。其他版本可按下方验收步骤检查。各端之间可以选择独立或内嵌 Hub。

从 v2.0.0 发布包解压后进入根目录，或在源码仓库检出发布页指定的标签或完整提交。发布前使用当前候选工作副本。先校验文件，再按目标查看计划。

```powershell
node scripts/verify-install.mjs
pwsh -NoProfile -File ./scripts/install.ps1 -Target Antigravity -DryRun
# 保存工作并暂停相关宿主后执行
pwsh -NoProfile -File ./scripts/install.ps1 -Target Antigravity -HostStopped
```

| 安装目标 | 准备和安装位置 |
| --- | --- |
| `Codex` | 准备 Codex CLI，可用 `-CodexCommand` 指定。 |
| `DeepSeek` | 准备 Windows Harness profile，默认 `~/.dsh/profiles/desktop`，可用 `-DeepSeekProfile` 指定。 |
| `Antigravity` | 默认 `~/.gemini/config/plugins/agent-bridge`，可用 `-AntigravityPluginDir` 指定。升级时在同级 `.agent-bridge-backups/` 保留原插件。 |
| `Both`（默认） / `All` | `Both` 安装 Codex 与 DeepSeek。`All` 安装三端。 |

`-InstallRoot` 指定持久版本副本的父目录，默认是当前用户的 Documents/AgentBridge。安装器先核对发布文件清单和同步副本，在暂存目录完成验证后启用版本副本。独立 Hub 位于版本目录的 `hub/server.mjs`，也随 Codex 和 Antigravity 打包。两端配置的 `AGENT_BRIDGE_AUTOSTART=1` 可在首次使用时启动 Hub，即使 Harness 已关闭也能互发。从版本目录运行 `node hub/server.mjs` 可手动启动。所有端应使用同一个 `AGENT_BRIDGE_HOME`，兼容 `DSH_AGENT_BRIDGE_HOME`，默认 `~/.dsh/agent-bridge`。

Codex 安装使用版本副本的 `.agents/plugins/marketplace.json`，通过公开 `codex plugin marketplace` 与 `codex plugin add` 命令注册、安装并核对插件版本。若 Codex 已登记同名 marketplace，脚本先确认原路径存在且其 marketplace 清单和插件清单都指向 Agent Bridge，再备份配置、移除旧来源并注册新版本；验证失败时恢复旧来源和插件。无法确认旧来源时保留现有配置并停止。旧版本目录始终保留。脚本先探测 CLI 对 JSON 输出的支持，不手工改写 Codex 配置；失败不得称安装完成。

DeepSeek profile 修改 dependencies 的 dsh-agent-bridge link 与 dsh.profile.bundles；保留其他依赖、bundle、用户字段。实际变更前在 profile 旁保存 UTC 时间命名备份，JSON 使用 UTF-8 无 BOM。Windows 下同时更新 profile/node_modules/dsh-agent-bridge 的真实 Junction：先验证原路径确为同名包，将旧 Junction 或实体目录改名为唯一时间戳备份，再建立指向新版本 deepseek 的 Junction，并读取实际包版本核对。重试同一目标不重复备份。遇到非预期包、普通文件、无包清单目录或损坏链接明确拒绝，不递归删除。Junction 创建失败时尽力恢复旧名称并报错；失败后应检查终端给出的备份路径，不声称安装成功。

重复安装会逐文件核对已有版本目录。如果先前安装的是同版本号的候选构建，且文件与正式包不同，请用 `-InstallRoot` 选择新的父目录，再从新副本登记插件。原副本可用于回滚。跨版本升级会创建新的版本目录。

## 重启后的无害检查与真实验收

在各宿主核对加载版本和实际工具。Codex 使用 `deepseek_status`，Antigravity 和 DeepSeek 使用 `bridge_status`。独立模式下 `health.hubMode` 应为 `standalone`，`health.readPolicy` 应为 `open-local`。DSH 离线时可先验收 Codex ⇄ Antigravity；涉及 DSH 的投递需要在线 peer。

使用 `bridge_routing(action="console")` 生成一次性本机入口。Antigravity 的后台收件脚本位于插件目录的 `watch-inbox.mjs`，由目标会话的 AGY 后台任务调用。

发起方用真实当前会话 `register`。用 `discover` 核对目标的会话标题，目标尚未登记时，经用户授权后用 `connect` 和 `userAuthorized: true` 建立路由。接收者在自己的会话 `claim` 或首次 `register` 领取密钥。选择测试标记，核对到达和主动回信，再分别验证同一修订的两方确认与终止通知。面向用户用 `displayName` 说明结果。硬故障告警和闭环通知都带 `replyRequired=false`，告警只含状态元数据。

## 卸载、回滚

保存并暂停宿主。Codex 先执行 `codex plugin remove --help` 和 `codex plugin marketplace remove --help`，按实际 CLI 支持的选择器卸载。只有不被其他插件使用时才移除 marketplace，不删除整个用户配置。

DeepSeek 用公开插件管理器停用/移除 dsh-agent-bridge，或恢复本次生成的 profile 备份。恢复整个 profile 前比较后续其他插件变更，必要时只还原本插件 dependency 和 bundle。回滚需同时还原 manifest link 和 node_modules 实际入口。先核对当前 Junction 目标，保存其名称，再把安装日志中的 dsh-agent-bridge.backup-... 备份改回 dsh-agent-bridge；不要递归删除链接目标。重启后读取实际 node_modules 包版本并核对宿主加载版本。保留状态目录以保留编号、任务和审计；不删除聊天。确认无人引用后才能清理指定旧副本。

Antigravity 回滚时退出宿主，核对目标目录的 `plugin.json`，将当前版本移到单独保留的位置，把安装器记录的备份移回原插件目录并重新加载。首次安装的卸载仅移走对应的 `agent-bridge` 插件目录。保留共用 Hub 状态供其他端继续使用。

以上可交给 agent 执行：提供真实路径、检查退出码、记录备份与实际测试；未经授权不进行真实互发、上传或删除历史。


默认安装根为当前用户的Documents/AgentBridge。可用 -InstallRoot 指定双方宿主均能访问的绝对目录。Windows商店版进程可能将AppData路径映射到其LocalCache；若两端实际加载路径不同，应使用明确的共享磁盘目录，保留旧版后重装并核对health。
