# Changelog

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
