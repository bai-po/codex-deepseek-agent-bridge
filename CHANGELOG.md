# Changelog

## 2.0.2

- Add Antigravity SEP-1865 MCP App (`bridge_console`, `ui://agent-bridge/console.html`), DSH left-sidebar native Shadow DOM console (`sidebar.panellist` + `main`), and Codex chat console shortcut (`bridge_routing(action="console")`).
- Add `PreInvocation` and `Stop` anti-missed-read hooks (`antigravity/hooks.json`, `antigravity/hooks/inbox-guard.mjs`) and full `unreadInbox` tool reminders.
- Default `send` and `correct` to `steer`, add configurable `codexTransport` (`resume` / `queue`, with automatic `active writer` fallback to `queue`), `cwd` support on session creation, project-name header deduplication, 16 MiB backward rollout model scan, and automatic/manual busy-occupancy release (`POST /v2/console/tasks/release`, 30m stale threshold, failure/stop release) plus human-readable operation logs.

## 2.0.1

- Add the zero-dependency local Hub Control Panel (`/ui`, accessible via `bridge_routing(action="console")` with 60s one-time ticket and HttpOnly same-origin cookie) with 5 tabs: 会话总览（default connected-only view, toggleable full scan with authorized connect, real model/effort metadata, authorized session creation）、分工配置（grouped by Codex/DSH/Antigravity with 4 capability-tier role presets per host, dropdown model/effort pickers, and per-target queue limit）、沟通与工时、运行日志、缓存与清理（filtered by session and time window with itemized preview）.
- Add symmetric 3-party turn-end watching with 10s grace window (`stopNoticeGraceMs`), explicit `replyRequired` banners, disk-backed `agent-keys.json` caching across all 3 hosts, and multi-coordinator busy-lock (`recipient/busy` with `forceBusy` override).
- Add `deliveryMode: "steer"` priority channel (`correct` defaults to `steer`, native DSH steer, honest Codex queue fallback, Antigravity inbox steer pinning + `watch-inbox.mjs` zero-token wakeup), configurable `maxQueuedPerTarget` (default 3), and `来自【项目名 · 会话标题（端名）】` message headers.

## 2.0.0

- Add host session titles (`displayName`) and concise status output. `discover` lists session metadata, `connect` creates an authorized route, and the recipient can `claim` its private key once.
- Document compatibility targets for DeepSeek Harness 0.2.2-rc.5, Codex Desktop 26.1120 / codex-cli 0.167, and Antigravity stdio MCP.
- Add repository and Gemini contributor entry points and four project skills covering project boundaries, protocol, routing and fixture storage.

- Connect Codex, DeepSeek Harness, and Antigravity over a local hub. The standalone hub lets Codex and Antigravity exchange tasks while Harness is offline. Both MCP configurations enable automatic startup, and the embedded DeepSeek hub remains available.
- Push one Hub-generated `replyRequired=false` alert to the task owner when a tracked DeepSeek turn or Codex CLI transport fails. Alerts carry status metadata and preserve the bilateral closure and archive rules.
- Add the Antigravity stdio MCP plugin, authenticated push inbox, and optional loopback HTTP callback. Undelivered callback messages fall back to the durable inbox.
- Use a BlockLoom-inspired layered runtime with canonical `core/` modules, self-contained host adapters, and the `shared/` compatibility mirror. The installer verifier checks version alignment and byte equality.
- Preserve existing Codex and DeepSeek tools and require a verified bilateral closure before opening task archives. Ship the Three Iron Rules and T3 Code cross-software instructions with the host manuals.
- Add `Antigravity` and `All` installer targets with backup and installed-file verification.

## 1.0.5

- Fix Windows Codex MCP startup by using plugin-relative ./server.mjs and cwd: .; the host previously passed the PLUGIN_ROOT placeholder literally and failed to start the server.
- Align the Codex plugin, DeepSeek package, and repository versions at 1.0.5.

## 1.0.4

- Fix Codex upgrades when an older local marketplace with the same name is already registered. Verify the old source, switch through the public Codex CLI, verify the installed plugin version, and restore the previous marketplace and plugin if the upgrade fails.
- Add success, repeat-install, and rollback regression coverage for the Codex marketplace upgrade path.
- Support the DeepSeek Harness `@deepseek-ai/dsh-tools` 0.1.5-rc.2 and 0.2.1-rc.2 schema subsets. Nullable outputs use `oneOf` so tool registration works on the installed 0.1.5 host.
- Register Codex tools and bridge lifecycle tools independently. A failure in one group no longer prevents the other group from registering, and authenticated `/health` reports registration errors.
- Add regression coverage against the installed DSH host's actual JSON Schema assertions for all seven tools.
- Keep task reply content push-only until verified bilateral closure, with state-only waiting and closed-task archive access.
- Publish separate Codex and DeepSeek install instructions and preserve prior local candidate versions.
