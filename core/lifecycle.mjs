import {hasVerifiedClosure,taskResultView} from './read-policy.mjs';
import {DEFAULT_MAX_QUEUED_PER_TARGET,SIDE_PREFIX,SUPPORTED_SIDES} from './contracts.mjs';
import {DELIVERY_RULES_HINT} from './rules.mjs';
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {dirname,win32} from 'node:path';
import {randomBytes,randomUUID,createHash,timingSafeEqual} from 'node:crypto';

const copy=x=>structuredClone(x), now=()=>new Date().toISOString();
function fail(code,message){throw Object.assign(new Error(message),{code,status:code.includes('not-found')?404:409});}
function text(x,name,optional=false){if(typeof x!=='string'||!x.trim()){if(optional)return '';fail('request/invalid',`${name} 不能为空`);}if(x.length>20000)fail('request/invalid',`${name} 过长`);return x.trim();}
const displayName = agent => agent.sessionTitle || agent.alias || agent.id;
const sideName = { codex: 'Codex', deepseek: 'DeepSeek Harness', antigravity: 'Antigravity' };
const projectNameOf = ({ projectName, cwd } = {}) => projectName || (cwd ? win32.basename(cwd) : undefined);
const senderLabel = sender => {
  const title = line(sender.sessionTitle || (sender.alias !== sender.id && sender.alias) || '未命名会话');
  const project = sender.projectName && line(sender.projectName);
  const alreadyNamed = project && (title === project ||
    [' · ', ' - ', ':', '：'].some(separator => title.startsWith(project + separator)));
  return `${project && !alreadyNamed ? project + ' · ' : ''}${title}（${sideName[sender.side]}）`;
};
const modelView = (declared = {}, observed = {}) => {
  const model = observed.model || declared.model || null;
  const reasoningEffort = observed.reasoningEffort || declared.reasoningEffort || null;
  return { model, reasoningEffort, modelLabel: [model, reasoningEffort].filter(Boolean).join(' · ') || null };
};
function publicAgent(agent) {
  const { keyHash, deliveryEndpoint, ...safe } = agent;
  return copy({ ...safe, claimed: agent.claimed !== false, displayName: displayName(agent) });
}
function sessionKey(side, id) {
  if (side === 'codex') return id.toLowerCase();
  if (side === 'deepseek') return id.replace(/^session-/u, '');
  return id;
}
const line = value => value.replace(/\s+/gu, ' ').trim();
const keyHash=k=>createHash('sha256').update(k).digest('hex');
const fingerprint=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const isDispatch = event => event.type === 'send' || event.type === 'correction';
const DEFAULT_MAX_ROLLBACKS = 3;
export const DEFAULT_BUSY_STALE_MS = 30 * 60 * 1000;
const OPEN_FOR_STOP_NOTICE = new Set(['queued', 'delivered', 'needs_changes']);
const UNCLOSED_STATES = new Set([...OPEN_FOR_STOP_NOTICE, 'awaiting_acceptance', 'blocked', 'imported']);
const unclosedForRecipient = task => !task.deleted && task.replyRequired !== false && UNCLOSED_STATES.has(task.state) &&
  (task.state !== 'imported' || Boolean(task.legacyTaskId));
const canRelease = task => unclosedForRecipient(task) ||
  (!task.deleted && task.replyRequired !== false && task.state === 'draft' &&
    task.events.some(event => isDispatch(event) && event.revision === (task.deliveryRevision ?? task.revision)));

const latestDispatch = task => task.events.findLast(event => isDispatch(event) &&
  event.revision === (task.deliveryRevision ?? task.revision));
const timestamp = value => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : -Infinity;
};

function occupiesRecipient(task, cutoff) {
  if (task.deleted || task.replyRequired === false || !OPEN_FOR_STOP_NOTICE.has(task.state)) return false;
  const dispatch = latestDispatch(task);
  if (!dispatch || !['inflight', 'accepted'].includes(dispatch.phase) || task.rejection ||
      task.completion?.revision === dispatch.revision ||
      dispatch.runtime?.endedAt) return false;
  const receipt = dispatch.receipt?.transportTaskId &&
    task.receipt?.transportTaskId === dispatch.receipt.transportTaskId ? task.receipt : dispatch.receipt;
  if (['done', 'error', 'failed', 'cancelled'].includes(receipt?.state)) return false;
  const sentAt = timestamp(dispatch.at);
  if (task.lastRecipientReplyAt && timestamp(task.lastRecipientReplyAt) >= sentAt) return false;
  const stopped = task.events.slice(task.events.lastIndexOf(dispatch) + 1).some(event => {
    if (event.type !== 'alert' || event.revision < dispatch.revision || timestamp(event.at) < sentAt) return false;
    if (event.errorCode !== 'target/stopped' || event.phase === 'failed') return true;
    return task.stoppedNotices > 0 && timestamp(event.at) >= timestamp(dispatch.runtime?.startedAt);
  });
  if (stopped) return false;
  const progress = Math.max(sentAt, timestamp(dispatch.acceptedAt), timestamp(dispatch.runtime?.startedAt),
    timestamp(dispatch.runtime?.heartbeatAt), timestamp(receipt?.updatedAt));
  return (progress === -Infinity ? timestamp(task.updatedAt) : progress) > cutoff;
}
const newerTask = (latest, task) => !latest || task.updatedAt >= latest.updatedAt ? task : latest;
const replyReference = /\b(AB-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})[\s`(（,，/;；]*(?::r|(?:revision|修订(?:号)?)[\s`:=：]*)\s*(\d+)\b/giu;
const safeErrorCode = (code, fallback = 'transport/error') =>
  typeof code === 'string' && code === code.trim() && /^[A-Za-z0-9._:/-]{1,80}$/.test(code) ? code : fallback;

/** One atomic, serialized command owner. No method edits host conversations. */
export function createLifecycle({file,deliver,lookupLegacy,readReceipt,readQueueState,validateAgent,discoverSessions,
  maxQueuedPerTarget=DEFAULT_MAX_QUEUED_PER_TARGET,stopNoticeGraceMs=10000,busyStaleMs=DEFAULT_BUSY_STALE_MS,onSettled}){
  let data,tail=Promise.resolve(),generation=0;
  const pendingStops = new Map();
  let stopNoticesDisposed = false;
  async function save(){await mkdir(dirname(file),{recursive:true});const tmp=`${file}.${randomUUID()}.tmp`;await writeFile(tmp,JSON.stringify(data,null,2)+'\n','utf8');await rename(tmp,file);generation++;}
  async function init(){try{data=JSON.parse(await readFile(file,'utf8'));if(data.version!==1||!data.agents||!data.tasks||!data.requests)throw Error('Unsupported lifecycle state');}catch(e){if(e.code!=='ENOENT')throw e;data={version:1,agents:{},tasks:{},requests:{}};await save();}}
  function agent(id){const key=text(id,'agentId'),a=Object.hasOwn(data.agents,key)?data.agents[key]:undefined;if(!a)fail('agent/not-found','agentId 未注册；请先register并保存首次返回的agentKey');return a;}
  function authenticate(a,key){if(typeof key!=='string'||typeof a.keyHash!=='string'||!/^[0-9a-f]{64}$/.test(a.keyHash)||!timingSafeEqual(Buffer.from(keyHash(key),'hex'),Buffer.from(a.keyHash,'hex')))fail('agent/unauthorized','缺少或错误agentKey');return a;}

  function recipientOccupancy() {
    const entries = new Map();
    const cutoff = Date.now() - busyStaleMs;
    for (const task of Object.values(data.tasks)) {
      if (!canRelease(task)) continue;
      const entry = entries.get(task.recipientId) ??
        { unclosedCount: 0, awaitingAcceptance: 0, activeTaskCount: 0, releasableTaskCount: 0 };
      entry.unclosedCount++;
      if (task.state === 'awaiting_acceptance') entry.awaitingAcceptance++;
      if (occupiesRecipient(task, cutoff)) {
        entry.activeTaskCount++;
        entry.latest = newerTask(entry.latest, task);
      } else entry.releasableTaskCount++;
      entries.set(task.recipientId, entry);
    }
    return entries;
  }

  function occupancyView({ unclosedCount = 0, awaitingAcceptance = 0, activeTaskCount = 0, latest: task } = {}) {
    const view = { busy: Boolean(task), unclosedCount, awaitingAcceptance, activeTaskCount, activeTask: null };
    if (!task) return view;
    const owner = agent(task.ownerId);
    return {
      ...view,
      activeTask: {
        taskId: task.id, title: task.title, state: task.state, ownerId: owner.id,
        ownerDisplayName: displayName(owner), ownerSide: owner.side, updatedAt: task.updatedAt,
      },
    };
  }

  function assertRecipientAvailable(task, forceBusy) {
    if (forceBusy === true) return;
    const cutoff = Date.now() - busyStaleMs;
    let conflict;
    for (const other of Object.values(data.tasks)) {
      if (other.recipientId === task.recipientId && other.ownerId !== task.ownerId &&
          other.id !== task.id && occupiesRecipient(other, cutoff)) {
        conflict = newerTask(conflict, other);
      }
    }
    if (!conflict) return;
    const target = agent(task.recipientId);
    const owner = agent(conflict.ownerId);
    fail('recipient/busy', `目标【${line(displayName(target))}】忙碌，由【${line(displayName(owner))}】（${owner.side}）占用，任务【${line(conflict.title)}】。`);
  }

  async function assertQueueCapacity(recipientId, deliveryMode) {
    if (deliveryMode === 'steer') return;
    const limit = typeof maxQueuedPerTarget === 'function' ? maxQueuedPerTarget() : maxQueuedPerTarget;
    const candidates = Object.values(data.tasks).filter(task => task.recipientId === recipientId)
      .flatMap(task => task.events.filter(event => isDispatch(event) && (event.deliveryMode ?? 'queue') === 'queue' &&
        !event.queueReleased && !event.runtime?.startedAt &&
        (event.receipt?.state === 'queued' || ['inflight', 'uncertain'].includes(event.phase))));
    if (candidates.length < limit) return;
    const target = publicAgent(agent(recipientId));
    const releases = await Promise.all(candidates.map(async event => {
      if (!event.receipt || !readQueueState) return false;
      try {
        const state = await readQueueState({ target, event });
        if (!['running', 'delivered', 'done', 'error', 'cancelled'].includes(state)) return false;
        event.queueReleased = true;
        return true;
      } catch { return false; }
    }));
    const queued = candidates.length - releases.filter(Boolean).length;
    if (queued >= limit) fail('recipient/queue-full', `目标已有 ${queued} 条普通消息尚待消费（上限 ${limit}）。请等对方消化、对关键补充使用 steer，或换空闲会话。`);
  }

  async function discover({ scanAntigravity, includeCwd } = {}) {
    const available = await discoverSessions?.({ antigravityIds: registeredAntigravity(), scanAntigravity }) ?? [];
    const sessions = new Map();
    const occupancy = recipientOccupancy();
    const agents = new Map(Object.values(data.agents).map(agent => [
      agent.side + ':' + sessionKey(agent.side, agent.sessionId), agent,
    ]));
    function add({ side, sessionId, title, model, reasoningEffort, projectName, cwd }, discovered) {
      if (!SUPPORTED_SIDES.includes(side) || typeof sessionId !== 'string' || !sessionId.trim()) return;
      const key = side + ':' + sessionKey(side, sessionId);
      const registered = agents.get(key);
      title = text(title, 'sessionTitle', true) || registered?.sessionTitle || null;
      sessions.set(key, {
        side, sessionId, title, registered: Boolean(registered), agentId: registered?.id ?? null, discovered,
        displayName: registered?.sessionTitle || title || registered?.alias || sessionId,
        projectName: projectNameOf({ projectName, cwd }) || registered?.projectName,
        ...(includeCwd && cwd && { cwd }),
        ...modelView(registered, { model, reasoningEffort }),
        ...occupancyView(occupancy.get(registered?.id)),
      });
    }
    for (const session of available) add(session, true);
    for (const [key, agent] of agents) {
      if (agent.side === 'antigravity' && !sessions.has(key)) add(agent, false);
    }
    return { sessions: [...sessions.values()] };
  }

  async function agentCommand(action, args) {
    if (action === 'list' || action === 'get') {
      const occupancy = recipientOccupancy();
      const one = action === 'get' ? agent(args.agentId) : undefined;
      const observations = await discoverSessions?.(one ? { side: one.side, sessionId: one.sessionId } : { antigravityIds: registeredAntigravity() }) ?? [];
      const sessions = new Map(observations.map(item => [item.side + ':' + sessionKey(item.side, item.sessionId), item]));
      const view = record => ({
        ...publicAgent(record), ...occupancyView(occupancy.get(record.id)),
        ...modelView(record, sessions.get(record.side + ':' + sessionKey(record.side, record.sessionId))),
      });
      return one ? view(one) : { agents: Object.values(data.agents).map(view) };
    }
    if (action === 'discover') return discover();
    if (!['register', 'connect', 'claim'].includes(action)) fail('request/invalid', '未知 agent action');
    const { side } = args;
    if (!SUPPORTED_SIDES.includes(side)) fail('request/invalid', 'side 必须为 codex、deepseek 或 antigravity');
    const sid = text(args.sessionId, 'sessionId');
    const found = Object.values(data.agents).find(a =>
      a.side === side && sessionKey(side, a.sessionId) === sessionKey(side, sid));
    if (args.agentId && found && args.agentId !== found.id) fail('agent/conflict', '真实会话已绑定编号');

    if (action === 'connect') {
      if (args.userAuthorized !== true) fail('agent/authorization-required', '连接目标会话前需要用户明确授权');
      if (found?.side === 'antigravity') return publicAgent(found);
      if (!validateAgent) fail('agent/session-not-found', '无法向宿主核实目标会话');
      const session = await validateAgent({ action, side, sessionId: sid });
      if (found) return publicAgent(found);
      const pending = newAgent(side, session?.sessionId ?? sid);
      updateAgent(pending, { sessionTitle: session?.title, projectName: projectNameOf(session), ...modelView({}, session) });
      data.agents[pending.id] = pending;
      await save();
      return publicAgent(pending);
    }

    if (!found && action === 'claim') fail('agent/not-found', '当前端没有可领取的会话路由');
    if (found && found.claimed !== false) {
      if (args.recoverKey === true) {
        const agentKey = randomBytes(32).toString('hex');
        found.keyHash = keyHash(agentKey);
        updateAgent(found, { sessionTitle: args.sessionTitle, projectName: args.projectName, model: args.model, reasoningEffort: args.reasoningEffort });
        await save();
        return { ...publicAgent(found), agentKey };
      }
      if ((action === 'register' && (args.alias || args.deliveryEndpoint !== undefined)) ||
          ((args.sessionTitle || args.projectName) && args.agentKey) ||
          args.model !== undefined || args.reasoningEffort !== undefined) {
        authenticate(found, args.agentKey);
        updateAgent(found, args);
        await save();
      }
      return publicAgent(found);
    }

    const lookup = () => validateAgent?.({ ...args, sessionId: sid });
    const session = found ? await Promise.resolve().then(lookup).catch(() => undefined) : await lookup();
    const record = found ?? newAgent(side, session?.sessionId ?? sid, args.agentId);
    updateAgent(record, { ...args, ...modelView(session, args), sessionTitle: args.sessionTitle || session?.title,
      projectName: projectNameOf(session) || args.projectName });
    const agentKey = randomBytes(32).toString('hex');
    record.keyHash = keyHash(agentKey);
    record.claimed = true;
    data.agents[record.id] = record;
    await save();
    return { ...publicAgent(record), agentKey };
  }

  function registeredAntigravity() {
    return Object.values(data.agents).filter(agent => agent.side === 'antigravity').map(agent => agent.sessionId);
  }

  function newAgent(side, sessionId, requestedId) {
    const prefix = SIDE_PREFIX[side];
    const id = requestedId ? text(requestedId, 'agentId') : prefix + randomBytes(5).toString('hex').toUpperCase();
    if (!id.startsWith(prefix) || !/^[A-Z]{2}-[A-Za-z0-9_-]{3,40}$/u.test(id)) fail('agent/conflict', '编号前缀或格式无效');
    if (Object.hasOwn(data.agents, id)) fail('agent/conflict', '编号已占用');
    return { id, side, sessionId, alias: id, displayName: id, keyHash: null, claimed: false, createdAt: now() };
  }

  function updateAgent(agent, { alias, sessionTitle, projectName, deliveryEndpoint, model, reasoningEffort }) {
    if (alias) agent.alias = text(alias, 'alias');
    if (sessionTitle) agent.sessionTitle = text(sessionTitle, 'sessionTitle');
    if (projectName) agent.projectName = text(projectName, 'projectName');
    if (model) agent.model = text(model, 'model');
    if (reasoningEffort) agent.reasoningEffort = text(reasoningEffort, 'reasoningEffort');
    if (deliveryEndpoint !== undefined) {
      if (agent.side !== 'antigravity') fail('request/invalid', 'deliveryEndpoint 仅适用于 Antigravity');
      agent.deliveryEndpoint = text(deliveryEndpoint, 'deliveryEndpoint');
    }
    agent.displayName = displayName(agent);
  }
  function task(args,ownerOnly=false,allowDeleted=false){const a=agent(args.actorId),t=data.tasks[text(args.taskId,'taskId')];if(!t)fail('task/not-found','任务不存在');if(ownerOnly?t.ownerId!==a.id:![t.ownerId,t.recipientId].includes(a.id))fail('task/owner','任务归属不匹配');if(t.deleted&&!allowDeleted)fail('task/deleted','条目已删除，请先restore');return t;}
  function revision(t,args){if(!Number.isInteger(args.expectedRevision)||args.expectedRevision!==t.revision)fail('task/revision-conflict','expectedRevision 与当前修订不一致');}
  function touch(t){t.updatedAt=now();}
  function involvesAntigravity(t){return [t.ownerId,t.recipientId].some(id=>data.agents[id]?.side==='antigravity');}
  function matchesTransport(t,id){return t.legacyTaskId===id||t.events?.some(e=>e.receipt?.transportTaskId===id);}
  function isAntigravityTransport(id){return !!data&&Object.values(data.tasks).some(t=>involvesAntigravity(t)&&matchesTransport(t,id));}
  function create(args){const a=agent(args.actorId),b=agent(text(args.recipientId,'recipientId'));if(a.side===b.side)fail('task/recipient','recipient必须属于另一端');const content=text(args.content,'content');const maxRollbacks=Number.isInteger(args.maxRollbacks)?args.maxRollbacks:DEFAULT_MAX_ROLLBACKS;const t={id:'AB-'+randomUUID(),ownerId:a.id,recipientId:b.id,title:text(args.title,'title',true)||'桥接任务',content,replyRequired:args.replyRequired!==false,revision:1,deliveryRevision:1,state:'draft',deleted:false,rollbackCount:0,maxRollbacks,blocked:null,stoppedNotices:0,createdAt:now(),updatedAt:now(),history:[],events:[],confirmations:{},completion:null,receipt:null};data.tasks[t.id]=t;return t;}

  function replyTarget(t, taskId, revision) {
    const original = Object.hasOwn(data.tasks, taskId) ? data.tasks[taskId] : undefined;
    if (original && !original.deleted && original.ownerId === t.recipientId &&
        original.recipientId === t.ownerId && original.revision === revision) return original;
    return undefined;
  }

  function linkReply(t, args) {
    if (args.replyToTaskId !== undefined || args.replyToRevision !== undefined) {
      if (!replyTarget(t, args.replyToTaskId, args.replyToRevision)) {
        fail('reply/invalid-reference', '回报必须引用反向参与者的当前 taskId 和 revision');
      }
      t.replyToTaskId = args.replyToTaskId;
      t.replyToRevision = args.replyToRevision;
      return;
    }
    const matching = new Set();
    for (const [, taskId, revision] of t.content.matchAll(replyReference)) {
      const original = replyTarget(t, taskId, Number(revision));
      if (original) matching.add(original);
    }
    if (matching.size !== 1) return;
    const [original] = matching;
    t.replyToTaskId = original.id;
    t.replyToRevision = original.revision;
  }

  function markRecipientReply(t) {
    if (!t.replyToTaskId) return;
    const original = replyTarget(t, t.replyToTaskId, t.replyToRevision);
    if (!original) return;
    original.lastRecipientReplyAt = now();
    original.lastRecipientReplyRevision = original.revision;
    touch(original);
  }

  function resetStopTracking(t) {
    t.stoppedNotices = 0;
    delete t.stoppedTurnIds;
    delete t.lastRecipientReplyAt;
    delete t.lastRecipientReplyRevision;
  }

  function countRollback(t) {
    t.totalRollbacks = (t.totalRollbacks ?? t.rollbackCount ?? 0) + 1;
    t.rollbackCount = (t.rollbackCount ?? 0) + 1;
  }

  function revisionSnapshot(t, kind, reason) {
    return {
      revision: t.revision, title: t.title, content: t.content, replyRequired: t.replyRequired !== false,
      kind, reason, at: now(), completion: t.completion,
      confirmations: t.confirmations, rejection: t.rejection,
    };
  }

  async function event(t,{type='send',deliveryMode='queue',targetId=t.recipientId,senderId=t.ownerId,replyRequired=t.replyRequired!==false}={}){
    const deliveryRevision=type==='closed'?t.revision:t.deliveryRevision??t.revision;
    const id=`${t.id}:r${deliveryRevision}:${type}`;
    const existing=t.events.find(e=>e.id===id);
    if(existing&&existing.phase!=='failed'){if(existing.phase==='accepted')return existing.receipt;fail('delivery/uncertain','该投递结果不确定，拒绝自动重发；请核对对方记录');}
    const attempts=existing?[...(existing.attempts??[]),{phase:existing.phase,error:existing.error,at:existing.at}]:[];
    if(existing)t.events.splice(t.events.indexOf(existing),1);
    const identity = agent(senderId);
    if (type !== 'closed' && (!identity.sessionTitle || !identity.projectName)) {
      const session = await Promise.resolve().then(() => validateAgent?.({ action: 'register', side: identity.side, sessionId: identity.sessionId })).catch(() => undefined);
      updateAgent(identity, { sessionTitle: identity.sessionTitle || session?.title, projectName: projectNameOf(session) });
    }
    const e={id,type,attempts,revision:deliveryRevision,replyRequired,deliveryMode,phase:'inflight',at:now()};t.events.push(e);touch(t);await save();
    const sender=publicAgent(identity);
    const target=agent(targetId);
    const deliveryTarget=publicAgent(target);
    if(target.deliveryEndpoint)deliveryTarget.deliveryEndpoint=target.deliveryEndpoint;
    const rulesHint = replyRequired ? DELIVERY_RULES_HINT : '【无需回复】此消息无需回信、确认或回执。';
    const header={side:sender.side,agentId:sender.id,taskId:t.id,revision:deliveryRevision,event:id,replyRequired};
    const heading=`[Agent Bridge ${header.taskId} revision=${header.revision} event=${header.event} replyRequired=${header.replyRequired} side=${header.side} agentId=${header.agentId}]`;
    const claimHint = replyRequired && !deliveryTarget.claimed ? '\n（首次接入：请用本会话调用 bridge_agent(action="claim") 领取密钥后回复）' : '';
    const body = type === 'closed'
      ? `${heading}\n${rulesHint}\n【${line(t.title)}】已验收并完成双方确认，后续无需回复。`
      : `${heading}\n${rulesHint}\n来自【${senderLabel(sender)}】的任务：${type === 'correction' ? '更正 · ' : ''}${line(t.title)}\n${t.content}${claimHint}`;
    try{const receipt=await deliver({target:deliveryTarget,owner:publicAgent(agent(t.ownerId)),sender,task:copy(t),eventId:id,header,rulesHint,content:body,replyRequired,deliveryMode});e.phase='accepted';e.acceptedAt=now();e.receipt=copy(receipt);if(type==='send')markRecipientReply(t);await save();return receipt;}
    catch(error){e.phase=error.definitive===true?'failed':'uncertain';e.error={code:error.code??'delivery/error',message:error.message};if(error.transportTaskId)e.receipt={state:'error',transportTaskId:error.transportTaskId,side:target.side,replyRequired};touch(t);await save();throw error;}
  }
  async function alert(t, errorCode, at, options = {}) {
    const eventId = `${t.id}:r${t.revision}:alert:${errorCode}`;
    const result = { notified: false, taskId: t.id, eventId, errorCode };
    const existing = t.events.find(event => event.id === eventId);
    if (existing && existing.phase !== 'failed') return result;

    const targetId = options.targetId ?? t.ownerId;
    const original = agent(targetId);
    const target = { ...publicAgent(original), deliveryEndpoint: original.deliveryEndpoint };
    const event = { id: eventId, type: 'alert', revision: t.revision, replyRequired: false, errorCode, phase: 'inflight', at,
      ...(options.actorId && { actorId: options.actorId }) };
    if (existing) t.events.splice(t.events.indexOf(existing), 1, event);
    else t.events.push(event);
    touch(t);
    await save();

    const header = { side: 'hub', taskId: t.id, revision: t.revision, event: eventId, replyRequired: false };
    const rulesHint = '【无需回复】本提示无需回复。';
    const recipient = publicAgent(agent(t.recipientId));
    const actorName = options.actorId && Object.hasOwn(data.agents, options.actorId)
      ? line(publicAgent(agent(options.actorId)).displayName)
      : line(recipient.displayName);
    let summary;
    let alertTitle = '异常中断告警';
    if (errorCode === 'target/stopped') {
      alertTitle = '目标已停下提示';
      summary = `停下提示：【${line(recipient.displayName)}】已停止处理，但任务【${line(t.title)}】尚未回报或闭环，请核对并自查是否受阻（时间=${at}）。本提示无需回复。`;
    } else if (errorCode === 'task/rollback-limit') {
      alertTitle = '受阻熔断提示';
      summary = `受阻熔断提示：任务【${line(t.title)}】连续退回/更正已达 ${t.rollbackCount ?? 0} 次（上限 ${t.maxRollbacks ?? DEFAULT_MAX_ROLLBACKS}），核心已自动熔断防止无限回滚，请双方自查是否受阻；人工确认后由发起方 reopen 恢复。本提示无需回复。`;
    } else if (errorCode === 'task/stalled') {
      alertTitle = '受阻熔断提示';
      summary = `受阻熔断提示：【${line(recipient.displayName)}】多次停下且任务【${line(t.title)}】无进展，核心已自动标记受阻，请双方自查是否受阻；人工确认后由发起方 reopen 恢复。本提示无需回复。`;
    } else if (errorCode === 'task/blocked') {
      alertTitle = '任务受阻提示';
      summary = `任务受阻提示：【${actorName}】已将任务【${line(t.title)}】标记为受阻（原因：${line(t.blocked?.reason || '未说明')}），请自查并决定后续处理或由发起方 reopen 恢复。本提示无需回复。`;
    } else {
      summary = `异常中断告警：【${line(recipient.displayName)}】处理任务时停止，错误码=${errorCode}，时间=${at}。请核对并自查是否受阻。告警无需回复。`;
    }
    const content = `[Agent Bridge ${t.id} revision=${t.revision} event=${eventId} replyRequired=false]\n${rulesHint}\n${summary}`;
    try {
      event.receipt = copy(await deliver({
        target, owner: publicAgent(agent(t.ownerId)), task: { id: t.id, revision: t.revision, title: alertTitle },
        eventId, header, rulesHint, content, replyRequired: false,
      }));
      event.phase = 'accepted';
      result.notified = true;
    } catch (error) {
      event.phase = error.definitive === true ? 'failed' : 'uncertain';
      event.error = { code: safeErrorCode(error.code, 'delivery/error') };
    }
    await save();
    return result;
  }

  function stopPending(t) {
    return !stopNoticesDisposed && t && !t.deleted && t.replyRequired !== false &&
      OPEN_FOR_STOP_NOTICE.has(t.state) && t.lastRecipientReplyRevision !== t.revision &&
      t.events.some(event => isDispatch(event) && event.revision === t.revision && event.phase === 'accepted');
  }

  function isStopWatchActive(taskId, eventId) {
    const t = data?.tasks[taskId];
    return Boolean(stopPending(t) && t.events.some(event =>
      event.id === eventId && event.revision === t.revision && isDispatch(event) && event.phase === 'accepted'));
  }

  function cancelStopTimers() {
    for (const [key, pending] of pendingStops) {
      const t = data.tasks[pending.taskId];
      if (t?.revision === pending.revision && stopPending(t)) continue;
      clearTimeout(pending.timer);
      pendingStops.delete(key);
      pending.resolve(pending.skipped);
    }
  }

  async function sendStopNotice(t, timestamp, signalId) {
    t.stoppedNotices = (t.stoppedNotices ?? 0) + 1;
    (t.stoppedTurnIds ??= []).push(signalId);
    let code = 'target/stopped';
    if (t.stoppedNotices >= 2) {
      t.state = 'blocked';
      t.blocked = { reason: 'stalled', actorId: 'hub', at: timestamp, rollbackCount: t.rollbackCount ?? 0 };
      code = 'task/stalled';
    }
    return alert(t, code, timestamp);
  }

  function scheduleTargetStopped({ taskId, transportTaskId, eventId, signalId = randomUUID(), at, actorId, agentKey }) {
    if (!data) fail('state/uninitialized', '请先初始化');
    const actor = actorId === undefined ? undefined : authenticate(agent(actorId), agentKey);
    const date = typeof at === 'string' || typeof at === 'number' ? new Date(at) : new Date();
    const observedAt = Number.isNaN(date.getTime()) ? Date.now() : Math.min(Date.now(), date.getTime());
    const candidates = taskId ? [data.tasks[taskId]] : Object.values(data.tasks);
    const notices = [];
    for (const t of candidates) {
      if (!stopPending(t) || (actor && t.recipientId !== actor.id)) continue;
      const dispatch = t.events.find(event => isDispatch(event) && event.revision === t.revision && event.phase === 'accepted');
      if ((eventId && dispatch.id !== eventId) ||
          (transportTaskId && dispatch.receipt?.transportTaskId !== transportTaskId) ||
          (!taskId && !transportTaskId) || t.stoppedTurnIds?.includes(signalId)) continue;
      const { id, revision } = t;
      const key = JSON.stringify([id, revision, signalId]);
      const existing = pendingStops.get(key);
      if (existing) {
        notices.push(existing.promise);
        continue;
      }
      const skipped = { notified: false, taskId: id, errorCode: 'target/stopped' };
      const { promise, resolve, reject } = Promise.withResolvers();
      const timer = setTimeout(() => {
        void serialize(() => {
          // A command ahead of the timer can already have cancelled this observation.
          if (!pendingStops.delete(key)) return skipped;
          const current = data.tasks[id];
          if (current?.revision !== revision || !stopPending(current)) return skipped;
          return sendStopNotice(current, new Date(observedAt).toISOString(), signalId);
        }).then(resolve, reject);
      }, Math.max(0, stopNoticeGraceMs - (Date.now() - observedAt)));
      timer.unref?.();
      pendingStops.set(key, { taskId: id, revision, timer, promise, resolve, skipped });
      notices.push(promise);
    }
    return notices;
  }

  async function reportTargetStopped(args, { wait = true } = {}) {
    const notices = await serialize(() => scheduleTargetStopped(args));
    if (!wait) {
      const completion = Promise.all(notices);
      return { scheduled: notices.length > 0, completion };
    }
    const results = await Promise.all(notices);
    return results.find(result => result.notified) ?? results[0] ??
      { notified: false, taskId: args.taskId, errorCode: 'target/stopped' };
  }

  async function reportFailure({ taskId, transportTaskId, errorCode, at, actorId, agentKey }) {
    if (!data) fail('state/uninitialized', '请先初始化');
    const actor = actorId === undefined ? undefined : authenticate(agent(actorId), agentKey);
    const code = safeErrorCode(errorCode);
    const date = typeof at === 'string' || typeof at === 'number' ? new Date(at) : new Date();
    const timestamp = Number.isNaN(date.getTime()) ? now() : date.toISOString();
    const candidates = Object.values(data.tasks).filter(t => {
      if (t.deleted || t.replyRequired === false || ['closed', 'released', 'deleted'].includes(t.state)) return false;
      if (actor && t.recipientId !== actor.id) return false;
      if (taskId && t.id !== taskId) return false;
      if (transportTaskId) return latestDispatch(t)?.receipt?.transportTaskId === transportTaskId;
      if (taskId) return true;
      return false;
    });
    let result;
    for (const t of candidates) {
      const current = await alert(t, code, timestamp, { actorId: actor?.id });
      if (!result || (!result.notified && current.notified)) result = current;
    }
    return result ?? { notified: false, taskId, eventId: undefined, errorCode: code };
  }
  async function admitDispatch(t, forceBusy, mode) {
    assertRecipientAvailable(t, forceBusy);
    await assertQueueCapacity(t.recipientId, mode);
  }

  async function send(t, { type = 'send', forceBusy, deliveryMode, admitted = false } = {}) {
    if (t.state === 'released') fail('task/released', '本机操作员已结束任务，请先 reopen');
    if (t.state === 'closed') fail('task/closed', '闭环任务需先reopen');
    if (t.state === 'blocked') fail('task/blocked', '任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');
    const revision = t.deliveryRevision ?? t.revision;
    const events = t.events.filter(e => e.revision === revision && isDispatch(e));
    if (events.some(e => ['uncertain', 'inflight'].includes(e.phase))) fail('delivery/uncertain', '投递结果不确定，不能自动重发');
    const previous = events.find(e => e.phase === 'accepted' || e.phase === 'failed');
    if (previous && deliveryMode !== undefined && deliveryMode !== (previous.deliveryMode ?? 'queue')) {
      fail('request/conflict', '已登记投递的 deliveryMode 不能在重试时更改');
    }
    if (previous?.phase === 'accepted') return t;
    if (!events.length && t.state !== 'draft' && type !== 'correction') {
      fail('task/use-correct', '已有投递记录或导入任务需用correct或reopen，不能重新send');
    }
    const mode = previous ? previous.deliveryMode ?? 'queue' : deliveryMode ?? 'steer';
    if (!admitted) await admitDispatch(t, forceBusy, mode);
    // The inflight event and any new request entry are persisted together before transport.
    t.deliveryMode = mode;
    const receipt = await event(t, { type: previous?.type ?? type, deliveryMode: mode });
    t.receipt = copy(receipt);
    t.state = ['done', 'delivered'].includes(receipt.state) ? 'delivered' : 'queued';
    touch(t);
    await save();
    return t;
  }
  async function close(t,actorId){if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');if(t.state==='closed'){if(!hasVerifiedClosure(t))fail('task/acceptance','closed状态缺少完整闭环证明');return t;}if(t.completion?.revision!==t.revision||t.confirmations[t.ownerId]?.revision!==t.revision||t.confirmations[t.recipientId]?.revision!==t.revision)fail('task/acceptance','验收证据和双方confirmation尚未完成');await event(t,{type:'closed',targetId:actorId===t.ownerId?t.recipientId:t.ownerId,senderId:actorId,replyRequired:false});t.state='closed';t.closedAt=now();t.rollbackCount=0;t.blocked=null;t.stoppedNotices=0;touch(t);await save();return t;}
  async function run(kind,args){if(!data)fail('state/uninitialized','请先初始化');const action=text(args.action,'action');
    if(kind==='agent')return agentCommand(action,args);
    if(kind!=='task')fail('request/invalid','未知command');const actor=authenticate(agent(args.actorId),args.agentKey);if(args.side&&args.side!==actor.side)fail('task/owner','当前端与agent编号归属不匹配');
    if(args.replyRequired!==undefined&&typeof args.replyRequired!=='boolean')fail('request/invalid','replyRequired 必须为 boolean');
    if(args.forceBusy!==undefined&&typeof args.forceBusy!=='boolean')fail('request/invalid','forceBusy 必须为 boolean');
    if (args.deliveryMode !== undefined && !['queue', 'steer'].includes(args.deliveryMode)) fail('request/invalid', 'deliveryMode 必须是 queue 或 steer');
    if(args.maxRollbacks!==undefined&&(!Number.isInteger(args.maxRollbacks)||args.maxRollbacks<1||args.maxRollbacks>20)){
      fail('request/invalid','maxRollbacks 必须为 1 到 20 之间的整数');
    }
    if((args.replyToTaskId!==undefined||args.replyToRevision!==undefined) &&
        (action!=='send'||typeof args.replyToTaskId!=='string'||!Number.isInteger(args.replyToRevision)||args.replyToRevision<1)){
      fail('reply/invalid-reference','回报 send 需要同时提供 replyToTaskId 和 replyToRevision');
    }
    if(action==='list')return {tasks:Object.values(data.tasks).filter(t=>[t.ownerId,t.recipientId].includes(actor.id)&&(args.includeDeleted===true||!t.deleted)).map(copy)};
    if(action==='create'){const t=create(args);await save();return copy(t);}
    if(action==='send'&&!args.taskId){
      text(args.recipientId,'recipientId 接收方');
      const key=actor.id+':'+text(args.requestId,'requestId');
      const mode=args.deliveryMode??'steer';
      const request={
        recipientId:args.recipientId,title:args.title??'',content:args.content,
        replyRequired:args.replyRequired===false?false:undefined,replyToTaskId:args.replyToTaskId,replyToRevision:args.replyToRevision,
      };
      const hash=fingerprint({...request,deliveryMode:mode});
      const old=data.requests[key];
      if(old){
        const t=data.tasks[old.taskId],dispatches=t.events.filter(isDispatch);
        const priorMode = dispatches[0]?.deliveryMode ?? 'queue';
        // Omitted mode on a retry keeps the original intent, including records from the queue-default release.
        const retryMode = args.deliveryMode ?? priorMode;
        const matching = retryMode === priorMode &&
          (old.hash === fingerprint({...request, deliveryMode:retryMode}) ||
            (retryMode === 'queue' && old.hash === fingerprint(request)));
        if(!matching)fail('request/conflict','幂等requestId对应不同请求');
        if(dispatches.some(e=>e.phase==='accepted'))return copy(t);
        if(dispatches.length&&dispatches.every(e=>e.phase==='failed'))return copy(await send(t,{forceBusy:args.forceBusy}));
        fail('delivery/uncertain','此前请求已登记，结果不确定，请查询taskId');
      }
      const t=create(args);
      try {
        linkReply(t,args);
        await admitDispatch(t,args.forceBusy,mode);
      } catch (error) {
        delete data.tasks[t.id];
        throw error;
      }
      data.requests[key]={hash,taskId:t.id};
      return copy(await send(t,{deliveryMode:mode,admitted:true}));
    }
    if(action==='import'){
      if(!lookupLegacy)fail('legacy/unsupported','没有可用旧记录来源');
      const legacyId=text(args.legacyTaskId,'legacyTaskId'),dir=text(args.legacyDirection,'legacyDirection');
      if(!['codex-to-deepseek','deepseek-to-codex'].includes(dir))fail('legacy/invalid','legacyDirection无效');
      const [source,,destination]=dir.split('-');
      if(actor.side!==source)fail('legacy/owner','方向与当前agent不匹配');
      const tasks=Object.values(data.tasks);
      const existing=tasks.find(t=>t.legacyTaskId===legacyId&&t.legacyDirection===dir);
      if(existing){if(existing.ownerId!==actor.id)fail('task/owner','旧记录已由其他agent登记');return copy(existing);}
      if(agent(args.recipientId).side!==destination)fail('legacy/owner','方向与接收方不匹配');
      if(isAntigravityTransport(legacyId))fail('legacy/not-found','找不到该旧任务');
      const legacy=await lookupLegacy({legacyTaskId:legacyId,legacyDirection:dir});
      if(!legacy)fail('legacy/not-found','找不到该旧任务');
      const t=create({...args,title:'旧桥接任务引用',content:`旧任务 ${legacyId}（仅迁移引用；正文通过主动消息或闭环归档核验）`});
      t.state='imported';t.legacyTaskId=legacyId;t.legacyDirection=dir;t.receipt={state:legacy.state??legacy.receipt?.state??'unknown'};
      await save();return copy(t);
    }
    const readOnly=['get','refresh'].includes(action),ownerOnly=['edit','delete','restore','send','correct','complete','reopen'].includes(action);const t=task(args,ownerOnly,['get','restore'].includes(action));
    if(action==='get')return copy(t);
    if(action==='refresh'){if(readReceipt&&t.receipt){const fresh=await readReceipt({task:copy(t),receipt:copy(t.receipt)});if(fresh)t.receipt=copy(fresh);touch(t);await save();}return copy(t);}
    if(t.state==='released'&&!['reopen','delete','restore'].includes(action)){
      fail('task/released','本机操作员已结束任务，请先 reopen');
    }
    let correctionRequest;
    if(action==='correct'){
      const key=actor.id+':correct:'+t.id+':'+text(args.requestId,'requestId');
      const hash=fingerprint({taskId:t.id,content:args.content,title:args.title??'',reason:args.reason,replyRequired:args.replyRequired,
        deliveryMode:args.deliveryMode==='queue'?'queue':undefined});
      const old=data.requests[key];
      if(old){
        const prior=t.events.find(e=>e.type==='correction'&&e.revision===old.revision);
        const retryMode=args.deliveryMode??prior?.deliveryMode??'steer';
        const retryHash=fingerprint({taskId:t.id,content:args.content,title:args.title??'',reason:args.reason,replyRequired:args.replyRequired,
          deliveryMode:retryMode==='queue'?'queue':undefined});
        if(old.hash!==retryHash)fail('request/conflict','更正requestId对应不同请求');
        if(prior?.phase==='accepted')return copy(t);
        if(prior?.phase==='failed'&&(t.deliveryRevision??t.revision)===old.revision)return copy(await send(t,{type:'correction',forceBusy:args.forceBusy}));
        fail('delivery/uncertain','此前更正已登记，结果不确定，请核对任务事件，不能盲重发');
      }
      correctionRequest={key,hash};
    }
    if(!readOnly)revision(t,args);
    if (action === 'edit') {
      if (t.state === 'closed') fail('task/closed', '请先reopen');
      if (t.state === 'blocked') fail('task/blocked', '任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');
      if (t.state !== 'draft' && (args.content !== undefined || args.replyRequired !== undefined)) {
        fail('task/use-correct', '已发送内容和回复要求请用correct更正');
      }
      if (args.content !== undefined) t.content = text(args.content, 'content');
      if (args.title !== undefined) t.title = text(args.title, 'title');
      if (args.replyRequired !== undefined) t.replyRequired = args.replyRequired;
      t.history.push({ revision: t.revision, kind: 'edit', at: now() });
      t.revision++;
      if (t.state === 'draft') {
        resetStopTracking(t);
        t.deliveryRevision = t.revision;
      }
      t.confirmations = {};
      t.completion = null;
    }
    else if(action==='delete'){t.deleted=true;t.revision++;t.deletedAt=now();}
    else if(action==='restore'){t.deleted=false;t.revision++;delete t.deletedAt;}
    else if(action==='send'){
      if(t.state==='draft'&&!t.events.some(event=>isDispatch(event)&&event.revision===t.revision)){
        if(args.replyRequired!==undefined)t.replyRequired=args.replyRequired;
        linkReply(t,args);
      }else if((args.replyRequired!==undefined&&args.replyRequired!==(t.replyRequired!==false))||
          (args.replyToTaskId!==undefined&&(args.replyToTaskId!==t.replyToTaskId||args.replyToRevision!==t.replyToRevision))){
        fail('task/use-correct','已登记投递的回复选项不能在重试时更改');
      }
      return copy(await send(t,{forceBusy:args.forceBusy,deliveryMode:args.deliveryMode}));
    }
    else if (action === 'correct') {
      if (t.state === 'draft') fail('task/invalid', '草稿请直接edit');
      if (t.state === 'closed') fail('task/closed', '请先reopen');
      if (t.state === 'blocked') fail('task/blocked', '任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');
      const reason = text(args.reason, 'reason');
      const content = text(args.content, 'content');
      const maxRollbacks = t.maxRollbacks ?? DEFAULT_MAX_ROLLBACKS;
      if ((t.rollbackCount ?? 0) + 1 < maxRollbacks) await admitDispatch(t,args.forceBusy,args.deliveryMode??'steer');
      countRollback(t);
      if (t.rollbackCount >= maxRollbacks) {
        const snapshot = revisionSnapshot(t, 'blocked', 'rollback-limit: ' + reason);
        t.history.push(snapshot);
        t.revision++;
        t.state = 'blocked';
        t.confirmations = {};
        t.completion = null;
        t.blocked = { reason: 'rollback-limit', detail: reason, actorId: actor.id, at: snapshot.at, rollbackCount: t.rollbackCount, maxRollbacks };
        touch(t);
        await save();
        await alert(t, 'task/rollback-limit', snapshot.at);
        return copy(t);
      }
      t.history.push(revisionSnapshot(t, 'correction', reason));
      t.content = content;
      if (args.title) t.title = text(args.title, 'title');
      if (args.replyRequired !== undefined) t.replyRequired = args.replyRequired;
      t.revision++;
      t.deliveryRevision = t.revision;
      resetStopTracking(t);
      t.confirmations = {};
      t.completion = null;
      delete t.rejection;
      data.requests[correctionRequest.key] = { hash: correctionRequest.hash, taskId: t.id, revision: t.revision };
      return copy(await send(t, { type: 'correction', deliveryMode: args.deliveryMode, admitted: true }));
    }
    else if(action==='block'){if(t.state==='closed')fail('task/closed','闭环任务不能标记受阻');const reason=text(args.reason,'reason');const at=now();t.history.push({revision:t.revision,kind:'blocked',reason,actorId:actor.id,at});t.revision++;t.state='blocked';t.blocked={reason,actorId:actor.id,at,rollbackCount:t.rollbackCount??0};touch(t);await save();await alert(t,'task/blocked',at,{targetId:actor.id===t.ownerId?t.recipientId:t.ownerId,actorId:actor.id});return copy(t);}
    else if(action==='complete'){if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');if(!['queued','delivered','imported','needs_changes','awaiting_acceptance'].includes(t.state))fail('task/invalid','尚未投递或当前状态不可提交验收');t.completion={revision:t.revision,evidence:text(args.evidence,'evidence 证据'),actorId:actor.id,at:now()};t.confirmations={};t.state='awaiting_acceptance';}
    else if(action==='confirm'){if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');if(t.state==='closed')return copy(await close(t,actor.id));if(t.state!=='awaiting_acceptance'||!t.completion)fail('task/acceptance','需先提交验收证据');if(!['accepted','rejected'].includes(args.verdict))fail('task/invalid','verdict无效');const evidence=text(args.evidence,'evidence 证据');if(args.verdict==='rejected'){countRollback(t);const maxRollbacks=t.maxRollbacks??DEFAULT_MAX_ROLLBACKS;t.confirmations={};t.rejection={actorId:actor.id,evidence,at:now()};if(t.rollbackCount>=maxRollbacks){const at=now();t.state='blocked';t.blocked={reason:'rollback-limit',detail:evidence,actorId:actor.id,at,rollbackCount:t.rollbackCount,maxRollbacks};touch(t);await save();await alert(t,'task/rollback-limit',at);return copy(t);}t.state='needs_changes';}else {t.confirmations[actor.id]={revision:t.revision,evidence,at:now()};await save();if(t.confirmations[t.ownerId]&&t.confirmations[t.recipientId])return copy(await close(t,actor.id));}}
    else if(action==='close')return copy(await close(t,actor.id));
    else if(action==='reopen'){const reason=text(args.reason,'reason');t.history.push(revisionSnapshot(t,'reopen',reason));t.revision++;t.deliveryRevision=t.revision;t.state='draft';t.rollbackCount=0;t.blocked=null;resetStopTracking(t);delete t.replyToTaskId;delete t.replyToRevision;t.confirmations={};t.completion=null;delete t.rejection;delete t.closedAt;}
    else fail('request/invalid','未知任务action');touch(t);await save();return copy(t);
  }
  function verifyAgent(actorId,agentKey){if(!data)fail('state/uninitialized','请先初始化');return publicAgent(authenticate(agent(actorId),agentKey));}

  function antigravityRoute(sessionId) {
    const route = Object.values(data.agents).find(agent => agent.side === 'antigravity' && agent.sessionId === sessionId);
    return route ? { id: route.id, side: route.side, sessionId: route.sessionId } : null;
  }

  function inboxReminderContext(actorId, messages, includeAwaiting) {
    const summaries = messages.map(({ messageId, header }) => {
      const task = data.tasks[header?.taskId];
      const sender = data.agents[header?.agentId];
      return { messageId,
        senderDisplayName: sender ? displayName(sender) : header?.side === 'hub' ? 'Agent Bridge 中枢' : undefined,
        taskTitle: task && !task.deleted ? task.title : undefined };
    });
    if (!includeAwaiting) return { messages: summaries };
    const cutoff = Date.now() - busyStaleMs;
    const awaitingCount = Object.values(data.tasks).filter(task => task.ownerId === actorId &&
      occupiesRecipient(task, cutoff) && latestDispatch(task)?.phase === 'accepted').length;
    return { messages: summaries, awaitingCount };
  }

  async function releaseTasks({ taskId, agentId, expectedRevision }) {
    const cutoff = Date.now() - busyStaleMs;
    let candidates;
    if (taskId) {
      const task = Object.hasOwn(data.tasks, taskId) ? data.tasks[taskId] : undefined;
      if (!task || task.deleted) fail('task/not-found', '找不到该任务');
      if (expectedRevision !== undefined) revision(task, { expectedRevision });
      if (task.state === 'released') return { released: [] };
      if (!canRelease(task)) fail('task/not-releasable', '当前任务无待释放占用');
      candidates = [task];
    } else {
      agent(agentId);
      candidates = Object.values(data.tasks).filter(task => task.recipientId === agentId &&
        canRelease(task) && !occupiesRecipient(task, cutoff));
    }
    if (!candidates.length) return { released: [] };
    const at = now();
    for (const task of candidates) {
      task.state = 'released';
      task.updatedAt = at;
      task.events.push({ id: `${task.id}:r${task.revision}:released`, type: 'released', phase: 'applied',
        at, revision: task.revision, replyRequired: false });
    }
    await save();
    return { released: candidates.map(({ id: taskId, revision, recipientId }) => ({ taskId, revision, recipientId })) };
  }
  async function registerCreatedSession({ side, sessionId, title, model, reasoningEffort, projectName }) {
    if (!SUPPORTED_SIDES.includes(side)) fail('request/invalid', '未知宿主');
    const sid = text(sessionId, 'sessionId');
    const existing = Object.values(data.agents).find(record =>
      record.side === side && sessionKey(side, record.sessionId) === sessionKey(side, sid));
    if (existing) return publicAgent(existing);
    const route = newAgent(side, sid);
    updateAgent(route, { sessionTitle: title, model, reasoningEffort, projectName });
    data.agents[route.id] = route;
    await save();
    return publicAgent(route);
  }

  async function recordRuntime({ taskId, eventId, transportTaskId, phase, at }) {
    if (!eventId || !['start', 'end'].includes(phase)) return;
    const value = new Date(at ?? Date.now());
    if (!Number.isFinite(value.getTime())) return;
    const tasks = taskId ? [data.tasks[taskId]] : Object.values(data.tasks);
    const key = phase === 'start' ? 'startedAt' : 'endedAt';
    for (const task of tasks) {
      const event = task?.events.find(event => event.id === eventId && isDispatch(event) && event.phase === 'accepted' &&
        (!transportTaskId || event.receipt?.transportTaskId === transportTaskId));
      if (!event || event.runtime?.[key]) continue;
      event.runtime = { ...event.runtime, [key]: value.toISOString() };
      await save();
    }
  }

  async function recordTransportReceipt({ taskId, eventId, transportTaskId, patch }) {
    const task = data.tasks[taskId];
    const event = task?.events.find(event => event.id === eventId && event.phase === 'accepted' &&
      event.receipt?.transportTaskId === transportTaskId);
    if (!event) return;
    Object.assign(event.receipt, patch);
    if (task.receipt?.transportTaskId === transportTaskId) Object.assign(task.receipt, patch);
    await save();
  }

  async function maintenance(knownSessions, operation) {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const referenced = new Set();
    const protectedTransport = new Set();
    const protectedTasks = new Set();
    for (const task of Object.values(data.tasks)) {
      referenced.add(task.ownerId).add(task.recipientId);
      if (hasVerifiedClosure(task)) continue;
      protectedTasks.add(task.id);
      if (task.legacyTaskId) protectedTransport.add(task.legacyTaskId);
      if (task.receipt?.transportTaskId) protectedTransport.add(task.receipt.transportTaskId);
      for (const event of task.events) if (event.receipt?.transportTaskId) protectedTransport.add(event.receipt.transportTaskId);
    }
    const observed = knownSessions.filter(item => item.discovered !== false);
    const known = new Set(observed.map(item => item.side + ':' + sessionKey(item.side, item.sessionId)));
    const observedSides = new Set(observed.map(item => item.side));
    const stale = Object.values(data.agents).filter(record =>
      record.claimed === false && ['codex', 'deepseek'].includes(record.side) &&
      observedSides.has(record.side) &&
      Date.parse(record.createdAt) < cutoff && !referenced.has(record.id) &&
      !known.has(record.side + ':' + sessionKey(record.side, record.sessionId)));
    return operation({
      protectedTasks, protectedTransport, staleRoutes: stale.map(publicAgent),
      async clearRoutes(ids) {
        const removed = stale.filter(route => ids.has(route.id));
        for (const route of removed) delete data.agents[route.id];
        if (removed.length) await save();
        return removed.length;
      },
    });
  }
  function isTransportClosed(id,{legacyAccess=false}={}){
    return !!data&&Object.values(data.tasks).some(t=>matchesTransport(t,id)&&hasVerifiedClosure(t)&&(!legacyAccess||!involvesAntigravity(t)));
  }
  function serialize(operation) {
    const work = tail.then(async () => {
      const before = data ? copy(data) : undefined;
      const at = generation;
      try { return await operation(); }
      catch (error) {
        if (generation === at) data = before;
        throw error;
      } finally {
        cancelStopTimers();
        onSettled?.();
      }
    });
    tail = work.catch(() => {});
    return work;
  }
  return {
    init, verifyAgent, antigravityRoute, inboxReminderContext, isTransportClosed, isAntigravityTransport, whenIdle: () => tail,
    registerCreatedSession: args => serialize(() => registerCreatedSession(args)),
    recordRuntime: args => serialize(() => recordRuntime(args)),
    recordTransportReceipt: args => serialize(() => recordTransportReceipt(args)),
    consoleTasks: () => serialize(() => Object.values(data.tasks).map(task =>
      ({ ...taskResultView(task), releaseAvailable: canRelease(task) }))),
    releaseTasks: args => serialize(() => releaseTasks(args)),
    consoleLogMetadata: () => serialize(() => ({
      agents: Object.values(data.agents).filter(agent => !agent.deleted).map(agent =>
        ({ id: agent.id, side: agent.side, sessionId: agent.sessionId, displayName: displayName(agent) })),
      tasks: Object.values(data.tasks).map(task => ({
        id: task.id, title: task.title, deleted: task.deleted === true || task.state === 'deleted',
        ownerId: task.ownerId, recipientId: task.recipientId, legacyTaskId: task.legacyTaskId,
        events: (task.events ?? []).map(event => ({
          type: event.type, revision: event.revision, at: event.at, phase: event.phase,
          errorCode: event.errorCode ?? event.error?.code, transportTaskId: event.receipt?.transportTaskId,
          actorId: event.actorId ?? (isDispatch(event) ? task.ownerId : undefined) ??
            (event.errorCode === 'task/blocked' ? task.history?.findLast(item =>
              item.kind === 'blocked' && item.revision + 1 === event.revision)?.actorId : undefined),
        })),
      })),
    })),
    consoleSessions: ({ registeredOnly = false, scanAntigravity } = {}) => serialize(async () => {
      const { sessions } = await discover({ scanAntigravity, includeCwd: true });
      const matched = new Set(sessions.map(item => item.agentId));
      const occupancy = recipientOccupancy();
      for (const agent of Object.values(data.agents)) {
        if (matched.has(agent.id)) continue;
        const route = publicAgent(agent);
        sessions.push({ ...route, agentId: route.id, registered: true, discovered: false, ...modelView(route), ...occupancyView(occupancy.get(route.id)) });
      }
      return sessions.filter(item => !registeredOnly || item.registered).map(item => ({
        ...item, releasableTaskCount: occupancy.get(item.agentId)?.releasableTaskCount ?? 0,
      }));
    }),
    maintenance: (known, callback) => serialize(() => maintenance(known, callback)),
    reportFailure: (args = {}) => serialize(() => reportFailure(args)),
    reportTargetStopped, isStopWatchActive,
    disposeStopNotices() {
      stopNoticesDisposed = true;
      cancelStopTimers();
    },
    taskCounts() {
      const tasks = Object.values(data?.tasks ?? {}).filter(t => !t.deleted);
      return { open: tasks.filter(t => t.state !== 'closed').length, total: tasks.length };
    },
    command(kind, args = {}) {
      return serialize(async () => {
        const value = await run(kind, args);
        return kind === 'task' ? taskResultView(value, args.actorId) : value;
      });
    },
  };
}


