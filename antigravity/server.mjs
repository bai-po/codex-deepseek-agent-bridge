#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { AGENT_SCHEMA, TASK_SCHEMA, INBOX_SCHEMA, agentToolArgs, argumentError, loopbackHttpUrl } from './lib/contracts.mjs';
import { taskResultView } from './lib/read-policy.mjs';

const plugin = JSON.parse(await readFile(new URL('./plugin.json', import.meta.url), 'utf8'));
const protocolVersions = ['2025-06-18', '2025-03-26', '2024-11-05'];
const emptySchema = { type: 'object', properties: {}, additionalProperties: false };
const responseLimit = 8 * 1024 * 1024;
const supportedReadPolicies = new Set(['open-local', 'push-only-until-closed']);
const manualUri = 'bridge://manual';

function bridgeHome() {
  const override = process.env.AGENT_BRIDGE_HOME || process.env.DSH_AGENT_BRIDGE_HOME;
  return override ? resolve(override) : join(homedir(), '.dsh', 'agent-bridge');
}

function keyCachePath() {
  return join(bridgeHome(), 'agent-keys.json');
}

async function readCachedKey(agentId) {
  if (!agentId) return undefined;
  try {
    const map = JSON.parse(await readFile(keyCachePath(), 'utf8'));
    return typeof map?.[agentId] === 'string' && map[agentId] ? map[agentId] : undefined;
  } catch {
    return undefined;
  }
}

async function saveCachedKey(agentId, agentKey) {
  if (!agentId || !agentKey) return;
  try {
    const file = keyCachePath();
    let map = {};
    try { map = JSON.parse(await readFile(file, 'utf8')); } catch { map = {}; }
    if (!map || typeof map !== 'object' || Array.isArray(map)) map = {};
    map[agentId] = agentKey;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(map, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* best-effort local key cache */
  }
}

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

async function bridgeAgent(args) {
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
    if (!input.sessionTitle?.trim() && hostTitle) input.sessionTitle = hostTitle;
  }
  const result = await httpJson(await loadBridge(), 'v2/agent', input);
  if (result?.id && result?.agentKey) await saveCachedKey(result.id, result.agentKey);
  return result;
}

async function bridgeTask(args) {
  const bridge = await loadBridge();
  await requireCompatibleService(bridge);
  const agentKey = args.agentKey || await readCachedKey(args.actorId);
  const value = await httpJson(bridge, 'v2/task', { ...args, ...(agentKey !== undefined && { agentKey }), side: 'antigravity' });
  return taskResultView(value, args.actorId);
}

async function bridgeInbox(args) {
  const agentKey = args.agentKey?.trim() || await readCachedKey(args.actorId);
  if (!args.actorId.trim() || !agentKey || (args.action === 'ack' && !args.messageId?.trim())) {
    throw new BridgeError('request/bad-request', '请提供 actorId 和 agentKey（或先 register/claim 缓存本机密钥）。ack 还需要收到的 messageId。');
  }
  const bridge = await loadBridge();
  await requireCompatibleService(bridge);
  const timeout = args.action === 'wait' ? (args.waitMs ?? 30_000) + 5_000 : undefined;
  return httpJson(bridge, 'v2/inbox', { ...args, agentKey }, timeout);
}

async function bridgeStatus() {
  const bridge = await loadBridge();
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

async function bridgeManual() {
  return { uri: manualUri, text: await readFile(new URL('./MANUAL.md', import.meta.url), 'utf8') };
}

const methods = new Map([
  ['bridge_agent', { inputSchema: AGENT_SCHEMA, run: bridgeAgent, description: '发现真实会话标题。用户授权后可连接尚未登记的目标。用当前会话注册或领取 AG- 身份，私存一次性密钥。' }],
  ['bridge_task', { inputSchema: TASK_SCHEMA, run: bridgeTask, description: '用自己的 actorId 和 agentKey 管理任务，主动发送到 CX- 或 DS-。闭环前只返回允许的内容。使用稳定 requestId 重试。' }],
  ['bridge_inbox', { inputSchema: INBOX_SCHEMA, run: bridgeInbox, description: '列出、等待或确认主动投递到自己 AG- 编号的消息。ack 仅记录收件，闭环消息无需回信。' }],
  ['bridge_status', { inputSchema: emptySchema, run: bridgeStatus, description: '检查本机桥接、支持端、已注册代理和 DeepSeek 会话。' }],
  ['bridge_manual', { inputSchema: emptySchema, run: bridgeManual, description: '读取 Antigravity 中文手册，也可用 bridge://manual。' }],
]);
const tools = [...methods].map(([name, { inputSchema, description }]) => ({ name, inputSchema, description }));

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function sendError(id, code, message) {
  send({ id, error: { code, message } });
}

async function callTool(params) {
  const tool = methods.get(params?.name);
  if (!tool) return null;
  try {
    const args = params.arguments === undefined ? {} : params.arguments;
    const problem = argumentError(tool.inputSchema, args);
    if (problem) throw new BridgeError('request/bad-request', problem);
    const value = await tool.run(args);
    return { content: [{ type: 'text', text: params.name === 'bridge_manual' ? value.text : JSON.stringify(value, null, 2) }], structuredContent: value, isError: false };
  } catch (error) {
    const value = { ok: false, code: error.code ?? 'internal/error', message: error.message };
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value, isError: true };
  }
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
      return send({ id, result: { resources: [{ uri: manualUri, name: 'Antigravity Agent Bridge 手册', mimeType: 'text/markdown' }] } });
    case 'resources/templates/list':
      return send({ id, result: { resourceTemplates: [] } });
    case 'resources/read': {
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
