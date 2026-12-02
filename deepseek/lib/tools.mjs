import {legacyResultView} from './read-policy.mjs'
/**
 * DSH tools that let a DSH agent push work to an existing Codex thread and
 * inspect transport metadata. Replies must be actively pushed to this chat.
 * Transport: local `codex` CLI subprocess (exec resume / queue),
 * implemented by lib/codex-client.mjs.
 */
import { parameterSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { clip } from './util.mjs'

const MAX_TOOL_REPLY = 6000
const TASKS_DIR = join(homedir(), '.dsh', 'agent-bridge', 'codex-tasks')

const FAIL = (code, message) => {
  const error = new Error(message)
  error.code = code
  return error
}

const text = (value) => [{ type: 'text', text: value }]

export function registerTools(ctx, deps) {
  const { bridge, codexRef, store } = deps
  const disposers = []

  const requireClient = () => {
    if (codexRef.client === null || codexRef.client === undefined) {
      throw FAIL('codex/unavailable', `Codex 客户端不可用：${codexRef.error ?? 'unknown'}`)
    }
    return codexRef.client
  }

  const replyPathOf = (taskId) => join(store.dir, 'codex-tasks', taskId, 'reply.txt')

  const describeResult = (args, value) => {
    const name = value.title ?? args.title ?? 'Codex 任务'
    const lines = [`【${name}】${value.state}`]
    if (value.reply !== undefined && value.reply !== null && value.reply.length > 0) {
      lines.push('', '--- Codex 回复 ---', clip(value.reply, MAX_TOOL_REPLY))
      if (value.replyPath) lines.push(`完整回复文件: ${value.replyPath}`)
    }
    if (value.error?.code) lines.push(`error: ${value.error.code}`)
    if (value.note) lines.push(value.note)
    if (value.taskId) lines.push(`taskId=${value.taskId}`)
    return lines.join('\n')
  }

  /* ── codex_task ───────────────────────────────────────────────────── */

  const codexTaskDefinition = {
    name: 'codex_task',
    description:
      'Send a task or message from this DeepSeek Harness session to an existing Codex thread on this machine. This tool returns transport status only; it does not wait for or read a reply. Any reply must be actively pushed into this chat. Never pull an open peer report. Use it to delegate work to the Codex agent (implementation, code review, file edits in its own thread) and to keep long-running work off this conversation. Delivery defaults to "queue" for messages to a Desktop/TUI-owned chat; the current turn must finish before the queued message can run. Always pass the exact `thread` supplied by the recipient or selected from codex_threads; never guess the latest thread. Explicit "resume" is only for an idle thread not owned by another client and starts a separate CLI run. Queue acceptance does not prove consumption or a reply.',
    parameters: {
      message: {
        type: 'string',
        required: true,
        description: 'Task text for the Codex agent. Be self-contained: goal, files, constraints, and how to report back.',
      },
      thread: {
        type: 'string',
        required: true,
        description: 'Exact recipient Codex thread UUID. Required to prevent messages reaching an unrelated latest chat.',
      },
      delivery: {
        type: 'string',
        enum: ['resume', 'queue'],
        description: 'queue (default) appends a message to the specified existing chat without competing for its writer; resume explicitly starts a CLI run on an unowned thread.',
      },
      title: {
        type: 'string',
        description: 'Short label for this delegation, shown in task listings and logs.',
      },
      waitMs: {
        type: 'number',
        description: 'Deprecated compatibility field; sending never waits for or reads the peer reply.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        required: ['taskId', 'threadId', 'state'],
        properties: {
          taskId: { type: 'string' },
          threadId: { type: 'string' },
          state: { type: 'string' },
          reply: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          replyPath: { type: 'string' },
          turnEnd: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          error: { type: 'object', additionalProperties: true },
          note: { type: 'string' },
        },
      },
      render: (args, value) => text(describeResult(args, value)),
    },
    timeoutMs: 150000,
    async execute(args) {
      const client = requireClient()
      const message = typeof args?.message === 'string' ? args.message.trim() : ''
      if (message.length === 0) throw FAIL('request/bad-request', 'message 不能为空')
      const delivery = args?.delivery === 'resume' ? 'resume' : 'queue'
      let threadId = typeof args?.thread === 'string' ? args.thread.trim() : ''
      if (threadId.length === 0) throw FAIL('request/bad-request', 'thread 必须指定准确的接收聊天；不会自动选择最新聊天')
      const sent = await client.send({
        threadId,
        message,
        title: typeof args?.title === 'string' ? args.title : undefined,
        delivery,
      })
      return {...legacyResultView({...sent,threadId},false),note:'消息已提交传输；请等待对方主动发送消息。提交不证明队列接受、消费或验收。'}

    },
  }

  /* ── codex_result ─────────────────────────────────────────────────── */

  const codexResultDefinition = {
    name: 'codex_result',
    description:
      'Read metadata only while open; never wait for or pull peer body. Only verified bilateral closure permits this exact transport archive. done is not closure.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task id returned by codex_task.' },
      waitMs: {
        type: 'number',
        description: 'Deprecated compatibility field; ignored. codex_result always returns the current status immediately.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        required: ['taskId', 'state'],
        properties: {
          taskId: { type: 'string' },
          threadId: { type: 'string' },
          state: { type: 'string' },
          reply: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          replyPath: { type: 'string' },
          turnEnd: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          usage: { type: 'object', additionalProperties: true },
          error: { type: 'object', additionalProperties: true },
        },
      },
      render: (args, value) => text(describeResult(args, value)),
    },
    timeoutMs: 30000,
    async execute(args) {
      const client = requireClient()
      const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : ''
      if (taskId.length === 0) throw FAIL('request/bad-request', 'taskId 不能为空')
      const access = await bridge.transportAccess?.(taskId)
      if (access?.antigravity ?? bridge.lifecycle.isAntigravityTransport?.(taskId)) throw FAIL('codex/task-not-found', '旧版 Codex 投递任务不存在')
      const archived = access?.legacyArchived ?? bridge.lifecycle.isTransportClosed(taskId,{legacyAccess:true})
      const result = await client.status({taskId,metadataOnly:!archived})
      return legacyResultView({...result,taskId},archived)

    },
  }

  /* ── codex_threads ────────────────────────────────────────────────── */

  const codexThreadsDefinition = {
    name: 'codex_threads',
    description:
      'List Codex threads on this machine for this workspace, newest first, so a thread id can be passed to codex_task. This is the only remaining rollout read: it reads only the first-line/header metadata for thread discovery, never task or conversation bodies.',
    parameters: {
      cwd: { type: 'string', description: 'Workspace directory to filter threads by (defaults to this bridge workspace).' },
      limit: { type: 'number', description: 'Maximum threads to return (1-20, default 10).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        required: ['threads'],
        properties: {
          threads: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              required: ['threadId'],
              properties: {
                threadId: { type: 'string' },
                title: { type: 'string' },
                cwd: { type: 'string' },
                updatedAt: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        if (value.threads.length === 0) return text('没有找到 Codex 线程。')
        const rows = value.threads.map(
          (thread) => `${thread.title || '未命名会话'} · ${thread.threadId}`,
        )
        return text(rows.join('\n'))
      },
    },
    timeoutMs: 20000,
    async execute(args) {
      const client = requireClient()
      const limit = typeof args?.limit === 'number' ? Math.min(Math.max(1, Math.trunc(args.limit)), 20) : 10
      const cwd = typeof args?.cwd === 'string' && args.cwd.length > 0 ? args.cwd : deps.workspaceRoot
      const threads = await client.listThreads({ cwd, limit })
      return {
        threads: threads.slice(0, limit).map((thread) => ({
          threadId: thread.threadId,
          ...(thread.title === undefined ? {} : { title: thread.title }),
          ...(thread.cwd === undefined ? {} : { cwd: thread.cwd }),
          ...(thread.updatedAt === undefined ? {} : { updatedAt: thread.updatedAt }),
        })),
      }
    },
  }

  /* ── bridge_status ────────────────────────────────────────────────── */

  const bridgeStatusDefinition = {
    name: 'bridge_status',
    description:
      'Report the local Agent Bridge endpoint, workspace, supported sides, Codex availability, Antigravity pending inbox count and open tasks. Check the hub and target before retrying.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        required: ['ok', 'codex', 'tasks'],
        properties: {
          ok: { type: 'boolean' },
          baseUrl: { type: 'string' },
          protocol: { type: 'number' },
          workspaceRoot: { type: 'string' },
          codex: { type: 'object', additionalProperties: true },
          tasks: { type: 'object', additionalProperties: true },
          routeError: { type: 'string' },
        },
      },
      render: (_args, value) => text([
        value.routeError ? `桥接路由异常：${value.routeError}` : '桥接已加载。',
        `Codex ${value.codex.available ? '可用' : '不可用'}${value.codex.error ? `（${value.codex.error}）` : ''}。`,
        ...(value.antigravity ? [`Antigravity 待收消息 ${value.antigravity.pendingInbox} 条。`] : []),
        `DeepSeek 传输任务 ${value.tasks.open} 个进行中。`,
      ].join('\n')),
    },
    timeoutMs: 10000,
    async execute() {
      let endpoint
      try {
        endpoint = JSON.parse(await readFile(store.endpointPath, 'utf8'))
      } catch {
        endpoint = undefined
      }
      const health = await bridge.healthValue?.()
      return {
        ok: true,
        ...(endpoint?.baseUrl === undefined ? {} : { baseUrl: endpoint.baseUrl }),
        ...(endpoint?.protocol === undefined ? {} : { protocol: endpoint.protocol }),
        workspaceRoot: deps.workspaceRoot,
        codex: bridge.codexStatus(),
        ...(health && { supportedSides: health.supportedSides, antigravity: health.antigravity, readPolicy: health.readPolicy }),
        tasks: bridge.tasksSummary(),
        ...(typeof bridge.routeError === 'string' && bridge.routeError.length > 0 ? { routeError: bridge.routeError } : {}),
      }
    },
  }

  for (const definition of [codexTaskDefinition, codexResultDefinition, codexThreadsDefinition, bridgeStatusDefinition]) {
    disposers.push(ctx.tools.register({ ...definition, parameters: parameterSchemaSpecToJsonSchema(definition.parameters) }))
  }

  return disposers
}



