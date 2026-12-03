import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_MAX_QUEUED_PER_TARGET, SUPPORTED_SIDES } from './contracts.mjs';
import { REASONING_EFFORTS, recentJsonl } from './session-models.mjs';
import { sessionCreateInput } from './session-create.mjs';
import { cleanupRecordStamp, matchesCleanupRecord } from './util.mjs';

const problem = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const random = () => randomBytes(32).toString('base64url');
const CATEGORIES = ['tasks', 'inbox', 'codex-tasks', 'routes'];
const PREVIEW_LIMIT = 250;
const OLDER_THAN = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000, '30d': 2_592_000_000 };
const CODEX_FILES = ['meta.json', 'status.json', 'events.jsonl', 'reply.txt'];
const DEFAULT_ROLES = [
  ['复盘与规范（Astra档）', 'codex', 'gpt-6-astra', '', 1, '项目复盘、规范编写/修订与高阶架构审阅'],
  ['代码实现与推理（Sol档）', 'codex', 'gpt-6.2-sol', 'medium', 2, '阅读源码、定位跨文件原因、设计修复与回归测试'],
  ['视觉与界面复核（Terra档）', 'codex', 'gpt-6.1-terra', 'high', 1, '看图核对控形、材质、界面布局与视觉对照'],
  ['取证与检查（Luna档）', 'codex', 'gpt-6-luna', 'xhigh', 2, '查找文件、整理证据、汇总日志与运行已有检查'],
  ['复盘与规范', 'deepseek', '', '', 1, '项目复盘、规范与架构审阅'],
  ['代码实现与推理', 'deepseek', '', '', 1, '阅读源码、设计修复与回归测试'],
  ['视觉与界面复核', 'deepseek', '', '', 1, '界面布局与视觉对照核查'],
  ['取证与检查', 'deepseek', '', '', 1, '查找文件、整理证据与运行检查'],
  ['复盘与规范', 'antigravity', '', '', 1, '项目复盘、规范与架构审阅'],
  ['代码实现与推理', 'antigravity', '', '', 1, '阅读源码、设计修复与回归测试'],
  ['视觉与界面复核', 'antigravity', '', '', 1, '看图核对界面、视觉验收与对照'],
  ['取证与检查', 'antigravity', '', '', 1, '查找文件、整理证据与运行检查'],
].map(([role, side, model, reasoningEffort, maxConcurrency, notes]) => ({
  role, side, model, reasoningEffort, maxConcurrency, notes,
}));
const cookieName = 'agent_bridge_console';
const string = (value, limit, required = false) => {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) {
    throw problem('routing/invalid', '分工配置的字段缺失或格式不正确');
  }
  return value.trim();
};
const sizeOf = value => Buffer.byteLength(JSON.stringify(value));
const byTime = (a, b) => String(b.updatedAt ?? b.at).localeCompare(String(a.updatedAt ?? a.at));
const duration = (start, end) => start && end && Date.parse(end) >= Date.parse(start) ? Date.parse(end) - Date.parse(start) : null;

function routePolicy(args) {
  if (!Array.isArray(args.roles) || args.roles.length > 100 || !Array.isArray(args.customModels) || args.customModels.length > 200) {
    throw problem('routing/invalid', 'roles 或 customModels 的格式或数量不正确');
  }
  const names = new Set();
  const roles = args.roles.map(item => {
    const role = string(item?.role, 100, true);
    const identity = item.side + ':' + role;
    if (!SUPPORTED_SIDES.includes(item.side) || names.has(identity) || !Number.isInteger(item.maxConcurrency) ||
        item.maxConcurrency < 1 || item.maxConcurrency > 100) {
      throw problem('routing/invalid', '每个宿主的角色名称必须唯一，并包含 1 至 100 的并发上限');
    }
    names.add(identity);
    return { role, side: item.side, model: string(item.model, 160), reasoningEffort: string(item.reasoningEffort, 80),
      maxConcurrency: item.maxConcurrency, notes: string(item.notes, 2000) };
  });
  const customModels = args.customModels.map(item => {
    if (!SUPPORTED_SIDES.includes(item?.side) || (item.reasoningEfforts !== undefined &&
        (!Array.isArray(item.reasoningEfforts) || item.reasoningEfforts.length > 20))) {
      throw problem('routing/invalid', '自定义模型需要有效的宿主和推理等级列表');
    }
    return { side: item.side, model: string(item.model, 160, true),
      reasoningEfforts: [...new Set((item.reasoningEfforts ?? []).map(effort => string(effort, 80, true)))] };
  });
  const { maxQueuedPerTarget, codexTransport } = args;
  if (!Number.isSafeInteger(maxQueuedPerTarget) || maxQueuedPerTarget < 1) {
    throw problem('routing/invalid', '每个会话的普通排队上限必须为正整数');
  }
  if (codexTransport !== 'resume' && codexTransport !== 'queue') {
    throw problem('routing/invalid', 'Codex 投递通道必须是 resume 或 queue');
  }
  return { roles, customModels, maxQueuedPerTarget, codexTransport };
}

async function atomicJson(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } finally { await unlink(temp).catch(() => {}); }
}

function remember(map, value, lifetime) {
  for (const [id, entry] of map) if (entry.expiresAt <= Date.now()) map.delete(id);
  if (map.size >= 64) map.delete(map.keys().next().value);
  const id = random();
  map.set(id, { value, expiresAt: Date.now() + lifetime });
  return id;
}

function recall(map, id, consume = false) {
  if (typeof id !== 'string') return undefined;
  const entry = map.get(id);
  if (consume || (entry && entry.expiresAt <= Date.now())) map.delete(id);
  return entry?.expiresAt > Date.now() ? entry.value : undefined;
}

function origin(req) {
  const host = req.headers.host ?? '';
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/iu.test(host)) {
    throw problem('auth/not-loopback', '控制台只接受本机回环主机名', 403);
  }
  return 'http://' + host;
}

function sameOrigin(req) {
  if (req.headers.origin !== origin(req)) throw problem('auth/origin', '控制台写操作需要同源请求', 403);
}

function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function taskMetrics(task) {
  const turns = (task.events ?? []).filter(event => ['send', 'correction'].includes(event.type) && event.phase === 'accepted');
  const queue = turns.map(event => duration(event.at, event.runtime?.startedAt)).filter(value => value !== null);
  const work = turns.map(event => duration(event.runtime?.startedAt, event.runtime?.endedAt)).filter(value => value !== null);
  return {
    queueMs: queue.length ? queue.reduce((sum, value) => sum + value, 0) : null,
    workMs: work.length ? work.reduce((sum, value) => sum + value, 0) : null,
    timedQueueCount: queue.length, timedWorkCount: work.length, dispatchCount: turns.length,
    stopCount: (task.events ?? []).filter(event => event.type === 'alert' && ['target/stopped', 'task/stalled'].includes(event.errorCode)).length,
    rollbackCount: task.totalRollbacks ?? task.rollbackCount ?? 0,
  };
}

function communications(all, url) {
  const offset = Math.max(0, Math.min(100000, Number.parseInt(url.searchParams.get('offset'), 10) || 0));
  const limit = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get('limit'), 10) || 20));
  const sessions = new Map();
  const metrics = new Map();
  const replies = new Map();
  for (const task of all) {
    if (task.replyToTaskId && !task.deleted) {
      const records = replies.get(task.replyToTaskId) ?? [];
      records.push({ taskId: task.id, ownerId: task.ownerId, revision: task.revision, replyToRevision: task.replyToRevision,
        state: task.state, replyRequired: task.replyRequired, content: task.content, at: task.createdAt });
      replies.set(task.replyToTaskId, records);
    }
    const timed = taskMetrics(task);
    metrics.set(task.id, timed);
    const session = sessions.get(task.recipientId) ?? { agentId: task.recipientId, tasks: 0,
      queueMs: null, workMs: null, stopCount: 0, rollbackCount: 0, dispatchCount: 0, timedQueueCount: 0, timedWorkCount: 0 };
    session.tasks++;
    for (const key of ['queueMs', 'workMs']) if (timed[key] !== null) session[key] = (session[key] ?? 0) + timed[key];
    for (const key of ['stopCount', 'rollbackCount', 'dispatchCount', 'timedQueueCount', 'timedWorkCount']) session[key] += timed[key];
    sessions.set(task.recipientId, session);
  }
  return { total: all.length, offset, limit, sessions: [...sessions.values()],
    tasks: all.sort(byTime).slice(offset, offset + limit).map(task => ({ ...task, metrics: metrics.get(task.id),
      replies: (replies.get(task.id) ?? []).sort(byTime).slice(0, 50) })) };
}

const LOG_STATES = new Map(Object.entries({
  draft: '草稿', inflight: '投递中', accepted: '已接收', queued: '已入队', delivered: '已投递',
  running: '执行中', done: '已处理', failed: '投递失败', error: '处理失败', uncertain: '投递结果待核对',
  cancelled: '已取消', rejected: '已拒绝', awaiting_acceptance: '待验收', needs_changes: '待更正',
  blocked: '受阻', closed: '已闭环', released: '已释放', imported: '已导入', created: '已创建', updated: '已更新', applied: '已应用',
  info: '信息', warn: '提醒', urgent: '紧急', ok: '成功', fail: '失败',
}));

const LOG_ERRORS = new Map(Object.entries({
  'codex/process-exit': ['Codex 进程异常退出', '后台 CLI 在回合正常结束前退出。'],
  'codex/queue-failed': ['Codex 桌面入队失败', '桌面队列未确认接收该消息。'],
  'codex/turn-failed': ['Codex 回合失败'],
  'codex/timeout': ['Codex 执行超时'],
  'codex/bin-not-found': ['找不到 Codex CLI'],
  'codex/spawn-failed': ['Codex CLI 启动失败'],
  'codex/interrupted': ['Codex 执行被中断'],
  'codex/interrupted-uncertain': ['Codex 投递结果待核对', 'Hub 重启前可能已启动回合。'],
  'dsh/unavailable': ['DeepSeek Harness 尚未连接'],
  'dsh/prompt-failed': ['DeepSeek Harness 投递失败'],
  'dsh/turn-error': ['DeepSeek Harness 回合失败'],
  'dsh/turn-timeout': ['DeepSeek Harness 执行超时'],
  'dsh/interrupted': ['DeepSeek Harness 重启中断'],
  'target/stopped': ['目标回合已结束', '宽限期内未收到任务回报。'],
  'task/blocked': ['任务受阻', '已标记受阻，等待复核。'],
  'task/stalled': ['任务多次停下', '同一修订多次结束回合且未回报，已标记受阻。'],
  'task/rollback-limit': ['任务达到回滚上限', '连续退回或更正达到上限，已标记受阻。'],
  'recipient/busy': ['目标被其他发布者占用', '目标会话还有其他发布者的任务在处理。'],
  'recipient/queue-full': ['目标普通排队已满', '待消费的普通投递已达到会话上限。'],
  'delivery/uncertain': ['投递结果待核对'],
  'agent/authorization-required': ['需要用户授权'],
  'session/create-failed': ['会话创建失败'],
  'session/invalid-cwd': ['会话工作目录无效'],
}));

const LOG_EVENTS = new Map(Object.entries({
  alert: '任务告警', send: '发送任务', correction: '更正任务', closed: '关闭任务',
  'task-dispatch': '任务投递', 'task-release': '操作员释放任务', 'session-create': '创建会话',
  'routing-policy': '更新分工配置', maintenance: '维护缓存',
}));
const LOG_SIDES = new Map([
  ['codex', 'Codex'], ['deepseek', 'DeepSeek Harness'], ['dsh', 'DeepSeek Harness'], ['antigravity', 'Antigravity'],
]);

function logLabels(entry) {
  const state = entry.state ?? entry.status;
  const event = entry.direction ?? entry.side;
  const sides = event?.split('->').map(side => LOG_SIDES.get(side)) ?? [];
  const eventLabel = LOG_EVENTS.get(event) ?? (sides.length && sides.every(Boolean) ? sides.join(' → ') : undefined);
  const [errorDescription, reasonSummary] = LOG_ERRORS.get(entry.errorCode) ?? ['未识别错误'];
  return {
    ...(eventLabel && { eventLabel }),
    ...(state && { stateLabel: LOG_STATES.get(state.toLowerCase()) ?? '未识别阶段' }),
    ...(entry.errorCode && { errorDescription, ...(reasonSummary && { reasonSummary }) }),
  };
}

async function safeLogs(store, { tasks, agents }) {
  const keys = await readFile(join(store.dir, 'agent-keys.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const secrets = [store.token(), ...Object.values(keys ?? {})].filter(value => typeof value === 'string' && value.length > 5);
  const redacted = '[已脱敏]';
  const sensitive = value => /[a-f0-9]{32,128}|sk-[a-z\d_-]{12}|\bBearer\s+\S+|(?:token|secret|password|authorization|(?:agent|api)[_ -]?key)\s*[:=：]/iu.test(value) ||
    secrets.some(secret => value.includes(secret));
  const safe = (value, pattern = /^[a-zA-Z0-9._:/@-]+$/u) => {
    if (typeof value !== 'string' || value.length > 160 || !pattern.test(value)) return undefined;
    return /token|secret|password|authorization|agent[_-]?key/iu.test(value) || sensitive(value) ? redacted : value;
  };
  const label = value => {
    if (typeof value !== 'string') return undefined;
    const text = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim();
    return sensitive(text) ? redacted : text.slice(0, 200) || undefined;
  };
  const agentById = new Map(agents.map(agent => [agent.id, agent]));
  const sessionBySide = new Map(agents.map(agent => [cacheSessionKey(agent.side, agent.sessionId), agent]));
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const taskByTransport = new Map();
  for (const task of tasks) {
    for (const event of task.events) {
      if (event.transportTaskId) taskByTransport.set(event.transportTaskId, task);
    }
    if (task.legacyTaskId && !taskByTransport.has(task.legacyTaskId)) taskByTransport.set(task.legacyTaskId, task);
  }
  function enrich(entry) {
    const task = taskById.get(entry.taskId) ?? taskByTransport.get(entry.taskId);
    const owner = task && !task.deleted ? agentById.get(task.ownerId) : undefined;
    const actor = agentById.get(entry.actorId);
    const recipient = task?.deleted ? undefined : agentById.get(task?.recipientId ?? entry.recipientId);
    const receivingSide = entry.direction?.split('->')[1];
    const side = entry.side ?? (receivingSide === 'dsh' ? 'deepseek' : receivingSide) ?? recipient?.side;
    const session = entry.sessionId
      ? agentById.get(entry.sessionId) ?? (side && sessionBySide.get(cacheSessionKey(side, entry.sessionId))) ??
        (recipient?.sessionId === entry.sessionId ? recipient : undefined)
      : recipient;
    const display = agent => agent && agent.displayName !== agent.id && agent.displayName !== agent.sessionId
      ? label(agent.displayName) ?? null : null;
    const ownerDisplayName = display(owner), actorDisplayName = display(actor);
    return { ...entry, ...logLabels(entry), ...(task && {
      taskId: safe(task.id),
      ...(entry.taskId !== task.id && { transportTaskId: entry.taskId }),
    }), taskTitle: task?.deleted ? null : label(task?.title) ?? null, ownerDisplayName, actorDisplayName,
    senderDisplayName: task ? ownerDisplayName : actorDisplayName,
    recipientDisplayName: display(recipient), sessionDisplayName: display(session) };
  }
  const log = [];
  for await (const row of recentJsonl(store.auditPath, 1024 * 1024)) {
    if (!row || typeof row !== 'object') continue;
    const entry = {};
    for (const key of ['at', 'side', 'taskId', 'sessionId', 'actorId', 'recipientId', 'state', 'status', 'errorCode']) {
      const value = safe(row[key]);
      if (value) entry[key] = value;
    }
    const direction = safe(row.direction, /^[a-z-]+(?:->[a-z-]+)?$/u);
    if (direction) entry.direction = direction;
    for (const key of ['summaryChars', 'replyChars']) if (Number.isSafeInteger(row[key]) && row[key] >= 0) entry[key] = row[key];
    if (Object.keys(entry).length) log.push(enrich(entry));
    if (log.length >= 150) break;
  }
  const alerts = tasks.flatMap(task => task.events.filter(event => event.type === 'alert' || event.errorCode)
    .map(event => enrich({ taskId: safe(task.id), revision: event.revision, at: safe(event.at),
      direction: safe(event.type), actorId: safe(event.actorId), state: safe(event.phase), errorCode: safe(event.errorCode) })));
  const recorded = new Set(alerts.map(entry => JSON.stringify([entry.taskId, entry.errorCode])));
  for (const entry of log) {
    if (entry.errorCode && ['error', 'failed', 'rejected'].includes(entry.state) &&
        !recorded.has(JSON.stringify([entry.taskId, entry.errorCode]))) alerts.push(entry);
  }
  return { audit: log, log, alerts: alerts.sort(byTime).slice(0, 100) };
}

async function codexCache(root, protectedIds, selected) {
  const directory = join(root, 'codex-tasks');
  const parent = await lstat(directory).catch(() => undefined);
  const entries = parent?.isDirectory() && !parent.isSymbolicLink() ? await readdir(directory, { withFileTypes: true }) : [];
  let removed = 0;
  const records = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^cx_[a-z\d]+_[a-f\d]{10}$/u.test(entry.name)) continue;
    const folder = join(directory, entry.name);
    const folderStat = await lstat(folder).catch(() => undefined);
    if (!folderStat?.isDirectory() || folderStat.isSymbolicLink()) continue;
    const files = [];
    for (const name of CODEX_FILES) {
      const file = join(folder, name);
      const stats = await lstat(file).catch(() => undefined);
      if (stats?.isFile() && !stats.isSymbolicLink()) files.push({ name, file, size: stats.size });
    }
    const status = files.find(item => item.name === 'status.json' && item.size < 1024 * 1024);
    const state = status && await readFile(status.file, 'utf8').then(JSON.parse).catch(() => undefined);
    const eligible = !protectedIds.has(entry.name) && ['done', 'error'].includes(state?.state) &&
      Number.isFinite(Date.parse(state.updatedAt)) && Date.parse(state.updatedAt) < Date.now() - 60_000;
    const record = { id: entry.name, side: 'codex', sessionId: state?.threadId, timestamp: state?.updatedAt,
      bytes: files.reduce((sum, item) => sum + item.size, 0), eligible };
    records.push(record);
    if (eligible && matchesCleanupRecord(record, selected)) {
      for (const item of files) await unlink(item.file);
      await rmdir(folder).catch(error => { if (error.code !== 'ENOTEMPTY') throw error; });
      removed++;
    }
  }
  return { records, removed };
}

const cacheSessionKey = (side, sessionId) => side + ':' + (side === 'codex' ? sessionId.toLowerCase()
  : side === 'deepseek' ? sessionId.replace(/^session-/u, '') : sessionId);

function cleanupFilter(body, known) {
  let { side, sessionId, period = body.from || body.to ? 'custom' : 'all' } = body;
  if (side !== undefined && !SUPPORTED_SIDES.includes(side) ||
      sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) ||
      side && !sessionId) {
    throw problem('maintenance/session', '请选择有效的会话');
  }
  sessionId = sessionId?.trim();
  if (sessionId && !side) {
    const sides = SUPPORTED_SIDES.filter(side => known.some(row =>
      row.side === side && cacheSessionKey(side, row.sessionId) === cacheSessionKey(side, sessionId)));
    if (sides.length !== 1) throw problem('maintenance/session', '请同时指定该会话的宿主');
    [side] = sides;
  }
  if (!['all', 'custom', ...Object.keys(OLDER_THAN)].includes(period) ||
      (period === 'custom' ? !body.from && !body.to : body.from !== undefined || body.to !== undefined)) {
    throw problem('maintenance/time', '请选择有效的时段');
  }
  const parse = value => {
    if (value === undefined) return null;
    const stamp = typeof value === 'string' && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d.*)?$/u.test(value) ? Date.parse(value) : NaN;
    if (!Number.isFinite(stamp)) throw problem('maintenance/time', '请输入有效的起止时间');
    return stamp;
  };
  const from = parse(body.from), to = parse(body.to);
  if (from !== null && to !== null && from > to) throw problem('maintenance/time', '起始时间必须早于结束时间');
  return { side, sessionId, period, from, to, cutoff: Object.hasOwn(OLDER_THAN, period) ? Date.now() - OLDER_THAN[period] : to };
}

function cleanupDirectory(known) {
  const sessions = new Map();
  const agents = new Map();
  for (const row of known) {
    if (!row.sessionId || !SUPPORTED_SIDES.includes(row.side)) continue;
    const entry = { side: row.side, sessionId: row.sessionId, displayName: row.displayName };
    sessions.set(cacheSessionKey(row.side, row.sessionId), entry);
    if (row.agentId || row.id) agents.set(row.agentId || row.id, entry);
  }
  return {
    sessions,
    identify(record) {
      if (record.agentId && agents.has(record.agentId)) return agents.get(record.agentId);
      if (!record.sessionId || !record.side) return undefined;
      const key = cacheSessionKey(record.side, record.sessionId);
      if (!sessions.has(key)) sessions.set(key, { side: record.side, sessionId: record.sessionId,
        displayName: record.displayName || record.sessionId });
      return sessions.get(key);
    },
  };
}

export function createControlPanel({ store, lifecycle, prefix, sessions, configuredModels, antigravityClient, legacyArchives, createSession, maxQueuedPerTarget }) {
  const file = join(store.dir, 'routing-policy.json');
  const tickets = new Map();
  const browserSessions = new Map();
  const cleanupPlans = new Map();
  const prefixPath = prefix === '/' ? '' : prefix;
  let policy;
  let writes = Promise.resolve();

  async function init() {
    await mkdir(store.dir, { recursive: true });
    const configuredLimit = Number(maxQueuedPerTarget ?? process.env.AGENT_BRIDGE_MAX_QUEUED_PER_TARGET ?? DEFAULT_MAX_QUEUED_PER_TARGET);
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (!Number.isSafeInteger(saved.revision) || saved.revision < 1) throw new Error('Unsupported routing policy version');
      policy = { ...routePolicy({ ...saved, customModels: saved.customModels ?? [],
        codexTransport: saved.codexTransport === undefined ? 'resume' : saved.codexTransport,
        maxQueuedPerTarget: saved.maxQueuedPerTarget ?? configuredLimit }), revision: saved.revision };
      if (saved.codexTransport === undefined) await atomicJson(file, policy);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      policy = { ...routePolicy({ roles: DEFAULT_ROLES, customModels: [], maxQueuedPerTarget: configuredLimit, codexTransport: 'resume' }), revision: 1 };
      await atomicJson(file, policy);
    }
  }

  function savePolicy(args) {
    const write = writes.then(async () => {
      if (args.expectedRevision !== undefined && args.expectedRevision !== policy.revision) {
        throw problem('routing/revision-conflict', '分工配置已更新，请重新读取后再保存', 409);
      }
      const next = { ...routePolicy({ roles: args.roles ?? policy.roles, customModels: args.customModels ?? policy.customModels,
        codexTransport: args.codexTransport === undefined ? policy.codexTransport : args.codexTransport,
        maxQueuedPerTarget: args.maxQueuedPerTarget === undefined ? policy.maxQueuedPerTarget : args.maxQueuedPerTarget }),
        revision: policy.revision + 1 };
      await atomicJson(file, next);
      policy = next;
      void store.audit({ direction: 'routing-policy', state: 'updated' });
      return next;
    });
    writes = write.catch(() => {});
    return write;
  }

  async function models() {
    const [available, defaults] = await Promise.all([sessions(), configuredModels()]);
    const sides = SUPPORTED_SIDES.map(side => {
      const known = new Set(REASONING_EFFORTS[side]);
      const items = new Map();
      function add(model, efforts, source, provider, displayName) {
        if (!model) return;
        const item = items.get(model) ?? { model, reasoningEfforts: [], sources: [] };
        item.reasoningEfforts = [...new Set([...item.reasoningEfforts, ...efforts])];
        item.sources = [...new Set([...item.sources, source])];
        if (provider) item.providers = [...new Set([...(item.providers ?? []), provider])];
        if (displayName) item.displayName = displayName;
        items.set(model, item);
        efforts.forEach(effort => known.add(effort));
      }
      for (const entry of available) if (entry.side === side) add(entry.model, entry.reasoningEffort ? [entry.reasoningEffort] : [], 'session');
      for (const entry of defaults) if (entry.side === side) {
        add(entry.model, entry.reasoningEfforts ?? (entry.reasoningEffort ? [entry.reasoningEffort] : []),
          entry.source ?? (entry.provider ? 'host' : 'config'), entry.provider, entry.displayName);
      }
      for (const entry of policy.customModels) if (entry.side === side) add(entry.model, entry.reasoningEfforts, 'custom');
      return { side, reasoningEfforts: [...known], models: [...items.values()], supportsCreateEffort: side !== 'antigravity' };
    });
    return { sides, customModels: policy.customModels };
  }

  async function inspectCleanup(body) {
    const categories = body.categories ?? CATEGORIES;
    if (!Array.isArray(categories) || !categories.length || categories.some(category => !CATEGORIES.includes(category))) {
      throw problem('maintenance/category', '请选择有效的清理项目');
    }
    if (!['inventory', 'preview', 'apply'].includes(body.action)) throw problem('maintenance/action', '请选择预览或确认清理');
    if (body.action === 'apply' && body.confirmed !== true) throw problem('maintenance/confirmation-required', '请先预览并再次确认清理', 403);
    const plan = body.action === 'apply' ? recall(cleanupPlans, body.previewId) : undefined;
    if (body.action === 'apply' && !plan) throw problem('maintenance/preview-required', '清理预览已失效，请重新预览', 409);
    const known = await sessions();
    const filter = plan?.filter ?? cleanupFilter(body, known);
    const directory = cleanupDirectory(known);
    let requested;
    if (plan) {
      if (body.categories && categories.some(category => !Object.hasOwn(plan.entries, category))) {
        throw problem('maintenance/selection', '清理只能选择预览中列出的类别');
      }
      if (['side', 'sessionId', 'period', 'from', 'to'].some(field => Object.hasOwn(body, field))) {
        const current = cleanupFilter(body, known);
        if (['side', 'sessionId', 'period', 'from', 'to'].some(field => current[field] !== filter[field])) {
          throw problem('maintenance/filter-changed', '清理筛选已变更，请重新预览', 409);
        }
      }
      if (body.entries !== undefined) {
        if (!Array.isArray(body.entries) || body.entries.some(entry =>
          !CATEGORIES.includes(entry?.category) || !plan.entries[entry.category]?.has(entry.id) ||
          body.categories && !categories.includes(entry.category))) {
          throw problem('maintenance/selection', '清理只能选择预览中列出的记录');
        }
        requested = new Map();
        for (const { category, id } of body.entries) {
          if (!requested.has(category)) requested.set(category, new Map());
          requested.get(category).set(id, plan.entries[category].get(id));
        }
      }
      if (recall(cleanupPlans, body.previewId, true) !== plan) {
        throw problem('maintenance/preview-required', '清理预览已失效，请重新预览', 409);
      }
    }
    const withinFilter = (record, session) => {
      if (filter.sessionId && (!session ||
          cacheSessionKey(session.side, session.sessionId) !== cacheSessionKey(filter.side, filter.sessionId))) return false;
      if (filter.from === null && filter.cutoff === null) return true;
      const time = Date.parse(record.timestamp);
      return Number.isFinite(time) && (filter.from === null || time >= filter.from) &&
        (filter.cutoff === null || time <= filter.cutoff);
    };
    return lifecycle.maintenance(known, async ({ protectedTasks, protectedTransport, staleRoutes, clearRoutes }) => {
      const selected = plan && !body.categories ? Object.keys(plan.entries) : [...new Set(categories)];
      const details = [];
      const entries = {};
      for (const category of selected) {
        const allowed = plan ? (requested ? requested.get(category) : plan.entries[category]) : undefined;
        let result;
        if (category === 'tasks') result = await legacyArchives(protectedTransport, allowed);
        else if (category === 'inbox') result = await antigravityClient.maintenance(protectedTasks, protectedTransport, allowed);
        else if (category === 'codex-tasks') result = await codexCache(store.dir, protectedTransport, allowed);
        else {
          const records = staleRoutes.map(route => ({ id: route.id, side: route.side, sessionId: route.sessionId,
            displayName: route.displayName, timestamp: route.createdAt, bytes: sizeOf(route), eligible: true }));
          const chosen = new Set(records.filter(record => matchesCleanupRecord(record, allowed)).map(record => record.id));
          result = { records, removed: allowed ? await clearRoutes(chosen) : 0 };
        }
        const records = result.records.map(record => ({ record, session: directory.identify(record) }))
          .filter(({ record, session }) => withinFilter(record, session));
        const eligible = records.filter(({ record }) => record.eligible);
        const preview = body.action === 'preview' ? eligible.slice(0, PREVIEW_LIMIT) : [];
        entries[category] = new Map(preview.map(({ record }) => [record.id, cleanupRecordStamp(record)]));
        details.push({ category, count: records.length, bytes: records.reduce((sum, { record }) => sum + record.bytes, 0),
          eligibleCount: eligible.length, eligibleBytes: eligible.reduce((sum, { record }) => sum + record.bytes, 0),
          removed: result.removed, ...(body.action === 'preview' && { entries: preview.map(({ record, session }) => ({
            category, id: record.id, sessionId: session?.sessionId ?? null, side: session?.side ?? record.side ?? null,
            displayName: session?.displayName ?? '未知会话', timestamp: record.timestamp ?? null, bytes: record.bytes,
          })) }),
        });
      }
      if (plan) void store.audit({ direction: 'maintenance', state: 'applied' });
      return { categories: details, sessions: [...directory.sessions.values()].sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN')),
        ...(body.action === 'preview' && { previewId: remember(cleanupPlans, { entries, filter }, 300_000) }),
      };
    });
  }

  async function handle({ req, res, route, method, url, authorize, readBody, sendValue }) {
    origin(req);
    if (route === '/ui' && method === 'GET') {
      const nonce = random();
      const html = (await readFile(new URL('../ui/index.html', import.meta.url), 'utf8')).replaceAll('__BRIDGE_NONCE__', nonce);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce +
          "'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
      res.end(html);
      return;
    }
    if (route === '/ui/login' && method === 'POST') {
      sameOrigin(req);
      const input = await readBody(req);
      const ticket = input.ticket && recall(tickets, input.ticket, true);
      if (!ticket && !equal(input.proof, store.token())) throw problem('auth/invalid-console-access', '控制台凭据无效或已过期', 403);
      const id = remember(browserSessions, true, 8 * 60 * 60 * 1000);
      res.setHeader('set-cookie', cookieName + '=' + id + '; Path=' + (prefixPath || '/') + '; HttpOnly; SameSite=Strict; Max-Age=28800');
      sendValue(res, { authenticated: true });
      return;
    }
    if (route === '/v2/console/access' && method === 'POST') {
      authorize(req);
      const ticket = remember(tickets, true, 60_000);
      sendValue(res, { url: origin(req) + prefixPath + '/ui#ticket=' + ticket, expiresInSeconds: 60 });
      return;
    }
    const cookie = (req.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='));
    if (req.headers.authorization || !recall(browserSessions, cookie?.slice(cookieName.length + 1))) authorize(req);
    else if (method !== 'GET') sameOrigin(req);
    if (route === '/v2/routing' && method === 'GET') sendValue(res, policy);
    else if (route === '/v2/routing' && method === 'POST') sendValue(res, await savePolicy(await readBody(req)));
    else if (route === '/v2/models' && method === 'GET') sendValue(res, await models());
    else if (route === '/v2/console/sessions' && method === 'GET') {
      const view = url.searchParams.get('view') ?? 'connected';
      if (!['connected', 'all'].includes(view)) throw problem('request/bad-request', '未知会话视图');
      sendValue(res, { sessions: await sessions({ registeredOnly: view === 'connected', scanAntigravity: view === 'all' }) });
    } else if (route === '/v2/console/sessions/connect' && method === 'POST') {
      const { side, sessionId, userAuthorized } = await readBody(req);
      if (userAuthorized !== true) throw problem('agent/authorization-required', '接入会话前需要用户明确确认', 403);
      if (!SUPPORTED_SIDES.includes(side) || typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
        throw problem('request/bad-request', '请选择有效的目标会话');
      }
      sendValue(res, await lifecycle.command('agent', { action: 'connect', side, sessionId, userAuthorized }));
    }
    else if (route === '/v2/console/tasks/release' && method === 'POST') {
      const { taskId, agentId, expectedRevision, userAuthorized } = await readBody(req);
      if (userAuthorized !== true) throw problem('agent/authorization-required', '释放任务前需要用户明确确认', 403);
      const validId = id => typeof id === 'string' && /^[A-Za-z0-9-]{1,80}$/u.test(id);
      const single = taskId !== undefined;
      if (single ? !validId(taskId) || agentId !== undefined ||
          (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1))
        : !validId(agentId) || expectedRevision !== undefined) {
        throw problem('request/bad-request', '请选择一项任务或一个接收会话');
      }
      const result = await lifecycle.releaseTasks({ taskId, agentId, expectedRevision });
      for (const { taskId: id, recipientId } of result.released) {
        await store.audit({ direction: 'task-release', state: 'released', taskId: id, recipientId });
      }
      sendValue(res, result);
    }
    else if (route === '/v2/session/create' && method === 'POST') {
      const input = await sessionCreateInput(await readBody(req));
      try {
        const created = await createSession(input);
        void store.audit({ direction: 'session-create', side: input.side, state: 'created', sessionId: created.sessionId });
        sendValue(res, created);
      } catch (error) {
        void store.audit({ direction: 'session-create', side: input.side, state: 'error',
          errorCode: /^[a-z0-9._/-]{1,80}$/iu.test(error.code ?? '') ? error.code : 'session/create-failed' });
        throw error;
      }
    }
    else if (route === '/v2/communications' && method === 'GET') sendValue(res, communications(await lifecycle.consoleTasks(), url));
    else if (route === '/v2/logs' && method === 'GET') sendValue(res, await safeLogs(store, await lifecycle.consoleLogMetadata()));
    else if (route === '/v2/maintenance' && method === 'GET') sendValue(res, await inspectCleanup({
      ...Object.fromEntries(url.searchParams), action: 'inventory',
    }));
    else if (route === '/v2/maintenance/cleanup' && method === 'POST') sendValue(res, await inspectCleanup(await readBody(req)));
    else throw problem('request/unsupported', '未知控制台端点或方法', 404);
  }

  return { init, handle, whenIdle: () => writes, maxQueuedPerTarget: () => policy.maxQueuedPerTarget,
    codexTransport: () => policy.codexTransport };
}

export function controlRoute(route) {
  return ['/ui', '/ui/login', '/v2/console/access', '/v2/console/sessions', '/v2/console/sessions/connect',
    '/v2/console/tasks/release', '/v2/routing', '/v2/models',
    '/v2/session/create', '/v2/communications', '/v2/logs', '/v2/maintenance', '/v2/maintenance/cleanup'].includes(route);
}
