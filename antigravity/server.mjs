#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { AGENT_SCHEMA, TASK_SCHEMA, INBOX_SCHEMA, ROUTING_TOOL_SCHEMA, agentToolArgs, argumentError, loopbackHttpUrl, routingOperation } from './lib/contracts.mjs';
import { taskResultView } from './lib/read-policy.mjs';
import { agentKeyCache } from './lib/hub/lib/agent-key-cache.mjs';
import { antigravityProjectName, getAntigravitySession } from './lib/hub/lib/session-create.mjs';

const plugin = JSON.parse(await readFile(new URL('./plugin.json', import.meta.url), 'utf8'));
const protocolVersions = ['2025-06-18', '2025-03-26', '2024-11-05'];
const emptySchema = { type: 'object', properties: {}, additionalProperties: false };
const statusSchema = { ...emptySchema, properties: { sessionId: { type: 'string', description: '当前会话 ID，宿主没有提供时可显式传入。' } } };
const responseLimit = 8 * 1024 * 1024;
const supportedReadPolicies = new Set(['open-local', 'push-only-until-closed']);
const manualUri = 'bridge://manual';
const consoleUri = 'ui://agent-bridge/console.html';
const consoleMime = 'text/html;profile=mcp-app';
const consoleTitle = 'Agent Bridge 控制台';
const consoleAppResource = { uri: consoleUri, name: consoleTitle, mimeType: consoleMime };
const consoleTabs = ['会话总览', '分工配置', '沟通记录与工时', '运行日志', '缓存与清理'];
const appApiSchema = { ...emptySchema, required: ['route'], properties: {
  route: { type: 'string' }, bodyJson: { type: 'string' },
} };
const consoleReads = new Map([
  ['v2/console/sessions', ['view']], ['v2/routing', []], ['v2/models', []],
  ['v2/communications', ['offset', 'limit']], ['v2/logs', []],
  ['v2/maintenance', ['side', 'sessionId', 'period', 'from', 'to']],
]);
const consoleWrites = new Set([
  'v2/console/sessions/connect', 'v2/console/tasks/release', 'v2/routing', 'v2/session/create',
  'v2/maintenance/cleanup', 'v2/console/access',
]);

function bridgeHome() {
  const override = process.env.AGENT_BRIDGE_HOME || process.env.DSH_AGENT_BRIDGE_HOME;
  return override ? resolve(override) : join(homedir(), '.dsh', 'agent-bridge');
}

const localKeys = agentKeyCache(bridgeHome());

class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function loadBridge() {
  if (process.env.AGENT_BRIDGE_AUTOSTART !== '1') return readBridge();
  const { loadWithStandaloneHub } = await import('./lib/hub/ensure-hub.mjs');
  return loadWithStandaloneHub(readBridge, bridge => httpJson(bridge, 'ping', undefined, 4000));
}

async function readBridge() {
  const override = process.env.AGENT_BRIDGE_HOME || process.env.DSH_AGENT_BRIDGE_HOME;
  const home = override ? resolve(override) : join(homedir(), '.dsh', 'agent-bridge');
  let endpoint;
  try {
    const file = await readFile(join(home, 'endpoint.json'), 'utf8');
    endpoint = JSON.parse(file.replace(/^\uFEFF/u, ''));
  } catch (error) {
    if (error.code === 'ENOENT') throw new BridgeError('bridge/not-ready', '找不到 Agent Bridge endpoint.json，请启动已启用桥接插件的 DeepSeek Harness。');
    throw new BridgeError('bridge/endpoint-invalid', '无法读取 Agent Bridge endpoint.json。');
  }
  const base = loopbackHttpUrl(endpoint?.baseUrl);
  if (!base) throw new BridgeError('bridge/not-loopback', 'Agent Bridge 必须使用本机回环 HTTP 地址。');
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const tokenPath = typeof endpoint.tokenPath === 'string' && endpoint.tokenPath
    ? resolve(home, endpoint.tokenPath) : join(home, 'token');
  let token;
  try {
    token = (await readFile(tokenPath, 'utf8')).trim();
  } catch {
    throw new BridgeError('bridge/token-unreadable', '无法读取 Agent Bridge token。');
  }
  if (!token) throw new BridgeError('bridge/token-empty', 'Agent Bridge token 为空。');
  return { base, token };
}

async function httpJson(bridge, path, body, timeoutMs = 15_000) {
  const target = new URL(path, bridge.base);
  // Resolve localhost through the loopback literals so the bearer token remains local.
  const hosts = target.hostname === 'localhost' ? ['127.0.0.1', '[::1]'] : [target.hostname];
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = { accept: 'application/json', authorization: 'Bearer ' + bridge.token };
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = Buffer.byteLength(payload);
  }
  let response;
  let connectionError;
  for (const hostname of hosts) {
    target.hostname = hostname;
    try {
      response = await new Promise((resolveResponse, reject) => {
        const req = request(target, {
          agent: false, method: payload === undefined ? 'GET' : 'POST', headers, signal,
        }, resolveResponse);
        req.on('error', reject);
        req.end(payload);
      });
      break;
    } catch (error) {
      connectionError = error;
      // Only retry an alternate loopback address if the first never accepted a connection.
      if (error.code !== 'ECONNREFUSED') break;
    }
  }
  if (!response) {
    const error = new BridgeError(signal.aborted ? 'bridge/timeout' : 'bridge/not-ready', '无法连接本机 Agent Bridge。');
    error.details = { cause: connectionError?.code };
    throw error;
  }

  let value;
  try {
    const chunks = [];
    let received = 0;
    for await (const chunk of response) {
      received += chunk.byteLength;
      if (received > responseLimit) {
        response.destroy();
        throw new Error('response too large');
      }
      chunks.push(chunk);
    }
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BridgeError(signal.aborted ? 'bridge/timeout' : 'bridge/bad-response', 'Agent Bridge 响应无效或超出读取限制。');
  }
  if (response.statusCode < 200 || response.statusCode >= 300 || value?.ok !== true) {
    throw new BridgeError(value?.error?.code ?? 'bridge/bad-response', value?.error?.message ?? 'Agent Bridge 拒绝请求。');
  }
  return value.value;
}

async function requireCompatibleService(bridge) {
  const health = await httpJson(bridge, 'health');
  if (!supportedReadPolicies.has(health?.readPolicy)) {
    throw new BridgeError('bridge/upgrade-required', '请升级 Agent Bridge 中枢至兼容版本。');
  }
}

async function bridgeAgent(args, bridge) {
  const input = agentToolArgs(args, 'antigravity');
  if (['register', 'claim'].includes(input.action)) {
    const hostSessionId = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
    input.sessionId = args.sessionId ?? hostSessionId;
    if (!input.sessionId?.trim()) {
      throw new BridgeError('request/bad-request', '请提供真实 Antigravity conversation ID 作为 sessionId，或由宿主设置 ANTIGRAVITY_CONVERSATION_ID。');
    }
    if (hostSessionId && input.sessionId.trim() !== hostSessionId) {
      throw new BridgeError('agent/unauthorized', '请用当前 Antigravity 会话登记或领取身份。');
    }
    const hostTitle = process.env.ANTIGRAVITY_CONVERSATION_TITLE?.trim();
    const projectName = antigravityProjectName();
    const observed = !input.sessionTitle?.trim() && !hostTitle ? await getAntigravitySession(input.sessionId.trim()) : undefined;
    input.sessionTitle = input.sessionTitle?.trim() || hostTitle || observed?.title;
    input.projectName = observed?.projectName || projectName || input.projectName;
    if (!input.agentKey) {
      const own = await currentRoute(bridge, input.sessionId.trim()).catch(() => undefined);
      input.agentKey = await localKeys.read(own?.id);
    }
  }
  const result = await httpJson(bridge, 'v2/agent', input);
  if (result?.id && result?.agentKey) await localKeys.save(result.id, result.agentKey);
  return result;
}

async function bridgeTask(args, bridge) {
  await requireCompatibleService(bridge);
  const agentKey = args.agentKey || await localKeys.read(args.actorId);
  const value = await httpJson(bridge, 'v2/task', { ...args, ...(agentKey !== undefined && { agentKey }), side: 'antigravity' });
  return taskResultView(value, args.actorId);
}

async function bridgeInbox(args) {
  const agentKey = args.agentKey?.trim() || await localKeys.read(args.actorId);
  if (!args.actorId.trim() || !agentKey || (args.action === 'ack' && !args.messageId?.trim())) {
    throw new BridgeError('request/bad-request', '请提供 actorId 和 agentKey（或先 register/claim 缓存本机密钥）。ack 还需要收到的 messageId。');
  }
  const bridge = await loadBridge();
  await requireCompatibleService(bridge);
  const timeout = args.action === 'wait' ? (args.waitMs ?? 30_000) + 5_000 : undefined;
  return httpJson(bridge, 'v2/inbox', { ...args, agentKey }, timeout);
}

async function bridgeStatus(_args, bridge) {
  const health = await httpJson(bridge, 'health');
  const [agents, sessions] = await Promise.allSettled([
    httpJson(bridge, 'v2/agent', { action: 'list', side: 'antigravity' }),
    httpJson(bridge, 'sessions?limit=50'),
  ]);
  const supportedSides = Array.isArray(health?.supportedSides) ? health.supportedSides : [];
  const warnings = [agents, sessions].filter(result => result.status === 'rejected').map(result => result.reason.message);
  return {
    ok: true,
    reachable: true,
    ready: supportedReadPolicies.has(health?.readPolicy) && supportedSides.includes('antigravity') && health.antigravity?.available === true,
    health,
    supportedSides,
    agents: agents.status === 'fulfilled' ? agents.value?.agents ?? [] : [],
    sessions: sessions.status === 'fulfilled' ? sessions.value?.sessions ?? [] : [],
    ...(warnings.length > 0 && { warnings }),
  };
}

async function currentRoute(bridge, sessionId, agents) {
  if (!sessionId) return undefined;
  if (!agents) {
    try { return (await httpJson(bridge, 'v2/inbox/route', { sessionId }, 1500)).route; }
    catch (error) {
      if (error.code !== 'request/unsupported') throw error;
    }
    agents = (await httpJson(bridge, 'v2/agent', { action: 'list', side: 'antigravity' }, 2000)).agents;
  }
  return agents?.find(agent => agent.side === 'antigravity' && agent.sessionId === sessionId);
}

async function inboxReminders(bridge, tool, args, value) {
  const ownAgent = tool === 'bridge_agent' && ['register', 'claim'].includes(args.action) ? value : undefined;
  const sessionId = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || ownAgent?.sessionId ||
    (tool === 'bridge_status' ? args.sessionId?.trim() : undefined);
  const route = ownAgent?.sessionId === sessionId && ownAgent?.id ? ownAgent
    : await currentRoute(bridge, sessionId, tool === 'bridge_status' && value?.agents?.length ? value.agents : undefined);
  const actorId = route?.id ?? (!sessionId && tool === 'bridge_task' ? args.actorId : undefined);
  if (!actorId?.startsWith('AG-')) return undefined;
  const agentKey = (actorId === args.actorId || actorId === ownAgent?.id ? args.agentKey : undefined) ||
    ownAgent?.agentKey || await localKeys.read(actorId);
  if (!agentKey) return undefined;
  let count, steerCount;
  try {
    ({ count, steerCount } = await httpJson(bridge, 'v2/inbox', { action: 'inspect', actorId, agentKey }, 1500));
  } catch (error) {
    if (!['request/unsupported', 'request/bad-request'].includes(error.code)) throw error;
    ({ count: steerCount } = await httpJson(bridge, 'v2/inbox', { action: 'pending-steer', actorId, agentKey }, 1500));
  }
  return {
    ...(count > 0 && { unreadInbox: { count, message: '当前会话有未签收消息，请先调用 bridge_inbox(action="list")，处理后 ack。' } }),
    ...(steerCount > 0 && { pendingSteer: { count: steerCount, message: '当前会话有未读 steer，请先调用 bridge_inbox 查看。' } }),
  };
}

async function bridgeManual() {
  return { uri: manualUri, text: await readFile(new URL('./MANUAL.md', import.meta.url), 'utf8') };
}

async function consoleResource() {
  const [page, runtime] = await Promise.all([
    readFile(new URL('./lib/hub/ui/index.html', import.meta.url), 'utf8'),
    readFile(new URL('./ui/console-runtime.js', import.meta.url), 'utf8'),
  ]);
  const marker = '<!-- agent-bridge-app-runtime -->';
  if (!page.includes(marker)) throw new BridgeError('console/resource-invalid', '找不到控制台运行时插入点');
  const inline = '<script>' + runtime.replace(/<\/script/giu, '<\\/script') + '</script>';
  return { ...consoleAppResource, text: page.replace(marker, () => inline).replaceAll(' nonce="__BRIDGE_NONCE__"', '') };
}

async function bridgeConsoleApi({ route, bodyJson }) {
  const [path, query, ...extra] = route.split('?');
  const post = bodyJson !== undefined;
  const allowed = consoleReads.get(path);
  const params = new URLSearchParams(query);
  const keys = [...params.keys()];
  if (route.length > 4096 || extra.length || (post
    ? !consoleWrites.has(path) || query !== undefined
    : !allowed || keys.some(key => !allowed.includes(key)) || new Set(keys).size !== keys.length)) {
    throw new BridgeError('console/route-not-allowed', '此 MCP App 请求不在控制台 API 范围内');
  }
  let body;
  if (post) {
    try {
      if (bodyJson.length > 256 * 1024) throw new Error();
      body = JSON.parse(bodyJson);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    } catch { throw new BridgeError('request/bad-request', '控制台请求需要 JSON 对象'); }
  }
  return httpJson(await loadBridge(), path + (keys.length ? '?' + params : ''), body, path === 'v2/session/create' ? 60_000 : 15_000);
}

const methods = new Map([
  ['bridge_agent', { inputSchema: AGENT_SCHEMA, run: bridgeAgent, description: '发现真实会话标题。discover/list/get 返回 busy、activeTaskCount、最新占用任务、发布者和另计的 unclosedCount、awaitingAcceptance。用户授权后可连接尚未登记的目标。用当前会话注册或领取 AG- 身份，私存本机密钥。丢失时用 recoverKey:true 重新领取。返回 unreadInbox 时先查看当前收件箱。' }],
  ['bridge_task', { inputSchema: TASK_SCHEMA, run: bridgeTask, description: '用自己的 actorId 管理任务，agentKey 可从本机缓存补齐。send 和 correct 默认 steer。显式 deliveryMode:queue 受普通排队上限限制。Codex 默认用 resume，并报告实际通道。其他发布者占用时返回 recipient/busy，明确需要强制投递时用 forceBusy:true。疑问先问原发送方，需要明确用户授权时直接确认。发送方统一询问用户，10 分钟无反馈后决定下一步。单向发送设 replyRequired=false，回报时传 replyToTaskId 和 replyToRevision。出现 unreadInbox 时先查看收件箱。受阻时用 block。使用稳定 requestId 重试。' }],
  ['bridge_inbox', { inputSchema: INBOX_SCHEMA, run: bridgeInbox, description: '列出、等待或确认主动投递到自己 AG- 编号的消息。ack 仅记录收件，闭环消息无需回信。' }],
  ['bridge_status', { inputSchema: statusSchema, run: bridgeStatus, description: '检查本机桥接、支持端、已注册代理和 DeepSeek 会话。出现 unreadInbox 时先查看当前会话的收件箱，pendingSteer 单列优先消息。' }],
  ['bridge_routing', { inputSchema: ROUTING_TOOL_SCHEMA, description: '查询或更新三端分工与 Codex 投递通道、列出模型。用户说“打开后台/控制台”时可调用 bridge_console 打开宿主面板，或用 action=console 生成一次性浏览器入口。',
    async run(args) {
      const { route, body } = routingOperation(args);
      return httpJson(await loadBridge(), route, body);
    } }],
  ['bridge_console', { title: consoleTitle, inputSchema: emptySchema, description: '打开 Antigravity 内置 Agent Bridge 控制台。用户说“打开后台/控制台”时直接用空参数调用。',
    _meta: { ui: { resourceUri: consoleUri }, 'com.google.antigravity/ui': {
      entrypoints: [{ type: 'aux_pane', title: consoleTitle }, { type: 'global', title: consoleTitle }],
    } },
    run: async () => ({ title: consoleTitle, tab: '会话总览', tabs: consoleTabs }) }],
  ['bridge_console_api', { title: consoleTitle, inputSchema: appApiSchema, description: '供控制台面板调用的本机 Hub 接口。',
    _meta: { ui: { visibility: ['app'] } }, run: bridgeConsoleApi }],
  ['bridge_manual', { inputSchema: emptySchema, run: bridgeManual, description: '读取 Antigravity 中文手册，也可用 bridge://manual。' }],
]);
const tools = [...methods].map(([name, { run, ...spec }]) => ({ name, ...spec }));

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function sendError(id, code, message) {
  send({ id, error: { code, message } });
}

async function callTool(params) {
  const name = params?.name;
  const tool = methods.get(name);
  if (!tool) return null;
  const args = params.arguments === undefined ? {} : params.arguments;
  let bridge;
  let value;
  let isError = false;
  try {
    const problem = argumentError(tool.inputSchema, args);
    if (problem) throw new BridgeError('request/bad-request', problem);
    if (['bridge_agent', 'bridge_task', 'bridge_status'].includes(name)) bridge = await loadBridge();
    value = await tool.run(args, bridge);
  } catch (error) {
    value = { ok: false, code: error.code ?? 'internal/error', message: error.message };
    isError = true;
  }
  if (bridge) {
    const reminders = await inboxReminders(bridge, name, args, value).catch(() => undefined);
    if (reminders && Object.keys(reminders).length) value = { ...value, ...reminders };
  }
  const text = name === 'bridge_console_api' ? (isError ? value.message : '控制台请求已完成')
    : name === 'bridge_manual' && !isError ? value.text : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }], structuredContent: value, isError };
}

async function handle(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return sendError(null, -32600, 'Invalid Request');
  const { id, method, params } = message;
  const validId = typeof id === 'string' || Number.isInteger(id);
  if (message.jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && !validId)) {
    return sendError(validId ? id : null, -32600, 'Invalid Request');
  }
  if (id === undefined) return;
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      return send({ id, result: {
        protocolVersion: protocolVersions.includes(requested) ? requested : protocolVersions[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: { name: plugin.name, title: 'Antigravity Agent Bridge', version: plugin.version },
        instructions: '先读 bridge://manual。零隐式记忆、结构化协议优先、事实导向纠偏。目标未登记时先 discover 查真实会话标题，取得用户授权后 connect（userAuthorized: true）并发送。仅接收会话领取私钥。回复用户用 displayName，聚焦任务、结论和下一步。只在报错、投递异常、排查故障或用户追问时展示相关 taskId、agentId、sessionId、eventId、requestId、transportTaskId 或原始回执 JSON。使用桥接工具主动投递，闭环前通过自己的 bridge_inbox 接收已投递消息。',
      } });
    }
    case 'ping':
      return send({ id, result: {} });
    case 'tools/list':
      return send({ id, result: { tools } });
    case 'tools/call': {
      const result = await callTool(params);
      return result ? send({ id, result }) : sendError(id, -32602, 'Unknown tool');
    }
    case 'resources/list':
      return send({ id, result: { resources: [{ uri: manualUri, name: 'Antigravity Agent Bridge 手册', mimeType: 'text/markdown' }, consoleAppResource] } });
    case 'resources/templates/list':
      return send({ id, result: { resourceTemplates: [] } });
    case 'resources/read': {
      if (params?.uri === consoleUri) return send({ id, result: { contents: [await consoleResource()] } });
      if (params?.uri !== manualUri) return sendError(id, -32602, 'Unknown resource URI');
      const manual = await bridgeManual();
      return send({ id, result: { contents: [{ ...manual, mimeType: 'text/markdown' }] } });
    }
    case 'prompts/list':
      return send({ id, result: { prompts: [] } });
    default:
      return sendError(id, -32601, 'Method not found');
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    sendError(null, -32700, 'Parse error: expected newline-delimited JSON-RPC 2.0');
    return;
  }
  const id = typeof message?.id === 'string' || Number.isInteger(message?.id) ? message.id : null;
  void handle(message).catch(() => sendError(id, -32603, 'Internal error'));
});
