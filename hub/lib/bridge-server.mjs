import {hasVerifiedClosure,legacyResultView} from './read-policy.mjs';
/**
 * Agent Bridge hub for DeepSeek Harness, Codex and Antigravity.
 *
 * Mounted by index.js on DSH's loopback web server under the configured prefix.
 * DSH turn events use the session controller. Codex and Antigravity turn
 * watches read appended event metadata in the addressed session's JSONL.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { asNumber, asString, clip, contentText, isoNow, matchesCleanupRecord, normalizePath } from './util.mjs'
import { join, win32 } from 'node:path'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { createLifecycle, DEFAULT_BUSY_STALE_MS } from './lifecycle.mjs'
import { AGENT_SCHEMA, argumentError, INBOX_SCHEMA, SUPPORTED_SIDES, loopbackHttpUrl } from './contracts.mjs'
import { BRIDGE_RULES_VERSION } from './rules.mjs'
import { createAntigravityClient } from './antigravity-client.mjs'
import { loopbackJson } from './loopback.mjs'
import { antigravityTranscriptPath, antigravityTurnEnd, codexTurnEnd, prepareTurnWatch } from './turn-watch.mjs'
import { antigravityModel, antigravitySessions, defaultBrainDir, dshCatalog, dshModel } from './session-models.mjs'
import { antigravityProjectName, createAntigravitySession, createDshSession, getAntigravitySession, sessionCreateInput } from './session-create.mjs'
import { controlRoute, createControlPanel } from './control-panel.mjs'

const STATUSES = new Set(['DONE', 'BLOCKED', 'QUESTION', 'INFO'])
const TERMINAL = new Set(['done', 'error', 'cancelled'])

const MAX_BODY_BYTES = 128 * 1024
const MAX_SUMMARY = 4000
const MAX_REPLY = 20000
const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1000
const FOLLOWER_IDLE_MS = 5 * 60 * 1000

class BridgeError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function createBridgeServer({ ctx, store, config, codexRef, logger = console, version = BRIDGE_RULES_VERSION }) {
  const prefix = config.prefix
  const workspaceRoot = typeof config.workspaceRoot === 'string' ? config.workspaceRoot : process.cwd()
  const maxWaitMs = clampNumber(config.maxWaitMs, 1000, 120000, 30000)
  const autoNotify = false // Legacy Stop events must never create automatic reply chains.
  const taskTimeoutMs = clampNumber(config.taskTimeoutMs, 30000, 60 * 60 * 1000, DEFAULT_TASK_TIMEOUT_MS)
  const stopNoticeGraceMs = clampNumber(config.stopNoticeGraceMs ?? process.env.AGENT_BRIDGE_STOP_NOTICE_GRACE_MS,
    0, 60 * 60 * 1000, 10000)
  const busyStaleMs = clampNumber(config.busyStaleMs ?? process.env.AGENT_BRIDGE_BUSY_STALE_MS,
    1, Number.MAX_SAFE_INTEGER, DEFAULT_BUSY_STALE_MS)
  const brainDir = config.antigravityBrainDir || defaultBrainDir(homedir())

  /** taskId → task record (Codex→DSH direction only). */
  const tasks = new Map()
  /** sessionId → follower (one live tail per DSH session). */
  const followers = new Map()
  /** requestId → taskId, for idempotent retries. */
  const requestIds = new Map()
  const stopWatches = new Map()
  const timingWatches = new Set()
  let disposed = false
  let endpointWritten
  let publishOnRequest = true
  let dshPeer
  let upstreamHub
  let removeCodexErrorListener
  let removeCodexStartListener
  let removeCodexDoneListener
  let removeCodexFallbackListener
  const standalone = config.hubMode === 'standalone'
  const upstream = (route, body) => loopbackJson(new URL(route, upstreamHub), { token: store.token(), body, timeoutMs: 30_000 })
  const antigravityClient = createAntigravityClient({ stateDir: store.dir })
  const lifecycle = createLifecycle({
    file: join(store.dir, 'lifecycle.json'),
    validateAgent,
    discoverSessions,
    maxQueuedPerTarget: () => controlPanel.maxQueuedPerTarget(),
    async readQueueState({ target, event }) {
      const taskId = event.receipt.transportTaskId
      if (!taskId) return undefined
      if (target.side === 'antigravity') return antigravityClient.status({ taskId }).state
      if (target.side === 'deepseek') {
        if (!standalone) return tasks.get(taskId)?.state
        if (!dshPeer?.statusEndpoint) return undefined
        return (await loopbackJson(dshPeer.statusEndpoint, { token: store.token(), body: { transportTaskId: taskId }, timeoutMs: 2000 })).state
      }
      const state = (await codexRef.client?.status?.({ taskId, metadataOnly: true }))?.state
      if (['running', 'delivered', 'done', 'error', 'cancelled'].includes(state)) return state
      if (await codexRef.client?.queueMessageConsumed?.(target.sessionId, event.id)) return 'delivered'
      return state
    },
    stopNoticeGraceMs,
    busyStaleMs,
    onSettled: reconcileStopWatches,
    async deliver(delivery) {
      const { target, sender, task, eventId, header, content, replyRequired, deliveryMode = 'queue' } = delivery
      const preferred = target.side === 'codex' ? controlPanel.codexTransport() : undefined
      const codexRoute = preferred && (await codexRef.client?.deliveryForThread?.(target.sessionId, preferred) ?? { delivery: preferred })
      const watchLog = replyRequired && codexRoute?.delivery !== 'resume' &&
        await prepareDispatchWatch(target, task.id, eventId)
      if (target.side === 'antigravity') {
        const receipt = await antigravityClient.deliver(delivery)
        if (watchLog) watchLog()
        return receipt
      }
      if (target.side === 'deepseek') {
        if (content.length > MAX_SUMMARY) throw Object.assign(new BridgeError('request/too-large', `任务正文含投递头长度 ${content.length} 字符，当前上限 ${MAX_SUMMARY} 字符；请缩短或提供文件引用；未发送`, 413), { definitive: true })
        const input = {
          requestId: eventId, sessionId: target.sessionId, title: task.title, status: 'INFO',
          summary: content, mode: deliveryMode, replyRequired,
          replyThreadId: replyRequired && sender?.side === 'codex' ? sender.sessionId : undefined,
        }
        let sent
        let peer
        if (standalone) {
          if (!dshPeer) throw Object.assign(new BridgeError('dsh/unavailable', 'DeepSeek peer 未连接', 503), { definitive: true })
          peer = dshPeer
          try {
            sent = await loopbackJson(peer.deliveryEndpoint, { token: store.token(), body: { ...input, header } })
            if (typeof sent?.taskId !== 'string' || !sent.taskId) throw new BridgeError('dsh/bad-receipt', 'DeepSeek peer 未返回投递编号', 502)
          } catch (error) {
            if (error.cause?.code === 'ECONNREFUSED') {
              if (dshPeer === peer) dshPeer = undefined
              throw Object.assign(new BridgeError('dsh/unavailable', 'DeepSeek peer 无法连接', 503), { definitive: true })
            }
            throw error
          }
        } else {
          sent = await sendTask(input, { lifecycleHeader: header, direction: `${header.side}->dsh` })
        }
        if (replyRequired && !disposed) {
          stopWatches.set(eventId, {
            taskId: task.id,
            close: () => {
              if (!standalone) unwatchDshTurn(sent.taskId)
              else if (peer.bridgeEndpoint && !disposed) {
                void loopbackJson(new URL('v2/peer/dsh/unwatch', peer.bridgeEndpoint), {
                  token: store.token(), body: { transportTaskId: sent.taskId },
                }).catch(error => log.warn(`agent-bridge: DSH turn watch could not be released (${error.code ?? 'bridge/internal'})`))
              }
            },
          })
        }
        return { state: 'queued', transportTaskId: sent.taskId, side: 'deepseek', replyRequired }
      }
      if (!codexRef.client) throw Object.assign(new Error('Codex客户端不可用；未发送'), { definitive: true })
      let sent
      try {
        sent = await codexRef.client.send({ threadId: target.sessionId, message: content, title: task.title, eventId, bridgeTaskId: task.id,
          delivery: codexRoute.delivery, replyRequired, durableResume: true }, codexRoute)
      } catch (error) {
        const transportTaskId = error.taskId
        if (replyRequired && !error.definitive) void reportFailure({ transportTaskId, taskId: transportTaskId ? undefined : task.id, errorCode: error.code ?? 'codex/error' })
        throw Object.assign(error, { transportTaskId })
      }
      const result = await codexRef.client.status({ taskId: sent.taskId, metadataOnly: true })
      if (result.state === 'error' || result.error) {
        const errorCode = result.error?.code ?? 'codex/error'
        if (replyRequired) void reportFailure({ transportTaskId: sent.taskId, errorCode, at: result.updatedAt })
        throw Object.assign(new Error(result.error?.message ?? 'Codex delivery failed'), { code: errorCode, transportTaskId: sent.taskId })
      }
      const transport = result.delivery ?? sent.delivery ?? codexRoute.delivery
      if (transport === 'queue' && watchLog) watchLog()
      const forcedResume = preferred === 'queue' && transport === 'resume' && codexRoute.exec
      const fallbackMode = result.fallbackMode ?? (deliveryMode === 'steer' || forcedResume ? transport : undefined)
      const note = codexReceiptNote(transport, result.state, result.note,
        result.fallbackMode ? '' : forcedResume ? 'exec 线程首选 resume。' : deliveryMode === 'steer' ? 'Codex 暂无原生 steer。' : '')
      return { state: result.state, transportTaskId: sent.taskId, side: 'codex', replyRequired, delivery: transport,
        ...(fallbackMode && { fallbackMode }),
        note }
    },
    async lookupLegacy({ legacyTaskId, legacyDirection }) {
      if (legacyDirection === 'codex-to-deepseek') {
        const t = tasks.get(legacyTaskId)
        if (t) return { state: t.state }
        if (!dshPeer?.statusEndpoint) return undefined
        try {
          const status = await loopbackJson(dshPeer.statusEndpoint, { token: store.token(), body: { transportTaskId: legacyTaskId } })
          return { state: status.state }
        } catch { return undefined }
      }
      if (!codexRef.client) return undefined
      try { const t = await codexRef.client.status({ taskId: legacyTaskId, metadataOnly: true }); return { state: t.state } } catch { return undefined }
    },
    async readReceipt({ task, receipt }) {
      if (receipt.side === 'antigravity') return { ...receipt, ...antigravityClient.status({ taskId: receipt.transportTaskId }) }
      if (receipt.side === 'deepseek') {
        const t = tasks.get(receipt.transportTaskId)
        if (t) return { ...receipt, ...legacyResultView(t, hasVerifiedClosure(task)) }
        if (dshPeer?.statusEndpoint) {
          const status = await loopbackJson(dshPeer.statusEndpoint, { token: store.token(), body: { transportTaskId: receipt.transportTaskId } })
          return { ...receipt, ...legacyResultView(status, hasVerifiedClosure(task)) }
        }
        return receipt
      }
      if (receipt.side === 'codex' && codexRef.client) {
        const result = await codexRef.client.status({ taskId: receipt.transportTaskId, metadataOnly: false })
        const channel = result.delivery ?? receipt.delivery
        const note = channel ? codexReceiptNote(channel, result.state, result.note,
          receipt.fallbackMode && !result.fallbackMode ? 'Codex 投递已改走 ' + receipt.fallbackMode + '。' : '') : receipt.note
        return { ...receipt, ...result, note }
      }
      return receipt
    },
  })
  const controlPanel = createControlPanel({
    store, lifecycle, prefix, sessions: lifecycle.consoleSessions, antigravityClient, legacyArchives, createSession,
    maxQueuedPerTarget: config.maxQueuedPerTarget,
    async configuredModels() {
      const [codex, cache, dsh] = await Promise.allSettled([
        codexRef.client?.modelDefaults?.(), codexRef.client?.modelCatalog?.(), dshModelCatalog(),
      ])
      return [
        ...(codex.value?.model ? [{ side: 'codex', ...codex.value }] : []),
        ...(cache.value ?? []),
        ...(dsh.value ?? []),
      ]
    },
  })

  const log = {
    info: (message) => logger.info?.(message),
    warn: (message) => logger.warn?.(message),
  }

  function reconcileStopWatches() {
    for (const [eventId, watch] of stopWatches) {
      if (lifecycle.isStopWatchActive(watch.taskId, eventId)) continue
      stopWatches.delete(eventId)
      watch.close()
    }
  }

  async function prepareDispatchWatch(target, taskId, eventId) {
    const timing = { started: false, ended: false }
    const watch = await prepareLogWatch(target, taskId, eventId, timing)
    if (!watch) return undefined
    return () => {
      if (disposed) return
      let countStops = true
      let timer
      const disposeWatch = () => {
        clearTimeout(timer)
        timingWatches.delete(disposeWatch)
        stop()
      }
      const stop = watch((signalId, record) => {
        if (!timing.ended && (target.side === 'codex' || timing.started)) {
          timing.ended = true
          void reportRuntime({ taskId, eventId, phase: 'end', at: record?.timestamp ?? record?.created_at })
        }
        if (countStops) void reportTargetStopped({ taskId, eventId, signalId, at: isoNow() })
        else disposeWatch()
      })
      timingWatches.add(disposeWatch)
      stopWatches.set(eventId, { taskId, close() {
        countStops = false
        if (!disposed && timing.started && !timing.ended) {
          timer = setTimeout(disposeWatch, taskTimeoutMs)
          timer.unref?.()
        } else disposeWatch()
      } })
    }
  }

  async function prepareLogWatch(target, taskId, eventId, timing) {
    const onError = error => log.warn(`agent-bridge: ${target.side} turn watch unavailable (${error.code ?? 'bridge/internal'})`)
    const start = at => {
      if (timing.started) return
      timing.started = true
      void reportRuntime({ taskId, eventId, phase: 'start', at })
    }
    try {
      if (target.side === 'codex' && codexRef.client?.findRolloutPath) {
        return await prepareTurnWatch(() => codexRef.client.findRolloutPath(target.sessionId), codexTurnEnd(eventId, start), onError)
      }
      if (target.side === 'antigravity') {
        const file = antigravityTranscriptPath(target.sessionId, brainDir)
        if (file) return await prepareTurnWatch(() => file, record => {
          if (record?.type === 'USER_INPUT' && JSON.stringify(record.content)?.includes(' event=' + eventId + ' ')) {
            start(record.created_at)
          }
          return antigravityTurnEnd(record)
        }, onError)
      }
    } catch (error) { onError(error) }
    return undefined
  }

  async function reportRuntime(args) {
    if (disposed) return
    try {
      const observation = { at: isoNow(), ...args }
      if (!observation.at) observation.at = isoNow()
      if (!upstreamHub) await lifecycle.recordRuntime(observation)
      else await upstream('v2/peer/dsh/timing', observation)
    } catch (error) {
      log.warn('agent-bridge: turn timing unavailable (' + (error.code ?? 'bridge/internal') + ')')
    }
  }

  async function reportFailure(args) {
    if (disposed) return
    try {
      if (!upstreamHub) return await lifecycle.reportFailure(args)
      const { taskId, transportTaskId, errorCode } = args
      return await upstream('v2/alert', { taskId, transportTaskId, errorCode })
    } catch (error) {
      log.warn(`agent-bridge: failure alert could not be recorded (${error.code ?? 'bridge/internal'})`)
    }
  }

  async function reportTargetStopped(args) {
    if (disposed) return
    try {
      if (!upstreamHub) return await lifecycle.reportTargetStopped(args)
      return await upstream('v2/alert', { ...args, errorCode: 'target/stopped' })
    } catch (error) {
      log.warn(`agent-bridge: stopped notice could not be recorded (${error.code ?? 'bridge/internal'})`)
    }
  }

  function reportDshFailure(task) {
    if (task.replyRequired !== false) {
      return reportFailure({ transportTaskId: task.taskId, errorCode: task.error?.code ?? 'dsh/error', at: task.updatedAt })
    }
  }

  function reportDshStopped(task, seq) {
    if (!task.stopEventId || seq <= (task.lastStopSeq ?? -1)) return
    task.lastStopSeq = seq
    void reportTargetStopped({ transportTaskId: task.taskId, eventId: task.stopEventId, signalId: `dsh:${seq}`, at: isoNow() })
  }

  function unwatchDshTurn(transportTaskId) {
    const task = tasks.get(transportTaskId)
    if (!task) return
    delete task.stopEventId
    const follower = followers.get(task.sessionId)
    if (follower) scheduleIdleCleanup(follower)
  }

  function watchCodexClient(client) {
    removeCodexErrorListener?.()
    removeCodexStartListener?.()
    removeCodexDoneListener?.()
    removeCodexFallbackListener?.()
    removeCodexErrorListener = client?.onTaskError?.(task => {
      if (task.eventId) void reportRuntime({ transportTaskId: task.taskId, eventId: task.eventId, phase: 'end', at: task.updatedAt })
      return reportFailure({ transportTaskId: task.taskId, errorCode: task.error?.code ?? 'codex/error', at: task.updatedAt })
    })
    removeCodexStartListener = client?.onTaskStart?.(task =>
      reportRuntime({ transportTaskId: task.taskId, eventId: task.eventId, phase: 'start', at: task.updatedAt }))
    removeCodexDoneListener = client?.onTaskDone?.(task => {
      if (task.eventId) void reportRuntime({ transportTaskId: task.taskId, eventId: task.eventId, phase: 'end', at: task.updatedAt })
      return reportTargetStopped({ transportTaskId: task.taskId, signalId: 'codex:resume', at: task.updatedAt })
    })
    removeCodexFallbackListener = client?.onQueueFallback?.(async task => {
      if (disposed || !task.eventId || !task.bridgeTaskId) return undefined
      const watch = task.replyRequired && await prepareDispatchWatch(
        { side: 'codex', sessionId: task.threadId }, task.bridgeTaskId, task.eventId)
      return async ({ state, delivery, fallbackMode, note }) => {
        if (disposed) return
        if (watch) watch()
        await lifecycle.recordTransportReceipt({ taskId: task.bridgeTaskId, eventId: task.eventId,
          transportTaskId: task.taskId, patch: { state, delivery, fallbackMode, note } })
      }
    })
  }

  async function validateDshSession(sessionId, requireAvailable = false) {
    const sessions = await listSessions()
    const session = sessions.map(publicSession).find(item => canonicalId(item.sessionId) === canonicalId(sessionId))
    if (!session || (requireAvailable && (session.blank || !session.agentAvailable))) {
      throw new BridgeError('agent/session-not-found', '会话无法接收任务或不在宿主会话名录中。请用 discover 核对目标。', 404)
    }
    return { sessionId: session.sessionId, title: session.title, cwd: session.cwd, ...dshModel(session) }
  }

  async function dshSessionHeaders() {
    if (standalone) {
      if (!dshPeer?.bridgeEndpoint) return []
      const result = await loopbackJson(new URL('v2/peer/dsh/sessions', dshPeer.bridgeEndpoint), { token: store.token() })
      return result.sessions ?? []
    }
    return (await listSessions()).map(publicSession)
      .filter(session => session.sessionId && !session.blank && session.agentAvailable)
      .map(({ sessionId, title, cwd, model, reasoningEffort }) => ({ sessionId, title, cwd, model, reasoningEffort }))
  }

  async function dshModelCatalog() {
    if (!standalone) return dshCatalog(ctx.sessionController)
    if (!dshPeer?.bridgeEndpoint) return []
    const catalog = await loopbackJson(new URL('v2/peer/dsh/catalog', dshPeer.bridgeEndpoint), { token: store.token() })
    return catalog.models ?? []
  }

  async function codexSessionHeaders(threadId) {
    const threads = await codexRef.client?.listThreads?.({ all: true, limit: threadId ? 1 : 200, threadId, modelMetadata: true }) ?? []
    return threads.filter(thread => typeof thread.threadId === 'string')
      .map(thread => ({ sessionId: thread.threadId, title: thread.title, cwd: thread.cwd, model: thread.model, reasoningEffort: thread.reasoningEffort }))
  }

  function antigravitySessionHeader() {
    const env = config.antigravityEnvironment ?? process.env
    const sessionId = env.ANTIGRAVITY_CONVERSATION_ID?.trim()
    if (!sessionId) return undefined
    return { sessionId, title: env.ANTIGRAVITY_CONVERSATION_TITLE, projectName: antigravityProjectName(env) }
  }

  async function antigravityHeaders(sessionId, registered = [], scan) {
    const current = antigravitySessionHeader()
    const configuredIds = !sessionId && (scan ?? (config.antigravityBrainDir || process.env.AGENT_BRIDGE_ANTIGRAVITY_BRAIN_DIR))
      ? await antigravitySessions(brainDir) : []
    const ids = sessionId ? [sessionId] : [...new Set([current?.sessionId, ...registered, ...configuredIds].filter(Boolean))].slice(0, 200)
    const sessions = []
    for (let i = 0; i < ids.length; i += 8) {
      sessions.push(...await Promise.all(ids.slice(i, i + 8).map(async id => {
        const model = await antigravityModel(id, brainDir)
        if (!model.model && current?.sessionId !== id) {
          const path = antigravityTranscriptPath(id, brainDir)
          const meta = path && await stat(path).catch(() => undefined)
          if (!meta?.isFile()) return undefined
        }
        return { sessionId: id, ...(current?.sessionId === id && current), ...model }
      })))
    }
    return sessions.filter(Boolean)
  }

  async function discoverSessions({ side, sessionId, antigravityIds, scanAntigravity } = {}) {
    const sources = {
      deepseek: () => dshSessionHeaders(),
      codex: () => codexSessionHeaders(sessionId),
      antigravity: () => antigravityHeaders(sessionId, antigravityIds, scanAntigravity),
    }
    const sides = side ? [side] : SUPPORTED_SIDES
    const results = await Promise.allSettled(sides.map(side => sources[side]()))
    return results.flatMap((result, index) => result.status === 'fulfilled'
      ? result.value.map(session => ({ ...session, side: sides[index] })) : [])
  }

  async function validateAgent({ action, side, sessionId, sessionTitle, projectName }) {
    const connecting = action === 'connect'
    if (side === 'deepseek') {
      if (!standalone) return validateDshSession(sessionId, connecting)
      if (dshPeer?.bridgeEndpoint) {
        return loopbackJson(new URL('v2/peer/dsh/session', dshPeer.bridgeEndpoint), {
          token: store.token(), body: { sessionId, ...(connecting && { requireAvailable: true }) },
        })
      }
      if (connecting) throw new BridgeError('dsh/unavailable', 'DeepSeek peer 未连接，无法核实会话。', 503)
      return undefined
    }
    if (side === 'codex') {
      if (connecting && !codexRef.client?.listThreads) throw new BridgeError('codex/unavailable', 'Codex 会话名录不可用。', 503)
      const sessions = await (connecting ? codexSessionHeaders(sessionId) : codexSessionHeaders(sessionId).catch(() => []))
      const session = sessions.find(item => item.sessionId.toLowerCase() === sessionId.toLowerCase())
      if (session || !connecting) return session
    }
    if (side === 'antigravity') {
      const [session] = await antigravityHeaders(sessionId)
      const observed = (sessionTitle || session?.title) && (projectName || session?.projectName)
        ? undefined : await getAntigravitySession(sessionId, config.antigravityEnvironment)
      if (session || observed?.title || observed?.projectName) return { sessionId, ...session,
        title: observed?.title || session?.title, projectName: observed?.projectName || session?.projectName }
      if (!connecting) return undefined
    }
    throw new BridgeError('agent/session-not-found', '宿主会话名录未确认该会话。请用 discover 核对目标。', 404)
  }

  async function createSession(input) {
    let created
    if (input.side === 'deepseek') {
      if (standalone) {
        if (!dshPeer?.bridgeEndpoint) throw new BridgeError('dsh/session-create-unavailable', 'DeepSeek Harness peer 尚未连接', 503)
        try {
          created = await loopbackJson(new URL('v2/peer/dsh/session/create', dshPeer.bridgeEndpoint),
            { token: store.token(), body: input, timeoutMs: 45_000 })
        } catch (error) {
          if (error.status !== 404) throw error
          throw new BridgeError('dsh/session-create-unavailable', 'DeepSeek Harness peer 未提供建会话接口', 503)
        }
      } else created = await createDshSession(ctx.sessionController, input, workspaceRoot)
    } else if (input.side === 'codex') {
      if (!codexRef.client?.createSession) throw new BridgeError('codex/cli-not-found', 'Codex CLI 不可用', 503)
      created = await codexRef.client.createSession(input)
    } else created = await createAntigravitySession(input, config.antigravityEnvironment)
    if (typeof created?.sessionId !== 'string' || !created.sessionId.trim() || created.sessionId.length > 200) {
      throw new BridgeError('session/missing-id', '宿主没有返回可登记的会话编号，请先核对宿主', 502)
    }
    const route = await lifecycle.registerCreatedSession({ ...input, sessionId: created.sessionId,
      projectName: input.side === 'antigravity' ? antigravityProjectName(config.antigravityEnvironment) : win32.basename(input.cwd ?? workspaceRoot),
      model: created.model ?? (input.side !== 'deepseek' ? input.model : undefined),
      reasoningEffort: created.reasoningEffort ?? (input.side !== 'deepseek' ? input.reasoningEffort : undefined) })
    return { ...route, ...(created.warnings && { warnings: created.warnings }) }
  }

  async function lifecycleCommand(kind, args) {
    if (kind === 'agent') {
      const problem = argumentError(AGENT_SCHEMA, args)
      if (problem) throw new BridgeError('request/bad-request', problem)
    }
    if (upstreamHub) return upstream(`v2/${kind}`, args)
    try {
      return await lifecycle.command(kind, args)
    } catch (error) {
      if (kind === 'task' && ['recipient/busy', 'recipient/queue-full'].includes(error.code)) {
        await store.audit({ direction: 'task-dispatch', state: 'rejected', errorCode: error.code,
          taskId: args.taskId, actorId: args.actorId, recipientId: args.recipientId })
      }
      throw error
    }
  }

  function transportAccess(taskId) {
    if (upstreamHub) return upstream('v2/transport/access', { transportTaskId: taskId })
    return {
      legacyArchived: lifecycle.isTransportClosed(taskId, { legacyAccess: true }),
      antigravity: lifecycle.isAntigravityTransport(taskId),
    }
  }

  /* ── task records ─────────────────────────────────────────────────── */

  function createTask({ sessionId, cwd, title, status, summary, refs, baselineSeq, replyThreadId, lifecycleHeader, replyRequired = true, direction = 'codex->dsh' }) {
    const taskId = `tsk_${randomUUID().replace(/-/gu, '').slice(0, 10)}`
    const now = isoNow()
    const task = {
      taskId,
      direction,
      replyThreadId,
      replyRequired,
      sessionId,
      cwd,
      title,
      status,
      summary,
      refs,
      state: 'queued',
      createdAt: now,
      updatedAt: now,
      baselineSeq,
      matchTurn: undefined,
      matched: false,
      matchedSeq: undefined,
      turnSeq: undefined,
      stopEventId: replyRequired ? lifecycleHeader?.event : undefined,
      lifecycleEventId: lifecycleHeader?.event,
      lastStopSeq: undefined,
      lastStopTurn: undefined,
      reply: null,
      turnEnd: null,
      error: null,
      waiters: new Set(),
      timer: undefined,
      marker: lifecycleHeader
        ? `[Agent Bridge ${lifecycleHeader.taskId} revision=${lifecycleHeader.revision} event=${lifecycleHeader.event} `
        : taskId,
    }
    task.timer = setTimeout(() => {
      if (TERMINAL.has(task.state)) return
      task.state = 'error'
      task.error = {
        code: 'dsh/turn-timeout',
        message: `DSH 会话 ${sessionId} 在 ${Math.round(taskTimeoutMs / 1000)}s 内没有结束对应 turn`,
      }
      task.updatedAt = isoNow()
      settleWaiters(task)
      persist()
      void reportDshFailure(task)
    }, taskTimeoutMs)
    task.timer.unref?.()
    tasks.set(taskId, task)
    if (tasks.size > 200) {
      for (const [id, old] of tasks) {
        if (tasks.size <= 200) break
        if (TERMINAL.has(old.state)) tasks.delete(id)
      }
    }
    return task
  }

  async function publicTask(task) {
    return legacyResultView(task, (await transportAccess(task.taskId)).legacyArchived)
  }

  function settleWaiters(task) {
    for (const resolve of task.waiters) resolve()
    task.waiters.clear()
  }

  function persist() {
    const records = [...tasks.values()].map((task) => ({
      taskId: task.taskId,
      direction: task.direction,
      sessionId: task.sessionId,
      cwd: task.cwd,
      title: task.title,
      status: task.status,
      summary: task.summary,
      refs: task.refs,
      replyThreadId: task.replyThreadId,
      replyRequired: task.replyRequired,
      state: task.state,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      baselineSeq: task.baselineSeq,
      matchTurn: task.matchTurn,
      matched: task.matched,
      matchedSeq: task.matchedSeq,
      turnSeq: task.turnSeq,
      reply: task.reply,
      turnEnd: task.turnEnd,
      error: task.error,
    }))
    store.saveTasks(records)
  }

  async function legacyArchives(protectedIds, selected) {
    if (standalone && dshPeer?.bridgeEndpoint) {
      return loopbackJson(new URL('v2/peer/dsh/archive', dshPeer.bridgeEndpoint), {
        token: store.token(), body: {
          protectedIds: [...protectedIds].filter(id => id.startsWith('tsk_')),
          ...(selected instanceof Map && { selectedRecords: [...selected] }),
        },
      })
    }
    const source = standalone ? await store.readTasks() : [...tasks.values()]
    const records = source.map(task => {
      const { taskId, waiters, timer, ...metadata } = task
      return { id: taskId, side: 'deepseek', sessionId: task.sessionId,
        timestamp: task.turnEnd?.at ?? task.updatedAt ?? task.createdAt,
        bytes: Buffer.byteLength(JSON.stringify(metadata)),
        eligible: !protectedIds.has(taskId) && TERMINAL.has(task.state) && Boolean(task.turnEnd) }
    })
    const removed = selected ? new Set(records.filter(record => record.eligible && matchesCleanupRecord(record, selected)).map(record => record.id)) : new Set()
    if (removed.size) {
      if (standalone) store.saveTasks(source.filter(task => !removed.has(task.taskId)))
      else {
        for (const id of removed) {
          const task = tasks.get(id)
          followers.get(task.sessionId)?.tasks.delete(id)
          tasks.delete(id)
        }
        persist()
      }
      await store.flushTasks()
    }
    return { records, removed: removed.size }
  }

  async function restore() {
    const stored = await store.readTasks()
    const interrupted = []
    for (const record of stored) {
      if (record === null || typeof record !== 'object' || typeof record.taskId !== 'string') continue
      const state = TERMINAL.has(record.state) ? record.state : 'error'
      const task = {
        ...record,
        state,
        matched: record.matched === true,
        waiters: new Set(),
        timer: undefined,
        error:
          TERMINAL.has(record.state) && record.state === 'error'
            ? record.error
            : TERMINAL.has(record.state)
              ? null
              : { code: 'dsh/interrupted', message: 'DSH 宿主重启，任务状态未知' },
      }
      tasks.set(task.taskId, task)
      if (!TERMINAL.has(record.state)) {
        task.updatedAt = isoNow()
        interrupted.push(task)
      }
    }
    if (interrupted.length) persist()
    for (const task of interrupted) void reportDshFailure(task)
    if (tasks.size > 0) log.info(`agent-bridge: restored ${tasks.size} task record(s)`)
  }

  /* ── followers: one live tail per session ─────────────────────────── */

  function terminal(state) {
    return TERMINAL.has(state)
  }

  function ensureFollower(sessionId) {
    const existing = followers.get(sessionId)
    if (existing !== undefined) return existing
    const follower = {
      sessionId,
      controller: new AbortController(),
      cursor: -1,
      ready: false,
      resolveReady: undefined,
      tasks: new Map(),
      idleTimer: undefined,
      closed: false,
    }
    follower.readyPromise = new Promise((resolve) => {
      follower.resolveReady = resolve
    })
    followers.set(sessionId, follower)
    void pump(follower)
    return follower
  }

  async function pump(follower) {
    try {
      const stream = ctx.sessionController.follow(
        { address: { kind: 'session', sessionId: follower.sessionId } },
        follower.controller.signal,
      )
      let seen = 0
      for await (const frame of stream) {
        if (follower.controller.signal.aborted || disposed) break
        seen += 1
        if (process.env.DSH_AGENT_BRIDGE_DEBUG === '1') {
          const preview = frame?.type === 'event'
            ? ` seq=${frame.event?.seq} type=${frame.event?.type} textChars=${contentText(frame.event?.data?.content ?? frame.event?.data?.message?.content).length}`
            : ''
          log.info(`agent-bridge: [follow ${follower.sessionId}] frame#${seen} ${String(frame?.type ?? 'unknown')}${preview}`)
        }
        if (frame?.type === 'snapshot') {
          const cursor = Number(frame.cursor)
          if (Number.isFinite(cursor) && cursor > follower.cursor) follower.cursor = cursor
          if (!follower.ready) {
            follower.ready = true
            follower.resolveReady?.()
          }
          continue
        }
        if (frame?.type === 'event') applyEvent(follower, frame.event)
      }
      if (process.env.DSH_AGENT_BRIDGE_DEBUG === '1') {
        log.warn(`agent-bridge: [follow ${follower.sessionId}] stream ended after ${seen} frame(s)`)
      }
    } catch (error) {
      if (!follower.controller.signal.aborted) {
        log.warn(`agent-bridge: session ${follower.sessionId} follow failed: ${String(error?.message ?? error)}`)
      }
    } finally {
      if (!follower.ready) {
        follower.ready = true
        follower.resolveReady?.()
      }
    }
  }

  function applyEvent(follower, event) {
    const seq = Number(event?.seq)
    if (!Number.isFinite(seq)) return
    if (seq > follower.cursor) follower.cursor = seq
    const type = event?.type
    const data = event?.data
    const turn = type === 'turn/end' ? asNumber(data?.turn) : undefined
    const reason = type === 'turn/end' ? (typeof data?.reason === 'string' ? data.reason : data?.reason?.kind) : undefined
    const done = ['completed', 'max-tokens', 'done'].includes(reason)
    for (const task of follower.tasks.values()) {
      if (terminal(task.state)) {
        if (task.state === 'done' && done && (turn === undefined || task.lastStopTurn === undefined || turn > task.lastStopTurn)) {
          if (turn !== undefined) task.lastStopTurn = turn
          reportDshStopped(task, seq)
        }
        continue
      }
      if (type === 'user/message') {
        const text = contentText(data?.content)
        if (text.includes(task.marker)) {
          if (!task.matched && task.lifecycleEventId) {
            void reportRuntime({ transportTaskId: task.taskId, eventId: task.lifecycleEventId, phase: 'start' })
          }
          task.matched = true
          task.matchedSeq = seq
          task.state = 'running'
          task.updatedAt = isoNow()
          const turn = asNumber(data?.turn)
          if (turn !== undefined) task.matchTurn = turn
          log.info(`agent-bridge: task ${task.taskId} injected into ${task.sessionId}`)
        }
        continue
      }
      if (task.matched !== true) continue
      if (seq <= (task.matchedSeq ?? task.baselineSeq ?? -1)) continue
      if (type === 'turn/start') {
        task.state = 'running'
        task.turnSeq = seq
        continue
      }
      if (type === 'assistant/message') {
        const text = contentText(data?.message?.content)
        if (text.length > 0) {
          task.reply = { text, at: isoNow() }
          task.turnSeq = seq
          task.updatedAt = isoNow()
        }
        continue
      }
      if (type === 'turn/end') {
        if (task.matchTurn !== undefined && turn !== undefined && turn < task.matchTurn) continue
        task.state = done ? 'done' : 'error'
        if (task.state === 'error') {
          task.error = {
            code: `dsh/turn-${reason ?? 'unknown'}`,
            message: `DSH turn 结束状态：${reason ?? 'unknown'}`,
          }
        }
        task.turnEnd = { reason: reason ?? 'unknown', at: isoNow() }
        if (task.lifecycleEventId) {
          void reportRuntime({ transportTaskId: task.taskId, eventId: task.lifecycleEventId, phase: 'end', at: task.turnEnd.at })
        }
        task.updatedAt = isoNow()
        if (task.timer !== undefined) {
          clearTimeout(task.timer)
          task.timer = undefined
        }
        settleWaiters(task)
        persist()
        if (task.state === 'error') void reportDshFailure(task)
        else if (task.state === 'done') {
          task.lastStopTurn = turn
          reportDshStopped(task, seq)
        }
        void store.audit({
          direction: task.direction,
          taskId: task.taskId,
          sessionId: task.sessionId,
          state: task.state,
          ...(task.error?.code && { errorCode: task.error.code }),
          replyChars: task.reply?.text?.length ?? 0,
        })
        log.info(`agent-bridge: task ${task.taskId} settled as ${task.state}`)
      }
    }
    scheduleIdleCleanup(follower)
  }

  function scheduleIdleCleanup(follower) {
    if (follower.idleTimer !== undefined) return
    follower.idleTimer = setTimeout(() => {
      follower.idleTimer = undefined
      const busy = [...follower.tasks.values()].some(task => !terminal(task.state) || (task.state === 'done' && task.stopEventId))
      if (!busy) dropFollower(follower.sessionId)
    }, FOLLOWER_IDLE_MS)
    follower.idleTimer.unref?.()
  }

  function dropFollower(sessionId) {
    const follower = followers.get(sessionId)
    if (follower === undefined) return
    followers.delete(sessionId)
    follower.closed = true
    if (follower.idleTimer !== undefined) clearTimeout(follower.idleTimer)
    follower.idleTimer = undefined
    try {
      follower.controller.abort()
    } catch {
      /* already aborted */
    }
    follower.resolveReady?.()
    for (const task of follower.tasks.values()) {
      if (task.timer !== undefined) clearTimeout(task.timer)
      task.timer = undefined
      settleWaiters(task)
    }
    follower.tasks.clear()
  }

  /* ── sessions ─────────────────────────────────────────────────────── */

  async function listSessions() {
    const result = await ctx.sessionController?.list?.({})
    const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : []
    return items.filter((item) => item !== null && typeof item === 'object')
  }

  /**
   * One probe row for every session id representation we might see. The REST
   * form (`session-<uuid>`) and the bare uuid are the same session; keeping both
   * aligned keeps an explicit caller objective from mismatching on shape alone.
   */
  function probeRow(item) {
    const row = publicSession(item)
    if (row.sessionId !== undefined) {
      row.id = row.sessionId
      row.key = canonicalId(row.sessionId)
    }
    return row
  }

  function canonicalId(id) {
    if (typeof id !== 'string') return undefined
    return /^session-/u.test(id) ? id.slice('session-'.length) : id
  }

  function publicSession(item) {
    const id = asString(item.sessionId) ?? asString(item.id) ?? asString(item.id?.sessionId) ?? asString(item.session?.id)
    return {
      sessionId: id,
      id,
      title: asString(item.title) ?? asString(item.session?.title) ?? asString(item.header?.title) ?? '',
      cwd: asString(item.cwd) ?? asString(item.session?.cwd) ?? asString(item.header?.cwd) ?? '',
      running: item.running === true,
      blank: item.blank === true,
      agentAvailable: item.agentAvailable !== false,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : typeof item.updatedAt === 'number' ? new Date(item.updatedAt).toISOString() : undefined,
      ...dshModel(item),
    }
  }

  async function pickSession(explicitId, allowBlank = false) {
    const items = (await listSessions()).map(publicSession)
    const usable = items.filter((item) => item.agentAvailable !== false && item.blank !== true)
    if (explicitId !== undefined) {
      const wanted = canonicalId(explicitId)
      const hit = (allowBlank ? items.filter(item => item.agentAvailable) : usable).find(item => canonicalId(item.sessionId) === wanted)
      if (hit === undefined) throw new BridgeError('dsh/session-not-found', `DSH 会话不存在或不可接消息：${explicitId}`, 404)
      return hit
    }
    const workspace = normalizePath(workspaceRoot)
    const inWorkspace = usable.filter((item) => workspace !== undefined && normalizePath(item.cwd) === workspace)
    const pool = inWorkspace.length > 0 ? inWorkspace : usable
    if (pool.length === 0) throw new BridgeError('bridge/not-ready', '当前没有可用的 DSH 会话', 503)
    pool.sort((left, right) => {
      const runningDelta = Number(right.running === true) - Number(left.running === true)
      if (runningDelta !== 0) return runningDelta
      const rightAt = Date.parse(right.updatedAt ?? '') || 0
      const leftAt = Date.parse(left.updatedAt ?? '') || 0
      return rightAt - leftAt
    })
    return pool[0]
  }

  /* ── Codex → DSH ──────────────────────────────────────────────────── */

  function formatInjection({ taskId, status, title, summary, refs, replyThreadId, replyRequired, lifecycleHeader }) {
    if (lifecycleHeader) return summary
    const lines = [`📨 [Codex → DSH] ${status} ｜ ${title}`]
    if (summary.length > 0) lines.push(clip(summary, MAX_SUMMARY))
    if (refs.length > 0) lines.push(`refs: ${refs.join(' ; ')}`)
    if (replyRequired === false) lines.push('【无需回复】本通知不要求回复；不要向对方发送消息、确认或回执。')
    else lines.push('【需要回复】回信目标 Codex threadId=' + replyThreadId + '；关联 taskId=' + taskId + '。请主动调用 codex_task(thread=' + replyThreadId + ', delivery=queue, message=含本taskId的实际进度/结果)发送回报。只在本会话回复或写报告文件不算投递；Codex不会主动读取未闭环内容。遇到工具不可用时如实标记未发送，禁止要求对方改为读文件。')
    return lines.join('\n')
  }

  async function sendTask(input, options = {}) {
    const summary = asString(input?.summary) ?? ''
    if (summary.length > MAX_SUMMARY) throw new BridgeError('request/too-large', `任务正文长度 ${summary.length} 字符，当前上限 ${MAX_SUMMARY} 字符；请缩短或提供文件引用；未发送`, 413)
    const replyRequired = input?.replyRequired !== false
    const lifecycleHeader = options.lifecycleHeader
    const marker = lifecycleHeader ? undefined : /^\[Agent Bridge Reply-To: codex ([0-9a-f-]{36})\]$/imu.exec(input?.summary ?? '')?.[1]
    const explicit = asString(input?.replyThreadId)
    if (marker && explicit && marker.toLowerCase() !== explicit.toLowerCase()) throw new BridgeError('reply/address-conflict','回信目标字段与显式Reply-To标记冲突',400)
    const replyThreadId = explicit ?? marker
    if (replyRequired && !lifecycleHeader && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(replyThreadId ?? '')) throw new BridgeError('reply/address-required','必须提供当前真实Codex thread UUID作为replyThreadId，或在summary中提供显式[Agent Bridge Reply-To: codex <UUID>]标记；不能使用PID或猜最新会话',400)
    const requestId = asString(input?.requestId)
    if (requestId !== undefined && requestIds.has(requestId)) {
      const existing = tasks.get(requestIds.get(requestId))
      if (existing !== undefined) {
        if (existing.replyThreadId && existing.replyThreadId !== replyThreadId) throw new BridgeError('request/conflict','幂等请求的回信目标不同',409)
        return {
          taskId: existing.taskId,
          sessionId: existing.sessionId,
          accepted: true,
          replayed: true,
        }
      }
    }
    const title = clip(asString(input?.title) ?? '(无标题)', 200)
    const rawStatus = asString(input?.status)?.toUpperCase()
    const status = STATUSES.has(rawStatus) ? rawStatus : 'INFO'
    const refs = Array.isArray(input?.refs) ? input.refs.filter((item) => typeof item === 'string').slice(0, 10) : []
    const mode = input?.mode === 'steer' ? 'steer' : 'queue'
    const session = await pickSession(asString(input?.sessionId), Boolean(lifecycleHeader))

    const follower = ensureFollower(session.sessionId)
    await follower.readyPromise
    let baselineSeq = follower.cursor
    const task = createTask({
      sessionId: session.sessionId,
      cwd: asString(session.cwd),
      title,
      status,
      summary,
      refs,
      baselineSeq,
      replyThreadId,
      lifecycleHeader,
      replyRequired,
      direction: options.direction ?? 'codex->dsh',
    })
    follower.tasks.set(task.taskId, task)
    const text = formatInjection({ taskId: task.taskId, status, title, summary, refs, replyThreadId, replyRequired, lifecycleHeader })
    try {
      await injectPrompt(session.sessionId, task.taskId, mode, text, options.signal)
    } catch (error) {      task.state = 'error'
      task.error = { code: 'dsh/prompt-failed', message: String(error?.message ?? error) }
      task.updatedAt = isoNow()
      if (task.timer !== undefined) clearTimeout(task.timer)
      task.timer = undefined
      settleWaiters(task)
      persist()
      throw new BridgeError('dsh/prompt-failed', task.error.message, 503)
    }
    if (requestId !== undefined) requestIds.set(requestId, task.taskId)
    persist()
    void store.audit({
      direction: task.direction,
      taskId: task.taskId,
      sessionId: session.sessionId,
      status,
      summaryChars: summary.length,
    })
    return { taskId: task.taskId, sessionId: session.sessionId, accepted: true, replayed: false }
  }

  /**
   * Inject one task message into a DSH session.
   *
   * `sessionController.prompt` dereferences its abort signal immediately
   * (`signal.throwIfAborted()`), so an undefined signal — which is what an
   * ordinary bridge call supplies — fails before the message is ever queued
   * with `Cannot read properties of undefined (reading 'throwIfAborted')`.
   * Always hand it a real AbortSignal, and only abort when the caller actually
   * asked for cancellation.
   */
  async function injectPrompt(sessionId, taskId, mode, text, externalSignal) {
    const controller = new AbortController()
    const forwardAbort = () => controller.abort(externalSignal?.reason)
    if (externalSignal?.aborted === true) forwardAbort()
    else externalSignal?.addEventListener?.('abort', forwardAbort, { once: true })
    try {
      const accepted = await ctx.sessionController.prompt(
        {
          requestId: `agent-bridge:${taskId}`,
          sessionId,
          mode,
          content: [{ type: 'text', text }],
        },
        controller.signal,
      )
      if (accepted?.accepted !== true) throw new Error('sessionController.prompt did not accept the message')
      log.info(`agent-bridge: injected task ${taskId} into ${sessionId} (mode=${mode})`)
      return accepted
    } finally {
      externalSignal?.removeEventListener?.('abort', forwardAbort)
    }
  }

  function requireTask(taskId) {
    const record = tasks.get(taskId)
    const task = record?.direction === 'antigravity->dsh' ? undefined : record
    if (task === undefined) throw new BridgeError('not-found', `任务不存在：${taskId}`, 404)
    return task
  }

  /**
   * Diagnostic tail: observes one session's follow stream for a short window
   * without injecting anything. Read-only, loopback + token guarded.
   */
  async function debugFollow() {
    throw new BridgeError('content/push-only','全局会话正文调试不可作为主动拉取旁路；未闭环等待对方投递，闭环后仅按具体任务读取归档',403)
  }

  async function waitTask(taskId, waitMs) {
    const task = requireTask(taskId)
    if (terminal(task.state)) return publicTask(task)
    const budget = clampNumber(waitMs, 0, maxWaitMs, 0)
    if (budget <= 0) return publicTask(task)
    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        task.waiters.delete(finish)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, budget)
      timer.unref?.()
      task.waiters.add(finish)
      // A settle that raced with the check above must not leave us waiting.
      if (terminal(task.state)) finish()
    })
    return publicTask(task)
  }

  /* ── HTTP plumbing ────────────────────────────────────────────────── */

  function updateEndpoint(host) {
    if (standalone || upstreamHub || !publishOnRequest) return
    if (typeof host !== 'string' || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/u.test(host)) return
    const baseUrl = `http://${host}${prefix}`
    if (endpointWritten === baseUrl) return
    endpointWritten = baseUrl
    void store
      .writeEndpoint({
        protocol: 1,
        baseUrl,
        tokenPath: store.tokenPath,
        workspaceRoot,
        pluginVersion: version,
        updatedAt: isoNow(),
      })
      .catch((error) => log.warn(`agent-bridge: could not write endpoint.json: ${String(error)}`))
  }

  function requireLoopback(req) {
    const address = req.socket?.remoteAddress
    if (address && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) {
      throw new BridgeError('auth/not-loopback', '此桥接端点只接受本机请求', 403)
    }
  }

  function authorized(req) {
    const header = req.headers?.authorization
    if (typeof header !== 'string' || !header.toLowerCase().startsWith('bearer ')) {
      throw new BridgeError('auth/missing-token', '缺少 Bearer token', 401)
    }
    const provided = Buffer.from(header.slice(7).trim(), 'utf8')
    const expected = Buffer.from(store.token(), 'utf8')
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      throw new BridgeError('auth/invalid-token', 'token 不匹配', 403)
    }
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          reject(new BridgeError('request/too-large', `请求体超过 ${MAX_BODY_BYTES} 字节`, 413))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        if (raw.length === 0) {
          resolve({})
          return
        }
        try {
          const parsed = JSON.parse(raw)
          resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
        } catch {
          reject(new BridgeError('request/bad-request', '请求体不是合法 JSON', 400))
        }
      })
      req.on('error', (error) => reject(error))
    })
  }

  function sendJson(res, status, payload) {
    if (res.writableEnded || res.destroyed) return
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  function sendValue(res, value) {
    sendJson(res, 200, { ok: true, value })
  }

  function sendFailure(res, error) {
    const status = Number.isInteger(error?.status) ? error.status : 500
    const code = typeof error?.code === 'string' ? error.code : 'bridge/internal'
    const message = String(error?.message ?? error ?? 'unknown error')
    sendJson(res, status, { ok: false, error: { code, message } })
  }

  const codexStatus = () => {
    if (codexRef.client === null || codexRef.client === undefined) {
      return { available: false, error: codexRef.error ?? 'codex-client-unavailable' }
    }
    if (standalone && codexRef.client.available === false) {
      return { available: false, error: 'codex/cli-not-found' }
    }
    return { available: true, bin: codexRef.client.binPath ?? codexRef.client.codexBin ?? codexRef.binPath ?? null }
  }

  async function healthValue() {
    const sessions = await listSessions().catch(() => [])
    const open = [...tasks.values()].filter((task) => !terminal(task.state)).length
    return {
      version,
      protocol: 1,
      ...(standalone && { hubMode: 'standalone' }),
      readPolicy: 'open-local',
      console: { path: (prefix === '/' ? '' : prefix) + '/ui', accessTool: 'bridge_routing' },
      supportedSides: SUPPORTED_SIDES,
      workspaceRoot,
      dsh: {
        ...(standalone && { available: Boolean(dshPeer) }),
        sessions: sessions.length,
        running: sessions.filter((item) => item.running === true).length,
      },
      codex: codexStatus(),
      antigravity: { available: !disposed, pendingInbox: antigravityClient.pendingCount() },
      toolRegistrationErrors: {
        codexTools: codexRef.toolRegistrationErrors?.codexTools ?? null,
        lifecycleTools: codexRef.toolRegistrationErrors?.lifecycleTools ?? null,
      },
      tasks: standalone ? lifecycle.taskCounts() : { open, total: tasks.size },
    }
  }

  async function inboxValue(args, res) {
    if (upstreamHub) return upstream('v2/inbox', args)
    const problem = argumentError(INBOX_SCHEMA, args)
    if (problem) throw new BridgeError('request/bad-request', problem)
    const actor = lifecycle.verifyAgent(args.actorId, args.agentKey)
    if (actor.side !== 'antigravity') throw new BridgeError('inbox/forbidden', '此收件箱仅供已注册的 Antigravity 接收方使用', 403)
    if (args.action === 'pending-steer') return { count: antigravityClient.pendingSteer(actor.id) }
    if (args.action === 'inspect') {
      const { messages, ...counts } = antigravityClient.inspect(actor.id, args.limit)
      return { ...counts, ...lifecycle.inboxReminderContext(actor.id, messages, args.includeAwaiting === true) }
    }
    const opts = { actorId: actor.id, limit: args.limit }
    if (args.action === 'list') return { messages: antigravityClient.list(opts) }
    if (args.action === 'ack') {
      if (!args.messageId?.trim()) throw new BridgeError('request/bad-request', 'ack 需要 messageId')
      return antigravityClient.ack({ actorId: actor.id, messageId: args.messageId })
    }
    const controller = new AbortController()
    const disconnect = () => controller.abort()
    res.once('close', disconnect)
    if (res.destroyed) disconnect()
    try {
      return { messages: await antigravityClient.wait({ ...opts, waitMs: args.waitMs, signal: controller.signal }) }
    } finally {
      res.off('close', disconnect)
    }
  }

  async function alertValue(req) {
    requireLoopback(req)
    const args = await readBody(req)
    const fields = ['taskId', 'transportTaskId', 'errorCode', 'actorId', 'agentKey', 'eventId', 'signalId', 'at']
    const identifiers = [args.taskId, args.transportTaskId].filter(id => id !== undefined)
    if (Object.keys(args).some(key => !fields.includes(key) || typeof args[key] !== 'string') ||
        !identifiers.length || identifiers.some(id => !id.trim() || id.length > 200)) {
      throw new BridgeError('request/bad-request', '告警仅接受任务编号、错误码及可选身份凭据')
    }
    if (req.headers?.authorization !== undefined || (!args.actorId && !args.agentKey)) {
      authorized(req)
    }
    if ((args.actorId !== undefined || args.agentKey !== undefined) && (!args.actorId || !args.agentKey)) {
      throw new BridgeError('agent/unauthorized', '需要 actorId 和 agentKey', 403)
    }
    const hostObservation = args.eventId !== undefined || args.signalId !== undefined || args.at !== undefined
    if (hostObservation) {
      authorized(req)
      if (args.errorCode !== 'target/stopped' || !args.transportTaskId ||
          !args.eventId?.length || args.eventId.length > 200 || !args.signalId?.length || args.signalId.length > 128 ||
          (args.at !== undefined && args.at.length > 32)) {
        throw new BridgeError('request/bad-request', '回合事件须携带对应的投递和回合标识')
      }
    }
    if (upstreamHub) return upstream('v2/alert', args)
    if (args.errorCode !== 'target/stopped') return lifecycle.reportFailure(args)
    if (!hostObservation) return lifecycle.reportTargetStopped(args)
    const { scheduled, completion } = await lifecycle.reportTargetStopped(args, { wait: false })
    void completion.catch(error => log.warn(`agent-bridge: stopped notice could not be recorded (${error.code ?? 'bridge/internal'})`))
    return { scheduled }
  }

  function registerDshPeer(args) {
    if (args.action === 'unregister') {
      if (dshPeer?.deliveryEndpoint === args.deliveryEndpoint) dshPeer = undefined
      return { available: Boolean(dshPeer) }
    }
    const deliveryEndpoint = loopbackHttpUrl(args.deliveryEndpoint)
    const statusEndpoint = args.statusEndpoint === undefined ? undefined : loopbackHttpUrl(args.statusEndpoint)
    const bridgeEndpoint = args.bridgeEndpoint === undefined ? undefined : loopbackHttpUrl(args.bridgeEndpoint)
    if (!deliveryEndpoint || (args.statusEndpoint !== undefined && !statusEndpoint) ||
        (args.bridgeEndpoint !== undefined && (!bridgeEndpoint || !bridgeEndpoint.pathname.endsWith('/')))) {
      throw new BridgeError('dsh/invalid-endpoint', 'DeepSeek peer 需要本机回环 HTTP deliveryEndpoint')
    }
    dshPeer = { deliveryEndpoint: deliveryEndpoint.href, statusEndpoint, bridgeEndpoint }
    return { available: true }
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = req.method ?? 'GET'
    const route = prefix === '/' ? url.pathname : url.pathname.slice(prefix.length) || '/'
    try {
      if (standalone && prefix !== '/' && method === 'GET' && url.pathname === '/ui') {
        requireLoopback(req)
        res.writeHead(302, { location: prefix + '/ui', 'cache-control': 'no-store' })
        res.end()
        return
      }
      if (prefix !== '/' && url.pathname !== prefix && !url.pathname.startsWith(prefix + '/')) {
        throw new BridgeError('request/unsupported', '不是 agent-bridge 端点', 404)
      }
      updateEndpoint(req.headers?.host)
      if (method === 'GET' && route === '/ping') {
        sendValue(res, { protocol: 1, pid: process.pid, ...(standalone && { hubMode: 'standalone' }) })
        return
      }
      if (method === 'POST' && route === '/v2/alert') {
        sendValue(res, await alertValue(req))
        return
      }
      if (controlRoute(route)) {
        requireLoopback(req)
        if (!upstreamHub) return await controlPanel.handle({ req, res, route, method, url, authorize: authorized, readBody, sendValue })
        if (route === '/ui' && method === 'GET') {
          res.writeHead(303, { location: new URL('ui', upstreamHub).href, 'cache-control': 'no-store' })
          res.end()
          return
        }
        authorized(req)
        sendValue(res, await upstream(route.slice(1) + url.search, method === 'GET' ? undefined : await readBody(req)))
        return
      }
      authorized(req)
      if (method === 'POST' && (route === '/v2/agent' || route === '/v2/task')) {
        if (route === '/v2/agent') requireLoopback(req)
        sendValue(res, await lifecycleCommand(route.endsWith('/agent') ? 'agent' : 'task', await readBody(req)))
        return
      }
      if (method === 'POST' && route === '/v2/inbox') {
        sendValue(res, await inboxValue(await readBody(req), res))
        return
      }
      if (method === 'POST' && route === '/v2/inbox/route') {
        requireLoopback(req)
        const { sessionId } = await readBody(req)
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
          throw new BridgeError('request/bad-request', '需要当前 Antigravity 会话编号')
        }
        sendValue(res, upstreamHub ? await upstream('v2/inbox/route', { sessionId }) : { route: lifecycle.antigravityRoute(sessionId) })
        return
      }
      if (method === 'POST' && route === '/v2/transport/access') {
        const { transportTaskId } = await readBody(req)
        sendValue(res, await transportAccess(transportTaskId))
        return
      }
      if (standalone && method === 'POST' && route === '/v2/peer/dsh') {
        sendValue(res, registerDshPeer(await readBody(req)))
        return
      }
      if (standalone && method === 'POST' && route === '/v2/peer/dsh/timing') {
        requireLoopback(req)
        const args = await readBody(req)
        if (typeof args.transportTaskId !== 'string' || typeof args.eventId !== 'string' ||
            !['start', 'end'].includes(args.phase) || typeof args.at !== 'string') {
          throw new BridgeError('request/bad-request', '缺少 DSH 传输计时字段')
        }
        await lifecycle.recordRuntime({ transportTaskId: args.transportTaskId, eventId: args.eventId, phase: args.phase, at: args.at })
        sendValue(res, { recorded: true })
        return
      }
      if (upstreamHub && method === 'POST' && route === '/v2/peer/dsh/deliver') {
        const input = await readBody(req)
        const { header } = input
        if (!header || typeof input.sessionId !== 'string' || typeof header.event !== 'string' ||
            (input.replyRequired !== false && !SUPPORTED_SIDES.includes(header.side))) {
          throw new BridgeError('request/bad-request', '缺少 DeepSeek peer 投递字段')
        }
        sendValue(res, await sendTask(input, { lifecycleHeader: header, direction: `${header.side}->dsh` }))
        return
      }
      if (upstreamHub && method === 'POST' && route === '/v2/peer/dsh/status') {
        const { transportTaskId } = await readBody(req)
        const task = tasks.get(transportTaskId)
        if (!task) throw new BridgeError('not-found', 'DeepSeek peer 找不到传输任务', 404)
        sendValue(res, legacyResultView(task, false))
        return
      }
      if (upstreamHub && method === 'POST' && route === '/v2/peer/dsh/unwatch') {
        const { transportTaskId } = await readBody(req)
        unwatchDshTurn(transportTaskId)
        sendValue(res, { available: true })
        return
      }
      if (upstreamHub && method === 'POST' && route === '/v2/peer/dsh/session/create') {
        requireLoopback(req)
        const input = await sessionCreateInput(await readBody(req))
        if (input.side !== 'deepseek') throw new BridgeError('request/bad-request', '此端点仅接受 DeepSeek 会话')
        sendValue(res, await createDshSession(ctx.sessionController, input, workspaceRoot))
        return
      }
      if (upstreamHub && method === 'GET' && route === '/v2/peer/dsh/catalog') {
        requireLoopback(req)
        sendValue(res, { models: await dshCatalog(ctx.sessionController) })
        return
      }
      if (upstreamHub && method === 'POST' && route === '/v2/peer/dsh/archive') {
        requireLoopback(req)
        const { protectedIds, selected, selectedRecords } = await readBody(req)
        const valid = list => Array.isArray(list) && list.every(id => typeof id === 'string' && /^tsk_[\w-]+$/u.test(id))
        const validRecords = list => Array.isArray(list) && list.every(item => Array.isArray(item) &&
          item.length === 2 && valid([item[0]]) && typeof item[1] === 'string' && item[1].length <= 1024)
        if (!valid(protectedIds) || (selected !== undefined && !valid(selected)) ||
            (selectedRecords !== undefined && !validRecords(selectedRecords))) {
          throw new BridgeError('request/bad-request', '归档清理需要有效传输编号')
        }
        const expected = selectedRecords ? new Map(selectedRecords) : selected && new Set(selected)
        sendValue(res, await legacyArchives(new Set(protectedIds), expected))
        return
      }
      if (upstreamHub && method === 'POST' && route === '/v2/peer/dsh/session') {
        requireLoopback(req)
        const { sessionId, requireAvailable } = await readBody(req)
        if (typeof sessionId !== 'string' || !sessionId.trim()) throw new BridgeError('request/bad-request', '需要 sessionId')
        sendValue(res, { available: true, ...await validateDshSession(sessionId, requireAvailable === true) })
        return
      }
      if (upstreamHub && method === 'GET' && route === '/v2/peer/dsh/sessions') {
        requireLoopback(req)
        sendValue(res, { sessions: await dshSessionHeaders() })
        return
      }
      if (method === 'GET' && route === '/health') {
        sendValue(res, await healthValue())
        return
      }
      if (dshPeer?.bridgeEndpoint && /^\/(?:sessions\/?|tasks(?:\/(?:[^/]+)(?:\/wait)?|\/)?)$/u.test(route) &&
          (method === 'GET' || method === 'POST')) {
        const body = method === 'POST' ? await readBody(req) : undefined
        const peerRoute = new URL(route.slice(1) + url.search, dshPeer.bridgeEndpoint)
        sendValue(res, await loopbackJson(peerRoute, { token: store.token(), body, timeoutMs: maxWaitMs + 5000 }))
        return
      }
      if (method === 'GET' && (route === '/sessions' || route === '/sessions/')) {
        const limit = clampNumber(url.searchParams.get('limit'), 1, 50, 10)
        const items = await listSessions()
        sendValue(res, { sessions: items.slice(0, limit).map(publicSession) })
        return
      }
      if (method === 'GET' && (route === '/debug/follow' || route === '/debug/follow/')) {
        sendValue(res, await debugFollow(url.searchParams))
        return
      }
      if (method === 'GET' && (route === '/tasks' || route === '/tasks/')) {        const limit = clampNumber(url.searchParams.get('limit'), 1, 100, 20)
        const items = [...tasks.values()]
          .filter(task => task.direction !== 'antigravity->dsh')
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
          .slice(0, limit)
        sendValue(res, { tasks: await Promise.all(items.map(publicTask)) })
        return
      }
      if (method === 'POST' && route === '/tasks/send') {
        const body = await readBody(req)
        sendValue(res, await sendTask(body))
        return
      }
      if (method === 'POST' && route === '/events') {
        const body = await readBody(req)
        if (!autoNotify) {
          sendValue(res, { delivered: false, reason: 'disabled' })
          return
        }
        const threadId = asString(body?.threadId) ?? 'unknown-thread'
        const status = asString(body?.status)?.toUpperCase()
        const result = await sendTask(
          {
            requestId: `hook:${threadId}:${asString(body?.turnId) ?? Date.now()}`,
            title: asString(body?.title) ?? `Codex 会话 ${threadId.slice(0, 8)} 一轮结束`,
            status: STATUSES.has(status) ? status : 'INFO',
            summary: asString(body?.summary) ?? 'Codex Stop hook 上报（未携带摘要）。',
            refs: [`codex-thread:${threadId}`],
          },
          { direction: 'codex-hook' },
        )
        sendValue(res, { delivered: true, taskId: result.taskId, sessionId: result.sessionId })
        return
      }
      const single = /^\/tasks\/([^/]+)$/u.exec(route)
      if (single !== null && method === 'GET') {
        sendValue(res, await publicTask(requireTask(decodeURIComponent(single[1]))))
        return
      }
      const wait = /^\/tasks\/([^/]+)\/wait$/u.exec(route)
      if (wait !== null && method === 'POST') {
        const body = await readBody(req)
        sendValue(res, await waitTask(decodeURIComponent(wait[1]), asNumber(body?.waitMs)))
        return
      }
      throw new BridgeError('request/unsupported', `${method} ${prefix}${route} 不是 agent-bridge 端点`, 404)
    } catch (error) {
      if (res.headersSent !== true) sendFailure(res, error)
    }
  }

  async function init() {
    await store.init()
    if (!upstreamHub) {
      await antigravityClient.init()
      await lifecycle.init()
      await controlPanel.init()
      await codexRef.client?.recoverPendingResumes?.()
    }
    if (!standalone) await restore()
    log.info(`agent-bridge: state at ${store.dir}`)
  }

  function dispose() {
    disposed = true
    lifecycle.disposeStopNotices()
    for (const watch of stopWatches.values()) watch.close()
    stopWatches.clear()
    for (const close of timingWatches) close()
    removeCodexErrorListener?.()
    removeCodexStartListener?.()
    removeCodexDoneListener?.()
    removeCodexFallbackListener?.()
    antigravityClient.dispose()
    for (const sessionId of [...followers.keys()]) dropFollower(sessionId)
    for (const task of tasks.values()) {
      if (task.timer !== undefined) clearTimeout(task.timer)
      task.timer = undefined
      task.waiters.clear()
    }
  }

  return {
    prefix,
    init,
    handle,
    dispose,
    sendTask,
    lifecycle: { ...lifecycle, command: lifecycleCommand, async whenIdle() {
      await lifecycle.whenIdle()
      await controlPanel.whenIdle()
    } },
    transportAccess,
    watchCodexClient,
    disableRequestDiscovery() { publishOnRequest = false },
    attachStandalone(baseUrl) {
      upstreamHub = new URL(baseUrl)
      if (!upstreamHub.pathname.endsWith('/')) upstreamHub.pathname += '/'
    },
    publicSession,
    listSessions,
    healthValue,
    codexStatus,
    tasksSummary: () => ({
      open: [...tasks.values()].filter((task) => !terminal(task.state)).length,
      total: tasks.size,
    }),
    workspaceRoot,
    version,
  }
}

function codexReceiptNote(channel, state, note, fallback) {
  if (channel === 'queue') return fallback + (note ?? '已提交给 Codex Desktop 队列，等待桌面会话消费。')
  const descriptions = {
    queued: '已由桥接器接收，等待 Codex CLI 启动 resume 回合。',
    running: '后台 Codex CLI 正在执行 resume 回合。',
    done: '后台 Codex CLI 的 resume 回合已结束。',
    error: '后台 Codex CLI 的 resume 执行失败，请查看错误状态。',
  }
  return fallback + (descriptions[state] ?? '实际投递通道为 resume。')
}

function clampNumber(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/**
 * Wait for a terminal state with a deadline helper used by tools and tests.
 * Exported for reuse; not part of the HTTP surface.
 */
export async function waitUntil(check, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() >= deadline) return undefined
    await sleep(intervalMs)
  }
}
