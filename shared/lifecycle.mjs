import {hasVerifiedClosure,taskResultView} from './read-policy.mjs';
import {SIDE_PREFIX,SUPPORTED_SIDES} from './contracts.mjs';
import {DELIVERY_RULES_HINT} from './rules.mjs';
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {dirname} from 'node:path';
import {randomBytes,randomUUID,createHash,timingSafeEqual} from 'node:crypto';

const copy=x=>structuredClone(x), now=()=>new Date().toISOString();
function fail(code,message){throw Object.assign(new Error(message),{code,status:code.includes('not-found')?404:409});}
function text(x,name,optional=false){if(typeof x!=='string'||!x.trim()){if(optional)return '';fail('request/invalid',`${name} 不能为空`);}if(x.length>20000)fail('request/invalid',`${name} 过长`);return x.trim();}
function publicAgent(agent) {
  const { keyHash, deliveryEndpoint, ...safe } = agent;
  return copy({ ...safe, claimed: agent.claimed !== false, displayName: agent.sessionTitle || agent.alias || agent.id });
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
const safeErrorCode = (code, fallback = 'transport/error') =>
  typeof code === 'string' && code === code.trim() && /^[A-Za-z0-9._:/-]{1,80}$/.test(code) ? code : fallback;

/** One atomic, serialized command owner. No method edits host conversations. */
export function createLifecycle({file,deliver,lookupLegacy,readReceipt,validateAgent,discoverSessions}){
  let data,tail=Promise.resolve(),generation=0;
  async function save(){await mkdir(dirname(file),{recursive:true});const tmp=`${file}.${randomUUID()}.tmp`;await writeFile(tmp,JSON.stringify(data,null,2)+'\n','utf8');await rename(tmp,file);generation++;}
  async function init(){try{data=JSON.parse(await readFile(file,'utf8'));if(data.version!==1||!data.agents||!data.tasks||!data.requests)throw Error('Unsupported lifecycle state');}catch(e){if(e.code!=='ENOENT')throw e;data={version:1,agents:{},tasks:{},requests:{}};await save();}}
  function agent(id){const key=text(id,'agentId'),a=Object.hasOwn(data.agents,key)?data.agents[key]:undefined;if(!a)fail('agent/not-found','agentId 未注册；请先register并保存首次返回的agentKey');return a;}
  function authenticate(a,key){if(typeof key!=='string'||typeof a.keyHash!=='string'||!/^[0-9a-f]{64}$/.test(a.keyHash)||!timingSafeEqual(Buffer.from(keyHash(key),'hex'),Buffer.from(a.keyHash,'hex')))fail('agent/unauthorized','缺少或错误agentKey');return a;}

  async function discover() {
    const available = await discoverSessions?.() ?? [];
    const sessions = new Map();
    const agents = new Map(Object.values(data.agents).map(agent => [
      agent.side + ':' + sessionKey(agent.side, agent.sessionId), agent,
    ]));
    function add({ side, sessionId, title }) {
      if (!SUPPORTED_SIDES.includes(side) || typeof sessionId !== 'string' || !sessionId.trim()) return;
      const key = side + ':' + sessionKey(side, sessionId);
      const registered = agents.get(key);
      title = text(title, 'sessionTitle', true) || registered?.sessionTitle || null;
      sessions.set(key, {
        side, sessionId, title, registered: Boolean(registered), agentId: registered?.id ?? null,
        displayName: registered?.sessionTitle || title || registered?.alias || sessionId,
      });
    }
    for (const session of available) add(session);
    for (const [key, agent] of agents) {
      if (agent.side === 'antigravity' && !sessions.has(key)) add(agent);
    }
    return { sessions: [...sessions.values()] };
  }

  async function agentCommand(action, args) {
    if (action === 'list') return { agents: Object.values(data.agents).map(publicAgent) };
    if (action === 'get') return publicAgent(agent(args.agentId));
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
      updateAgent(pending, { sessionTitle: session?.title });
      data.agents[pending.id] = pending;
      await save();
      return publicAgent(pending);
    }

    if (!found && action === 'claim') fail('agent/not-found', '当前端没有可领取的会话路由');
    if (found && found.claimed !== false) {
      if (args.recoverKey === true) {
        const agentKey = randomBytes(32).toString('hex');
        found.keyHash = keyHash(agentKey);
        if (args.sessionTitle) updateAgent(found, { sessionTitle: args.sessionTitle });
        await save();
        return { ...publicAgent(found), agentKey };
      }
      if (action === 'register' && (args.alias || (args.sessionTitle && args.agentKey) || args.deliveryEndpoint !== undefined)) {
        authenticate(found, args.agentKey);
        updateAgent(found, args);
        await save();
      }
      return publicAgent(found);
    }

    const session = found ? undefined : await validateAgent?.({ ...args, sessionId: sid });
    const record = found ?? newAgent(side, session?.sessionId ?? sid, args.agentId);
    updateAgent(record, { ...args, sessionTitle: text(args.sessionTitle, 'sessionTitle', true) || session?.title });
    const agentKey = randomBytes(32).toString('hex');
    record.keyHash = keyHash(agentKey);
    record.claimed = true;
    data.agents[record.id] = record;
    await save();
    return { ...publicAgent(record), agentKey };
  }

  function newAgent(side, sessionId, requestedId) {
    const prefix = SIDE_PREFIX[side];
    const id = requestedId ? text(requestedId, 'agentId') : prefix + randomBytes(5).toString('hex').toUpperCase();
    if (!id.startsWith(prefix) || !/^[A-Z]{2}-[A-Za-z0-9_-]{3,40}$/u.test(id)) fail('agent/conflict', '编号前缀或格式无效');
    if (Object.hasOwn(data.agents, id)) fail('agent/conflict', '编号已占用');
    return { id, side, sessionId, alias: id, displayName: id, keyHash: null, claimed: false, createdAt: now() };
  }

  function updateAgent(agent, { alias, sessionTitle, deliveryEndpoint }) {
    if (alias) agent.alias = text(alias, 'alias');
    if (sessionTitle) agent.sessionTitle = text(sessionTitle, 'sessionTitle');
    if (deliveryEndpoint !== undefined) {
      if (agent.side !== 'antigravity') fail('request/invalid', 'deliveryEndpoint 仅适用于 Antigravity');
      agent.deliveryEndpoint = text(deliveryEndpoint, 'deliveryEndpoint');
    }
    agent.displayName = agent.sessionTitle || agent.alias || agent.id;
  }
  function task(args,ownerOnly=false,allowDeleted=false){const a=agent(args.actorId),t=data.tasks[text(args.taskId,'taskId')];if(!t)fail('task/not-found','任务不存在');if(ownerOnly?t.ownerId!==a.id:![t.ownerId,t.recipientId].includes(a.id))fail('task/owner','任务归属不匹配');if(t.deleted&&!allowDeleted)fail('task/deleted','条目已删除，请先restore');return t;}
  function revision(t,args){if(!Number.isInteger(args.expectedRevision)||args.expectedRevision!==t.revision)fail('task/revision-conflict','expectedRevision 与当前修订不一致');}
  function touch(t){t.updatedAt=now();}
  function involvesAntigravity(t){return [t.ownerId,t.recipientId].some(id=>data.agents[id]?.side==='antigravity');}
  function matchesTransport(t,id){return t.legacyTaskId===id||t.events?.some(e=>e.receipt?.transportTaskId===id);}
  function isAntigravityTransport(id){return !!data&&Object.values(data.tasks).some(t=>involvesAntigravity(t)&&matchesTransport(t,id));}
  function create(args){const a=agent(args.actorId),b=agent(text(args.recipientId,'recipientId'));if(a.side===b.side)fail('task/recipient','recipient必须属于另一端');const content=text(args.content,'content');const maxRollbacks=Number.isInteger(args.maxRollbacks)?args.maxRollbacks:DEFAULT_MAX_ROLLBACKS;const t={id:'AB-'+randomUUID(),ownerId:a.id,recipientId:b.id,title:text(args.title,'title',true)||'桥接任务',content,revision:1,deliveryRevision:1,state:'draft',deleted:false,rollbackCount:0,maxRollbacks,blocked:null,stoppedNotices:0,createdAt:now(),updatedAt:now(),history:[],events:[],confirmations:{},completion:null,receipt:null};data.tasks[t.id]=t;return t;}
  async function event(t,{type='send',targetId=t.recipientId,senderId=t.ownerId,replyRequired=true}={}){
    const deliveryRevision=type==='closed'?t.revision:t.deliveryRevision??t.revision;
    const id=`${t.id}:r${deliveryRevision}:${type}`;
    const existing=t.events.find(e=>e.id===id);
    if(existing&&existing.phase!=='failed'){if(existing.phase==='accepted')return existing.receipt;fail('delivery/uncertain','该投递结果不确定，拒绝自动重发；请核对对方记录');}
    const attempts=existing?[...(existing.attempts??[]),{phase:existing.phase,error:existing.error,at:existing.at}]:[];
    if(existing)t.events.splice(t.events.indexOf(existing),1);
    const e={id,type,attempts,revision:deliveryRevision,replyRequired,phase:'inflight',at:now()};t.events.push(e);touch(t);await save();
    const sender=publicAgent(agent(senderId));
    const target=agent(targetId);
    const deliveryTarget=publicAgent(target);
    if(target.deliveryEndpoint)deliveryTarget.deliveryEndpoint=target.deliveryEndpoint;
    const rulesHint=replyRequired?DELIVERY_RULES_HINT:'本任务已闭环，后续无需回复。';
    const header={side:sender.side,agentId:sender.id,taskId:t.id,revision:deliveryRevision,event:id,replyRequired};
    const heading=`[Agent Bridge ${header.taskId} revision=${header.revision} event=${header.event} replyRequired=${header.replyRequired} side=${header.side} agentId=${header.agentId}]`;
    const claimHint = deliveryTarget.claimed ? '' : '\n（首次接入：请用本会话调用 bridge_agent(action="claim") 领取密钥后回复）';
    const body = type === 'closed'
      ? `${heading}\n【${line(t.title)}】已验收并完成双方确认，后续无需回复。`
      : `${heading}\n来自【${line(sender.displayName)}】的${type === 'correction' ? '任务更正' : '任务'}：${line(t.title)}\n${t.content}${claimHint}\n${rulesHint}`;
    try{const receipt=await deliver({target:deliveryTarget,owner:publicAgent(agent(t.ownerId)),sender,task:copy(t),eventId:id,header,rulesHint,content:body,replyRequired});e.phase='accepted';e.receipt=copy(receipt);await save();return receipt;}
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
    const event = { id: eventId, type: 'alert', revision: t.revision, replyRequired: false, errorCode, phase: 'inflight', at };
    if (existing) t.events.splice(t.events.indexOf(existing), 1, event);
    else t.events.push(event);
    touch(t);
    await save();

    const header = { side: 'hub', taskId: t.id, revision: t.revision, event: eventId, replyRequired: false };
    const rulesHint = '本提示无需回复。';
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
    const content = `[Agent Bridge ${t.id} revision=${t.revision} event=${eventId} replyRequired=false]\n${summary}`;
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

  async function reportTargetStopped({ taskId, transportTaskId, at, actorId, agentKey }) {
    if (!data) fail('state/uninitialized', '请先初始化');
    const actor = actorId === undefined ? undefined : authenticate(agent(actorId), agentKey);
    const date = typeof at === 'string' || typeof at === 'number' ? new Date(at) : new Date();
    const timestamp = Number.isNaN(date.getTime()) ? now() : date.toISOString();
    const candidates = Object.values(data.tasks).filter(t => {
      if (t.deleted || !['queued', 'delivered', 'needs_changes'].includes(t.state)) return false;
      if (actor && t.recipientId !== actor.id) return false;
      if (taskId) return t.id === taskId;
      if (!transportTaskId) return false;
      return t.receipt?.transportTaskId === transportTaskId ||
        t.events.some(event => isDispatch(event) && event.receipt?.transportTaskId === transportTaskId);
    });
    let result;
    for (const t of candidates) {
      t.stoppedNotices = (t.stoppedNotices ?? 0) + 1;
      let code = 'target/stopped';
      if (t.stoppedNotices >= 2) {
        t.state = 'blocked';
        t.blocked = { reason: 'stalled', actorId: 'hub', at: timestamp, rollbackCount: t.rollbackCount ?? 0 };
        code = 'task/stalled';
      }
      await save();
      const current = await alert(t, code, timestamp);
      if (!result || (!result.notified && current.notified)) result = current;
    }
    return result ?? { notified: false, taskId, eventId: undefined, errorCode: 'target/stopped' };
  }

  async function reportFailure({ taskId, transportTaskId, errorCode, at, actorId, agentKey }) {
    if (!data) fail('state/uninitialized', '请先初始化');
    const actor = actorId === undefined ? undefined : authenticate(agent(actorId), agentKey);
    const code = safeErrorCode(errorCode);
    const date = typeof at === 'string' || typeof at === 'number' ? new Date(at) : new Date();
    const timestamp = Number.isNaN(date.getTime()) ? now() : date.toISOString();
    const candidates = Object.values(data.tasks).filter(t => {
      if (t.deleted || t.state === 'closed' || t.state === 'deleted') return false;
      if (actor && t.recipientId !== actor.id) return false;
      if (taskId) return t.id === taskId;
      if (!transportTaskId) return false;
      return t.receipt?.transportTaskId === transportTaskId ||
        t.events.some(event => isDispatch(event) && event.receipt?.transportTaskId === transportTaskId);
    });
    let result;
    for (const t of candidates) {
      const current = await alert(t, code, timestamp);
      if (!result || (!result.notified && current.notified)) result = current;
    }
    return result ?? { notified: false, taskId, eventId: undefined, errorCode: code };
  }
  async function send(t,type='send'){if(t.state==='closed')fail('task/closed','闭环任务需先reopen');if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');const revision=t.deliveryRevision??t.revision;const events=t.events.filter(e=>e.revision===revision&&isDispatch(e));if(events.some(e=>['uncertain','inflight'].includes(e.phase)))fail('delivery/uncertain','投递结果不确定，不能自动重发');if(events.some(e=>e.phase==='accepted'))return t;if(!events.length&&t.state!=='draft'&&type!=='correction')fail('task/use-correct','已有投递记录或导入任务需用correct或reopen，不能重新send');const failed=events.find(e=>e.phase==='failed');const receipt=await event(t,{type:failed?.type??type});t.receipt=copy(receipt);t.state=['done','delivered'].includes(receipt.state)?'delivered':'queued';touch(t);await save();return t;}
  async function close(t,actorId){if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');if(t.state==='closed'){if(!hasVerifiedClosure(t))fail('task/acceptance','closed状态缺少完整闭环证明');return t;}if(t.completion?.revision!==t.revision||t.confirmations[t.ownerId]?.revision!==t.revision||t.confirmations[t.recipientId]?.revision!==t.revision)fail('task/acceptance','验收证据和双方confirmation尚未完成');await event(t,{type:'closed',targetId:actorId===t.ownerId?t.recipientId:t.ownerId,senderId:actorId,replyRequired:false});t.state='closed';t.closedAt=now();t.rollbackCount=0;t.blocked=null;t.stoppedNotices=0;touch(t);await save();return t;}
  async function run(kind,args){if(!data)fail('state/uninitialized','请先初始化');const action=text(args.action,'action');
    if(kind==='agent')return agentCommand(action,args);
    if(kind!=='task')fail('request/invalid','未知command');const actor=authenticate(agent(args.actorId),args.agentKey);if(args.side&&args.side!==actor.side)fail('task/owner','当前端与agent编号归属不匹配');
    if(action==='list')return {tasks:Object.values(data.tasks).filter(t=>[t.ownerId,t.recipientId].includes(actor.id)&&(args.includeDeleted===true||!t.deleted)).map(copy)};
    if(action==='create'){const t=create(args);await save();return copy(t);}
    if(action==='send'&&!args.taskId){text(args.recipientId,'recipientId 接收方');const req=text(args.requestId,'requestId');const key=actor.id+':'+req,hash=fingerprint({recipientId:args.recipientId,title:args.title??'',content:args.content});const old=data.requests[key];if(old){if(old.hash!==hash)fail('request/conflict','幂等requestId对应不同请求');const t=data.tasks[old.taskId];const dispatches=t.events.filter(isDispatch);if(dispatches.some(e=>e.phase==='accepted'))return copy(t);if(dispatches.length&&dispatches.every(e=>e.phase==='failed'))return copy(await send(t));fail('delivery/uncertain','此前请求已登记，结果不确定，请查询taskId');}const t=create(args);data.requests[key]={hash,taskId:t.id};await save();await send(t);return copy(t);}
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
    let correctionRequest;
    if(action==='correct'){
      const key=actor.id+':correct:'+t.id+':'+text(args.requestId,'requestId');
      const hash=fingerprint({taskId:t.id,content:args.content,title:args.title??'',reason:args.reason});
      const old=data.requests[key];
      if(old){
        if(old.hash!==hash)fail('request/conflict','更正requestId对应不同请求');
        const prior=t.events.find(e=>e.type==='correction'&&e.revision===old.revision);
        if(prior?.phase==='accepted')return copy(t);
        if(prior?.phase==='failed'&&(t.deliveryRevision??t.revision)===old.revision)return copy(await send(t,'correction'));
        fail('delivery/uncertain','此前更正已登记，结果不确定，请核对任务事件，不能盲重发');
      }
      correctionRequest={key,hash};
    }
    if(!readOnly)revision(t,args);
    if(action==='edit'){if(t.state==='closed')fail('task/closed','请先reopen');if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');if(t.state!=='draft'&&args.content!==undefined)fail('task/use-correct','已发送内容请用correct更正，不能假编辑');if(args.content!==undefined)t.content=text(args.content,'content');if(args.title!==undefined)t.title=text(args.title,'title');t.history.push({revision:t.revision,kind:'edit',at:now()});t.revision++;if(t.state==='draft')t.deliveryRevision=t.revision;t.confirmations={};t.completion=null;}
    else if(action==='delete'){t.deleted=true;t.revision++;t.deletedAt=now();}
    else if(action==='restore'){t.deleted=false;t.revision++;delete t.deletedAt;}
    else if(action==='send')return copy(await send(t));
    else if(action==='correct'){if(t.state==='draft')fail('task/invalid','草稿请直接edit');if(t.state==='closed')fail('task/closed','请先reopen');if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');text(args.reason,'reason');const content=text(args.content,'content');t.rollbackCount=(t.rollbackCount??0)+1;const maxRollbacks=t.maxRollbacks??DEFAULT_MAX_ROLLBACKS;if(t.rollbackCount>=maxRollbacks){const at=now();t.history.push({revision:t.revision,content:t.content,title:t.title,kind:'blocked',reason:`rollback-limit: ${args.reason}`,at});t.revision++;t.state='blocked';t.confirmations={};t.completion=null;t.blocked={reason:'rollback-limit',detail:args.reason,actorId:actor.id,at,rollbackCount:t.rollbackCount,maxRollbacks};touch(t);await save();await alert(t,'task/rollback-limit',at);return copy(t);}t.history.push({revision:t.revision,content:t.content,title:t.title,kind:'correction',reason:args.reason,at:now()});t.content=content;if(args.title)t.title=text(args.title,'title');t.revision++;t.deliveryRevision=t.revision;t.stoppedNotices=0;t.confirmations={};t.completion=null;data.requests[correctionRequest.key]={hash:correctionRequest.hash,taskId:t.id,revision:t.revision};await save();return copy(await send(t,'correction'));}
    else if(action==='block'){if(t.state==='closed')fail('task/closed','闭环任务不能标记受阻');const reason=text(args.reason,'reason');const at=now();t.history.push({revision:t.revision,kind:'blocked',reason,actorId:actor.id,at});t.revision++;t.state='blocked';t.blocked={reason,actorId:actor.id,at,rollbackCount:t.rollbackCount??0};touch(t);await save();await alert(t,'task/blocked',at,{targetId:actor.id===t.ownerId?t.recipientId:t.ownerId,actorId:actor.id});return copy(t);}
    else if(action==='complete'){if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');if(!['queued','delivered','imported','needs_changes','awaiting_acceptance'].includes(t.state))fail('task/invalid','尚未投递或当前状态不可提交验收');t.completion={revision:t.revision,evidence:text(args.evidence,'evidence 证据'),actorId:actor.id,at:now()};t.confirmations={};t.state='awaiting_acceptance';}
    else if(action==='confirm'){if(t.state==='blocked')fail('task/blocked','任务已受阻熔断，请先自查原因并由发起方显式 reopen 恢复');if(t.state==='closed')return copy(await close(t,actor.id));if(t.state!=='awaiting_acceptance'||!t.completion)fail('task/acceptance','需先提交验收证据');if(!['accepted','rejected'].includes(args.verdict))fail('task/invalid','verdict无效');const evidence=text(args.evidence,'evidence 证据');if(args.verdict==='rejected'){t.rollbackCount=(t.rollbackCount??0)+1;const maxRollbacks=t.maxRollbacks??DEFAULT_MAX_ROLLBACKS;t.confirmations={};t.rejection={actorId:actor.id,evidence,at:now()};if(t.rollbackCount>=maxRollbacks){const at=now();t.state='blocked';t.blocked={reason:'rollback-limit',detail:evidence,actorId:actor.id,at,rollbackCount:t.rollbackCount,maxRollbacks};touch(t);await save();await alert(t,'task/rollback-limit',at);return copy(t);}t.state='needs_changes';}else {t.confirmations[actor.id]={revision:t.revision,evidence,at:now()};await save();if(t.confirmations[t.ownerId]&&t.confirmations[t.recipientId])return copy(await close(t,actor.id));}}
    else if(action==='close')return copy(await close(t,actor.id));
    else if(action==='reopen'){text(args.reason,'reason');t.history.push({revision:t.revision,kind:'reopen',reason:args.reason,at:now()});t.revision++;t.deliveryRevision=t.revision;t.state='draft';t.rollbackCount=0;t.blocked=null;t.stoppedNotices=0;t.confirmations={};t.completion=null;delete t.closedAt;}
    else fail('request/invalid','未知任务action');touch(t);await save();return copy(t);
  }
  function verifyAgent(actorId,agentKey){if(!data)fail('state/uninitialized','请先初始化');return publicAgent(authenticate(agent(actorId),agentKey));}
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
      }
    });
    tail = work.catch(() => {});
    return work;
  }
  return {
    init, verifyAgent, isTransportClosed, isAntigravityTransport, whenIdle: () => tail,
    reportFailure: (args = {}) => serialize(() => reportFailure(args)),
    reportTargetStopped: (args = {}) => serialize(() => reportTargetStopped(args)),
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


