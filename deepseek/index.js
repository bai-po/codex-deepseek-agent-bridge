/**
 * Agent Bridge — a DeepSeek Harness bundle plugin.
 *
 * Two directions, one shared protocol (see ../../docs/protocol.md):
 *
 *   Codex → DSH  A loopback HTTP server mounted on DSH's own web server. Codex's
 *                MCP plugin posts short task messages; they are injected into a
 *                DSH session as ordinary user messages and the reply is tracked.
 *
 *   DSH → Codex  DSH tools (codex_task / codex_result) that run the local `codex`
 *                CLI against an existing Codex thread and return its answer.
 *
 * Everything is loopback-only and token-authenticated; no session storage is
 * read or written and nothing polls in the background beyond one live session
 * tail per session that currently has an open task.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createStore } from './lib/store.mjs'
import { createBridgeServer } from './lib/bridge-server.mjs'
import { registerTools } from './lib/tools.mjs'
import { registerLifecycleTools } from './lib/lifecycle-tools.mjs'
import { isoNow, normalizePrefix } from './lib/util.mjs'
import { bridgeHome, discoverHub, loopbackJson, withHubStartupLock } from './lib/loopback.mjs'
import { loopbackHttpUrl } from './lib/contracts.mjs'
import { registerConsoleLauncher } from './console-launcher.mjs'

export const name = 'agent-bridge'
export const inject = ['webServer', 'sessionController', 'tools']

const VERSION = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version

function resolveOrigin(ctx) {
  try {
    const origin = ctx.webServer?.getOrigin?.()
    if (typeof origin === 'string' && /^https?:\/\//u.test(origin)) return origin.replace(/\/+$/u, '')
    if (origin !== null && typeof origin === 'object') {
      const value = origin.origin ?? origin.url ?? origin.baseUrl
      if (typeof value === 'string' && /^https?:\/\//u.test(value)) return value.replace(/\/+$/u, '')
    }
  } catch {
    /* origin is best-effort */
  }
  return undefined
}

async function loadCodexClient(config, codexRef, logger) {
  try {
    const module = await import('./lib/codex-client.mjs')
    const factory = module.createCodexClient ?? module.default
    if (typeof factory !== 'function') throw new Error('codex-client.mjs has no createCodexClient export')
    const client = factory({
      codexBin: typeof config.codexBin === 'string' ? config.codexBin : undefined,
      cwd: config.workspaceRoot,
      logDir: join(config.stateDir, 'codex-tasks'),
      logger,
    })
    codexRef.client = client
    codexRef.error = undefined
    codexRef.binPath = client.binPath ?? client.codexBin ?? codexRef.binPath
    return client
  } catch (error) {
    codexRef.client = null
    codexRef.error = `codex-client-unavailable: ${String(error?.message ?? error)}`
    logger.warn?.(`agent-bridge: ${codexRef.error}`)
    return undefined
  }
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const stateDir = typeof config.stateDir === 'string' && config.stateDir.length > 0 ? config.stateDir : bridgeHome()
  const resolvedConfig = {
    prefix: normalizePrefix(config.prefix ?? '/agent-bridge'),
    stateDir,
    workspaceRoot: typeof config.workspaceRoot === 'string' && config.workspaceRoot.length > 0 ? config.workspaceRoot : process.cwd(),
    autoNotify: config.autoNotify === true,
    maxWaitMs: config.maxWaitMs,
    taskTimeoutMs: config.taskTimeoutMs,
    stopNoticeGraceMs: config.stopNoticeGraceMs,
    busyStaleMs: config.busyStaleMs,
    maxQueuedPerTarget: config.maxQueuedPerTarget,
    codexBin: config.codexBin,
  }

  const store = createStore({ stateDir, logger })
  const codexRef = {
    client: null,
    error: 'codex-client-not-loaded',
    binPath: config.codexBin,
    toolRegistrationErrors: { codexTools: null, lifecycleTools: null },
  }
  const bridge = createBridgeServer({
    ctx,
    store,
    config: resolvedConfig,
    codexRef,
    logger,
    version: VERSION,
  })
  ctx.inject?.(['connection'], scope => {
    if (typeof scope.connection?.authorizeIndex === 'function') {
      scope.effect(() => registerConsoleLauncher(scope, { stateDir, token: () => store.token(), getOrigin: () => resolveOrigin(scope) }),
        'agent-bridge: DeepSeek sidebar console access')
    }
  })

  ctx.effect(() => {
    let stopped = false
    let unregisterPeer
    const origin = resolveOrigin(ctx)
    const baseUrl = origin && loopbackHttpUrl(`${origin}${resolvedConfig.prefix.replace(/\/$/u, '')}/`)
    if (baseUrl) bridge.disableRequestDiscovery()
    void (async () => {
      const client = await loadCodexClient(resolvedConfig, codexRef, logger)
      if (stopped) return client?.close?.()
      bridge.watchCodexClient(client)
      if (!baseUrl) return bridge.init()
      await withHubStartupLock(stateDir, async () => {
        if (stopped) return
        const current = await discoverHub(stateDir)
        if (current?.hubMode === 'standalone') bridge.attachStandalone(current.baseUrl)
        await bridge.init()
        if (stopped) return
        if (current?.hubMode === 'standalone') {
          const discovery = new URL(current.baseUrl)
          if (!discovery.pathname.endsWith('/')) discovery.pathname += '/'
          const peerEndpoint = new URL('v2/peer/dsh', discovery)
          const deliveryEndpoint = new URL('v2/peer/dsh/deliver', baseUrl).href
          await loopbackJson(peerEndpoint, { token: store.token(), body: {
            deliveryEndpoint, statusEndpoint: new URL('v2/peer/dsh/status', baseUrl).href, bridgeEndpoint: baseUrl.href,
          } })
          unregisterPeer = () => loopbackJson(peerEndpoint, { token: store.token(), body: {
            action: 'unregister', deliveryEndpoint,
          } }).catch(() => {})
          if (stopped) await unregisterPeer()
        } else {
          await store.writeEndpoint({
            protocol: 1,
            baseUrl: baseUrl.href.replace(/\/$/u, ''),
            tokenPath: store.tokenPath,
            workspaceRoot: resolvedConfig.workspaceRoot,
            pluginVersion: VERSION,
            updatedAt: isoNow(),
          })
        }
      })
    })().catch((error) => logger.warn?.(`agent-bridge: initialisation failed: ${String(error?.stack ?? error)}`))

    const disposers = []

    try {
      disposers.push(...registerTools(ctx, {
        bridge,
        codexRef,
        store,
        workspaceRoot: resolvedConfig.workspaceRoot,
      }))
    } catch (error) {
      codexRef.toolRegistrationErrors.codexTools = String(error?.message ?? error)
      logger.warn?.(`agent-bridge: codex tool registration failed: ${codexRef.toolRegistrationErrors.codexTools}`)
    }

    try {
      disposers.push(...registerLifecycleTools(ctx, bridge, { stateDir }))
    } catch (error) {
      codexRef.toolRegistrationErrors.lifecycleTools = String(error?.message ?? error)
      logger.warn?.(`agent-bridge: lifecycle tool registration failed: ${codexRef.toolRegistrationErrors.lifecycleTools}`)
    }

    try {
      disposers.push(
        ctx.webServer.register({
          kind: 'prefix',
          path: resolvedConfig.prefix,
          handler: bridge.handle,
        }),
      )
    } catch (error) {
      bridge.routeError = `route-registration-failed: ${String(error?.message ?? error)}`
      logger.warn?.(`agent-bridge: ${bridge.routeError}; Codex → DSH delivery stays unavailable until the host is restarted.`)
    }

    return async () => {
      stopped = true
      void unregisterPeer?.()
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          /* already disposed */
        }
      }
      bridge.dispose()
      await Promise.all([codexRef.client?.close?.(), store.close()])
    }
  }, 'agent-bridge: tools, HTTP route, durable state')

  logger.info?.(`agent-bridge: mounted at ${resolvedConfig.prefix} (state: ${stateDir})`)
}

export default { name, inject, apply }



