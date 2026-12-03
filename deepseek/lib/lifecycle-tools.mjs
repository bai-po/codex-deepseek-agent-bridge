import {readFile} from 'node:fs/promises'
import { resolve } from 'node:path'
import {AGENT_SCHEMA,TASK_SCHEMA,ROUTING_TOOL_SCHEMA,agentToolArgs,routingOperation} from './contracts.mjs'
import {IRON_RULES,T3_CROSS_SOFTWARE_RULES} from './rules.mjs'
import { agentKeyCache } from './agent-key-cache.mjs'
import { bridgeHome, discoverHub, loopbackJson } from './loopback.mjs'

const sideName = { codex: 'Codex', deepseek: 'DeepSeek Harness', antigravity: 'Antigravity' }
const taskState = {
  draft: '草稿', queued: '已入队', delivered: '已投递', awaiting_acceptance: '待验收',
  needs_changes: '待更正', blocked: '已受阻', closed: '已闭环', imported: '已导入',
}
const text = value => [{ type: 'text', text: value }]
const canonicalSessionId = id => id.trim().replace(/^session-/u, '')
// The DSH host validates a JSON Schema subset without numeric bounds.
// The lifecycle enforces the ranges for all three adapters.
const dshTaskSchema = {
  ...TASK_SCHEMA,
  properties: Object.fromEntries(Object.entries(TASK_SCHEMA.properties)
    .map(([name, { minimum, maximum, ...property }]) => [name, property])),
}

function renderOccupancy(agent) {
  if (agent.busy === true) return ` · 忙碌 · ${agent.activeTaskCount} · 由【${agent.activeTask.ownerDisplayName}】占用`
  if (agent.busy === false) return agent.unclosedCount ? ` · 空闲 · ${agent.unclosedCount} 待闭环` : ' · 空闲'
  return ''
}
const renderModel = agent => agent.modelLabel ? ' · ' + agent.modelLabel : ''

function renderAgent(_args, value) {
  if (value.sessions) {
    return text(value.sessions.map(session =>
      `${sideName[session.side]} · ${session.displayName}（${session.registered ? '已有路由' : '可连接'}）` +
      ` · ${session.sessionId}${session.agentId ? ` · ${session.agentId}` : ''}${renderModel(session)}${renderOccupancy(session)}`,
    ).join('\n') || '当前没有可发现的会话。')
  }
  if (value.agents) {
    return text(value.agents.map(agent =>
      `${sideName[agent.side]} · ${agent.displayName} · ${agent.id} · ${agent.sessionId}${renderModel(agent)}${renderOccupancy(agent)}`,
    ).join('\n') || '当前没有已登记的会话。')
  }
  const status = value.claimed === false ? '可接收任务，等待接收会话领取密钥' : '已登记';
  const summary = `【${value.displayName}】${status}${renderModel(value)}${renderOccupancy(value)}。`;
  // Native DSH tools give the model rendered content. Keep the minimum routing data usable.
  const routing = `agentId=${value.id}`;
  return text([summary, routing, ...(value.agentKey ? [`agentKey=${value.agentKey}（仅供当前会话私存）`] : [])].join('\n'))
}

function renderTask(args, value) {
  const summarize = task =>
    `【${task.title ?? '桥接任务'}】${task.deleted ? '已软删除' : taskState[task.state] ?? task.state} · ${task.id} · 修订 ${task.revision}` +
    (task.receipt?.fallbackMode ? ' · Codex steer 已回退 ' + task.receipt.fallbackMode : '')
  if (value.tasks) return text(value.tasks.map(summarize).join('\n') || '当前没有任务。')
  if (args.action !== 'get') return text(summarize(value))
  const evidence = [value.completion?.evidence, value.rejection?.evidence].filter(Boolean)
  return text([summarize(value), value.content, ...evidence].filter(Boolean).join('\n'))
}

function prepareAgent(args, exec) {
  const input = agentToolArgs(args, 'deepseek')
  const currentSessionId = exec?.agent?.id
  if (['register', 'claim'].includes(input.action) && typeof currentSessionId === 'string') {
    if (input.sessionId && canonicalSessionId(input.sessionId) !== canonicalSessionId(currentSessionId)) {
      throw Object.assign(new Error('请用当前 DeepSeek 会话登记或领取身份。'), { code: 'agent/unauthorized' })
    }
    input.sessionId = currentSessionId
  }
  return input
}

export function registerLifecycleTools(ctx,bridge,{stateDir=bridgeHome()}={}){
  const localKeys = agentKeyCache(stateDir)
  async function prepareTask(args, exec) {
    const input = { ...args, side: 'deepseek' }
    if (args.agentKey || !args.actorId?.startsWith('DS-')) return input
    const key = await localKeys.read(args.actorId)
    if (!key) return input
    const currentSessionId = exec?.agent?.id
    if (typeof currentSessionId === 'string') {
      const actor = await bridge.lifecycle.command('agent', { action: 'get', agentId: args.actorId })
      if (canonicalSessionId(actor.sessionId) !== canonicalSessionId(currentSessionId)) {
        throw Object.assign(new Error('请用当前 DeepSeek 会话的身份操作任务。'), { code: 'agent/unauthorized' })
      }
    }
    return { ...input, agentKey: key }
  }
  const descriptions={
    bridge_agent:'Discover real session titles. Discover/list/get report busy, activeTaskCount, latest active owner, unclosedCount and awaitingAcceptance. Ask for approval before connecting an unregistered target with userAuthorized:true. Use your current DeepSeek session to register or claim (use recoverKey:true if key was lost). ' + T3_CROSS_SOFTWARE_RULES.slice(-2).join(' '),
    bridge_task:'Manage the tri-party lifecycle: create/list/get/edit/delete/restore/send/refresh/correct/complete/confirm/block/close/reopen/import. Send and correct default to steer. Specify deliveryMode:queue for ordinary queue admission (recipient/queue-full). Codex defaults to background resume and reports the actual channel. Sends and corrections return recipient/busy when another owner has an active task on the target. Use forceBusy:true only for an intentional override. Set replyRequired=false for a one-way notice. When reporting results to the original sender, use replyToTaskId and replyToRevision. Use block when stuck. Your agentKey can be filled from the local cache. ' + [...IRON_RULES,...T3_CROSS_SOFTWARE_RULES].join(' '),
  }
  const defs = [
    ['bridge_agent', 'agent', AGENT_SCHEMA, renderAgent, prepareAgent],
    ['bridge_task', 'task', dshTaskSchema, renderTask, prepareTask],
  ].map(([name, kind, parameters, render, prepare]) => ({
    name, description: descriptions[name], parameters,
    output: { schema: { type: 'object', additionalProperties: true }, render },
    timeoutMs: 30000,
    execute: async (args, exec) => {
      const prepared = await prepare(args, exec)
      const result = await bridge.lifecycle.command(kind, prepared)
      if (kind === 'agent' && result?.id && result?.agentKey) await localKeys.save(result.id, result.agentKey)
      return result
    },
  }))
  defs.push({name:'bridge_manual',description:'Read the bundled Chinese Agent Bridge manual before using identity registration, task editing/deletion/sending or bilateral closure. Closed notices explicitly require no reply.',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:v.text}]},execute:async()=>({uri:'bridge://manual',text:await readFile(new URL('../MANUAL.md',import.meta.url),'utf8')})})
  defs.push({
    name: 'bridge_routing', parameters: ROUTING_TOOL_SCHEMA,
    description: '查询或更新三端共享分工、模型与 Codex 投递通道。用户说“打开后台/控制台”时直接用 action=console，返回可点击的一次性链接。DeepSeek Desktop 也可从左侧栏的 Agent Bridge 控制台入口打开。',
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => text(JSON.stringify(value)) },
    async execute(args) {
      const { route, body } = routingOperation(args)
      const endpoint = await discoverHub(stateDir)
      if (!endpoint) throw Object.assign(new Error('本机 Agent Bridge Hub 尚未就绪'), { code: 'bridge/not-ready' })
      const base = new URL(endpoint.baseUrl)
      if (!base.pathname.endsWith('/')) base.pathname += '/'
      const token = (await readFile(resolve(stateDir, endpoint.tokenPath || 'token'), 'utf8')).trim()
      return loopbackJson(new URL(route, base), { token, body })
    },
  })
  return defs.map(d=>ctx.tools.register(d))
}
