import {readFile} from 'node:fs/promises'
import {AGENT_SCHEMA,TASK_SCHEMA,agentToolArgs} from './contracts.mjs'
import {IRON_RULES,T3_CROSS_SOFTWARE_RULES} from './rules.mjs'

const sideName = { codex: 'Codex', deepseek: 'DeepSeek Harness', antigravity: 'Antigravity' }
const taskState = {
  draft: '草稿', queued: '已入队', delivered: '已投递', awaiting_acceptance: '待验收',
  needs_changes: '待更正', blocked: '已受阻', closed: '已闭环', imported: '已导入',
}
const text = value => [{ type: 'text', text: value }]

function renderAgent(_args, value) {
  if (value.sessions) {
    return text(value.sessions.map(session =>
      `${sideName[session.side]} · ${session.displayName}（${session.registered ? '已有路由' : '可连接'}）` +
      ` · ${session.sessionId}${session.agentId ? ` · ${session.agentId}` : ''}`,
    ).join('\n') || '当前没有可发现的会话。')
  }
  if (value.agents) {
    return text(value.agents.map(agent =>
      `${sideName[agent.side]} · ${agent.displayName} · ${agent.id} · ${agent.sessionId}`,
    ).join('\n') || '当前没有已登记的会话。')
  }
  const status = value.claimed === false ? '可接收任务，等待接收会话领取密钥' : '已登记';
  const summary = `【${value.displayName}】${status}。`;
  // Native DSH tools give the model rendered content. Keep the minimum routing data usable.
  const routing = `agentId=${value.id}`;
  return text([summary, routing, ...(value.agentKey ? [`agentKey=${value.agentKey}（仅供当前会话私存）`] : [])].join('\n'))
}

function renderTask(args, value) {
  const summarize = task =>
    `【${task.title ?? '桥接任务'}】${task.deleted ? '已软删除' : taskState[task.state] ?? task.state} · ${task.id} · 修订 ${task.revision}`
  if (value.tasks) return text(value.tasks.map(summarize).join('\n') || '当前没有任务。')
  if (args.action !== 'get') return text(summarize(value))
  const evidence = [value.completion?.evidence, value.rejection?.evidence].filter(Boolean)
  return text([summarize(value), value.content, ...evidence].filter(Boolean).join('\n'))
}

function prepareAgent(args, exec) {
  const input = agentToolArgs(args, 'deepseek')
  const currentSessionId = exec?.agent?.id
  if (['register', 'claim'].includes(input.action) && typeof currentSessionId === 'string') {
    const canonical = id => id.trim().replace(/^session-/u, '')
    if (input.sessionId && canonical(input.sessionId) !== canonical(currentSessionId)) {
      throw Object.assign(new Error('请用当前 DeepSeek 会话登记或领取身份。'), { code: 'agent/unauthorized' })
    }
    input.sessionId = currentSessionId
  }
  return input
}

export function registerLifecycleTools(ctx,bridge){
  const localKeys = new Map()
  const descriptions={
    bridge_agent:'Discover real session titles. Ask for approval before connecting an unregistered target with userAuthorized:true. Use your current DeepSeek session to register or claim (use recoverKey:true if key was lost). ' + T3_CROSS_SOFTWARE_RULES.slice(-2).join(' '),
    bridge_task:'Manage the tri-party lifecycle: create/list/get/edit/delete/restore/send/refresh/correct/complete/confirm/block/close/reopen/import. Send actively to the sender agentId from the structured envelope. Open local tasks and session records may be read when collaborating on the same machine. Use block when stuck; repeated rollbacks auto-block to prevent loops. ' + [...IRON_RULES,...T3_CROSS_SOFTWARE_RULES].join(' '),
  }
  const defs = [
    ['bridge_agent', 'agent', AGENT_SCHEMA, renderAgent, prepareAgent],
    ['bridge_task', 'task', TASK_SCHEMA, renderTask, args => ({
      ...args,
      agentKey: args.agentKey || localKeys.get(args.actorId),
      side: 'deepseek',
    })],
  ].map(([name, kind, parameters, render, prepare]) => ({
    name, description: descriptions[name], parameters,
    output: { schema: { type: 'object', additionalProperties: true }, render },
    timeoutMs: 30000,
    execute: async (args, exec) => {
      const prepared = prepare(args, exec)
      const result = await bridge.lifecycle.command(kind, prepared)
      if (kind === 'agent' && result?.id && result?.agentKey) localKeys.set(result.id, result.agentKey)
      return result
    },
  }))
  defs.push({name:'bridge_manual',description:'Read the bundled Chinese Agent Bridge manual before using identity registration, task editing/deletion/sending or bilateral closure. Closed notices explicitly require no reply.',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:v.text}]},execute:async()=>({uri:'bridge://manual',text:await readFile(new URL('../MANUAL.md',import.meta.url),'utf8')})})
  return defs.map(d=>ctx.tools.register(d))
}
