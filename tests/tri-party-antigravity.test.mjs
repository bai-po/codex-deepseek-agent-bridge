import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Script } from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBridgeServer } from '../deepseek/lib/bridge-server.mjs';
import { registerLifecycleTools } from '../deepseek/lib/lifecycle-tools.mjs';
import { createStore } from '../deepseek/lib/store.mjs';

const prefix = '/agent-bridge';
const readPolicy = 'push-only-until-closed';
const timeout = { timeout: 20_000 };
const sessions = {
  codex: '11111111-2222-4333-8444-555555555555',
  deepseek: 'fixture-dsh-session',
  antigravity: 'fixture-antigravity-conversation',
};
const agentPrefixes = { codex: /^CX-/, deepseek: /^DS-/, antigravity: /^AG-/ };
const otherCodexSession = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const privateTransportReply = 'private-codex-transport-reply';
const credentials = ({ id, agentKey }) => ({ actorId: id, agentKey });
const hookDir = fileURLToPath(new URL('../antigravity/', import.meta.url));

async function runInboxGuard(dir, input, extraEnv = {}) {
  const child = spawn(process.execPath, ['./hooks/inbox-guard.mjs'], {
    cwd: hookDir, stdio: ['pipe', 'pipe', 'pipe'], signal: AbortSignal.timeout(5500),
    env: { ...process.env, AGENT_BRIDGE_HOME: dir, PLUGIN_ROOT: hookDir, PLUGIN_DATA: join(dir, 'hook-state'), ...extraEnv },
  });
  const stdout = [], stderr = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  child.stdin.end(JSON.stringify(input));
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(Buffer.concat(stderr).toString('utf8'), '');
  return JSON.parse(Buffer.concat(stdout).toString('utf8'));
}

function mcpClient(side, dir, conversationId, cleanup, extraEnv = {}) {
  const env = { ...process.env, AGENT_BRIDGE_HOME: dir, DSH_AGENT_BRIDGE_HOME: dir };
  delete env.CODEX_THREAD_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  if (conversationId) env.ANTIGRAVITY_CONVERSATION_ID = conversationId;
  Object.assign(env, extraEnv);
  const entry = fileURLToPath(new URL(`../${side}/server.mjs`, import.meta.url));
  const child = spawn(process.execPath, [entry], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let stderr = '';
  let id = 0;
  let stopped;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    stopped ??= new Error(`${side} MCP closed (${code ?? signal}) ${stderr}`);
    for (const settle of pending.values()) settle(stopped);
    resolve();
  }));
  child.on('error', error => { stopped = error; });
  child.stdin.on('error', error => {
    for (const settle of pending.values()) settle(error);
  });
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      pending.get(message.id)?.(null, message);
    } catch (error) {
      for (const settle of pending.values()) settle(error);
    }
  });
  cleanup.push(async () => {
    child.kill();
    await closed;
    lines.close();
  });

  function rpc(method, params = {}) {
    if (stopped) return Promise.reject(stopped);
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => settle(new Error(`${side} MCP timed out on ${method}: ${stderr}`)), 8_000);
      function settle(error, message) {
        clearTimeout(timer);
        pending.delete(requestId);
        if (error) reject(error);
        else resolve(message);
      }
      pending.set(requestId, settle);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    });
  }

  async function run(name, args = {}) {
    const { result, error } = await rpc('tools/call', { name, arguments: args });
    assert.ok(result, JSON.stringify(error));
    return result;
  }

  async function call(name, args) {
    const { isError, structuredContent } = await run(name, args);
    if (isError) throw Object.assign(new Error(structuredContent.message), { code: structuredContent.code });
    return structuredContent;
  }

  return { rpc, run, call };
}

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      return new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

async function fixture(t, { antigravityEnv, stopNoticeGraceMs, codexThreads = [],
  dshSessions = [sessions.deepseek, 'other-dsh-session'].map(id => ({ id })) } = {}) {
  const parent = resolve('work/tri-party');
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'case-'));
  const cleanup = [];
  const traffic = new EventEmitter();
  const routes = [];
  const codexMessages = [];
  const deepseekPrompts = [];
  const codexStatusRequests = [];
  const logger = { info() {}, warn() {} };
  let hub;
  let legacyHealth;
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      assert.equal(resolve(dir, '..'), parent);
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function startHub() {
    const store = createStore({ stateDir: dir, logger });
    const bridge = createBridgeServer({
      store, logger, config: { prefix, stateDir: dir, stopNoticeGraceMs, antigravityBrainDir: join(dir, 'brain') },
      ctx: { sessionController: {
        list: async () => ({ items: dshSessions }),
        async prompt(input, signal) {
          signal.throwIfAborted();
          deepseekPrompts.push(input);
          return { accepted: true };
        },
        async *follow(_input, signal) {
          yield { type: 'snapshot', cursor: 0 };
          if (!signal.aborted) await once(signal, 'abort');
        },
      } },
      codexRef: { client: {
        listThreads: async () => codexThreads,
        async send(payload) {
          codexMessages.push(payload);
          return { taskId: `fixture-codex-${codexMessages.length}` };
        },
        async status(params) {
          codexStatusRequests.push(params);
          return { taskId: params.taskId, state: 'queued', reply: { text: privateTransportReply } };
        },
      } },
    });
    let listener;
    let endpointWrite;
    const writeEndpoint = store.writeEndpoint.bind(store);
    store.writeEndpoint = data => (endpointWrite = writeEndpoint(data));
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      bridge.dispose();
      await listener?.close();
      await endpointWrite;
      await store.close();
    };
    cleanup.push(stop);
    await bridge.init();
    listener = await listen((req, res) => {
      routes.push(req.url);
      if (req.url === `${prefix}/v2/inbox`) {
        // Observe the request after the bridge consumes its body and installs the waiter.
        req.once('end', () => setImmediate(() => traffic.emit('inbox-request', res)));
      }
      if (legacyHealth && req.url === `${prefix}/health`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: legacyHealth }));
        return;
      }
      void bridge.handle(req, res);
    });
    const tools = new Map();
    registerLifecycleTools({ tools: { register: tool => tools.set(tool.name, tool) } }, bridge, { stateDir: dir });
    hub = { store, base: listener.url + prefix, stop, tools };
    await value('health');
    await endpointWrite;
  }

  async function http(route, body, authorized = true) {
    const response = await fetch(`${hub.base}/${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorized && { authorization: `Bearer ${hub.store.token()}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    return { status: response.status, ...await response.json() };
  }

  async function value(route, body) {
    const result = await http(route, body);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.value;
  }

  await startHub();
  const clients = {
    codex: mcpClient('codex', dir, undefined, cleanup),
    deepseek: { call: (name, args) => hub.tools.get(name).execute(args) },
    antigravity: mcpClient('antigravity', dir, sessions.antigravity, cleanup, antigravityEnv),
  };
  const register = (side, args = { sessionId: sessions[side] }) =>
    clients[side].call('bridge_agent', { action: 'register', ...args });
  const task = (agent, args) => clients[agent.side].call('bridge_task', { ...credentials(agent), ...args });
  const inbox = (agent, args) => clients.antigravity.call('bridge_inbox', { ...credentials(agent), ...args });

  return {
    dir, clients, http, value, register, task, inbox, routes, codexMessages, deepseekPrompts, codexStatusRequests,
    antigravityWithoutSession: () => mcpClient('antigravity', dir, undefined, cleanup),
    legacyHealth: health => { legacyHealth = health; },
    nextInboxRequest: () => once(traffic, 'inbox-request', { signal: AbortSignal.timeout(5_000) }),
    async restart() {
      await hub.stop();
      await startHub();
    },
    async callback(handler) {
      const listener = await listen(handler);
      cleanup.push(listener.close);
      return listener.url;
    },
  };
}

test('send and correct default to native DSH steer and Codex reports its configured fallback', timeout, async t => {
  const env = await fixture(t, {
    codexThreads: [{ threadId: sessions.codex, title: 'Codex actual title', cwd: 'D:\\fixtures\\CodexProject' }],
    dshSessions: [{ id: sessions.deepseek, title: 'Harness actual title', cwd: '/fixtures/HarnessProject/' }],
  });
  const cx = await env.register('codex');
  const ds = await env.register('deepseek');
  const initial = await env.task(cx, { action: 'send', recipientId: ds.id, requestId: 'default-steer', content: 'initial' });
  assert.equal(initial.deliveryMode, 'steer');
  assert.equal(env.deepseekPrompts[0].mode, 'steer');
  assert.match(env.deepseekPrompts[0].content[0].text, /来自【CodexProject · Codex actual title（Codex）】的任务：/u);

  const rest = { action: 'correct', taskId: initial.id, expectedRevision: 1, requestId: 'correction', reason: 'refined', content: 'update' };
  assert.equal((await env.task(cx, rest)).events.at(-1).deliveryMode, 'steer');
  assert.equal(env.deepseekPrompts[1].mode, 'steer');
  assert.equal((await env.task(cx, { ...rest, deliveryMode: 'steer' })).revision, 2);
  assert.equal(env.deepseekPrompts.length, 2);
  await assert.rejects(env.task(cx, { ...rest, deliveryMode: 'queue' }), { code: 'request/conflict' });
  await env.task(cx, { ...rest, requestId: 'explicit-queue', expectedRevision: 2, deliveryMode: 'queue' });
  assert.equal(env.deepseekPrompts[2].mode, 'queue');

  await env.value('v2/routing', { codexTransport: 'queue' });
  const back = await env.task(ds, { action: 'send', recipientId: cx.id, requestId: 'codex-fallback', content: 'urgent', deliveryMode: 'steer' });
  assert.equal(back.receipt.fallbackMode, 'queue');
  assert.equal(back.events.at(-1).receipt.fallbackMode, 'queue');
  assert.equal(env.codexMessages[0].delivery, 'queue');
  assert.match(env.codexMessages[0].message, /来自【HarnessProject · Harness actual title（DeepSeek Harness）】的任务：/u);
  assert.equal((await env.task(ds, { action: 'refresh', taskId: back.id })).receipt.fallbackMode, 'queue');
});

test('source heading adds the project only when it is not already present in the host title', timeout, async t => {
  const titles = ['OXAL', 'OXAL · 维护', 'OXAL - 维护', 'OXAL: 维护', 'OXAL：维护', 'OXAL Tools'];
  const conversations = titles.map((title, i) => ({ id: 'project-fixture-' + i, title, cwd: '/projects/OXAL' }));
  const env = await fixture(t, { dshSessions: conversations });
  const recipient = await env.register('codex');
  for (const [i, conversation] of conversations.entries()) {
    const owner = await env.register('deepseek', { sessionId: conversation.id });
    await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'heading-' + i, title: '检查', content: '正文', replyRequired: false, deliveryMode: 'steer' });
    const expected = i === titles.length - 1 ? 'OXAL · OXAL Tools' : conversation.title;
    assert.ok(env.codexMessages.at(-1).message.includes(`来自【${expected}（DeepSeek Harness）】的任务：`));
  }
});

test('Antigravity MCP App exposes native entries and a restricted authenticated console proxy', timeout, async t => {
  const env = await fixture(t);
  const ag = env.clients.antigravity;
  const uri = 'ui://agent-bridge/console.html';
  const title = 'Agent Bridge 控制台';
  const { result: { tools } } = await ag.rpc('tools/list');
  const consoleTool = tools.find(tool => tool.name === 'bridge_console');
  assert.equal(consoleTool._meta.ui.resourceUri, uri);
  assert.deepEqual(consoleTool._meta['com.google.antigravity/ui'].entrypoints, [
    { type: 'aux_pane', title }, { type: 'global', title },
  ]);
  assert.deepEqual(tools.find(tool => tool.name === 'bridge_console_api')._meta.ui.visibility, ['app']);
  const result = await ag.call('bridge_console', {});
  assert.equal(result.tab, '会话总览');
  assert.equal(result.tabs.length, 5);
  assert.equal(result.url, undefined);
  const { result: { resources } } = await ag.rpc('resources/list');
  assert.equal(resources.find(item => item.uri === uri).mimeType, 'text/html;profile=mcp-app');
  const { result: { contents: [view] } } = await ag.rpc('resources/read', { uri });
  assert.equal(view.mimeType, 'text/html;profile=mcp-app');
  assert.doesNotMatch(view.text, /__BRIDGE_NONCE__|<script[^>]*\bsrc\s*=/u);
  assert.match(view.text, /agentBridgeApp/u);
  const runtimeScripts = [...view.text.matchAll(/<script>([\s\S]*?)<\/script>/gu)];
  assert.equal(runtimeScripts.length, 2);
  for (const [, script] of runtimeScripts) assert.doesNotThrow(() => new Script(script));

  const proxy = (route, body) => ag.call('bridge_console_api',
    { route, ...(body !== undefined && { bodyJson: JSON.stringify(body) }) });
  for (const [route, key] of [
    ['v2/console/sessions?view=connected', 'sessions'], ['v2/routing', 'roles'], ['v2/models', 'sides'],
    ['v2/communications?offset=0&limit=10', 'tasks'], ['v2/logs', 'log'], ['v2/maintenance?period=all', 'categories'],
  ]) assert.ok(Array.isArray((await proxy(route))[key]));
  const policy = await proxy('v2/routing');
  const saved = await proxy('v2/routing', { ...policy, maxQueuedPerTarget: 4, expectedRevision: policy.revision });
  assert.equal(saved.maxQueuedPerTarget, 4);
  assert.equal((await env.value('v2/routing')).revision, saved.revision);
  await assert.rejects(proxy('v2/session/create', { side: 'codex', title: '未授权' }), { code: 'agent/authorization-required' });
  const codex = await env.register('codex');
  const recipient = await env.register('antigravity');
  const queued = await env.task(codex, { action: 'send', recipientId: recipient.id, content: '待释放',
    requestId: 'mcp-app-release' });
  const release = { taskId: queued.id, expectedRevision: queued.revision };
  await assert.rejects(proxy('v2/console/tasks/release', release), { code: 'agent/authorization-required' });
  assert.deepEqual((await proxy('v2/console/tasks/release', { ...release, userAuthorized: true })).released,
    [{ taskId: queued.id, revision: queued.revision, recipientId: recipient.id }]);
  for (const route of ['https://example.invalid/v2/routing', 'v2/routing/../agent', 'v2/task', 'v2/agent', 'v2/console/sessions?view=all&view=all']) {
    await assert.rejects(proxy(route), { code: 'console/route-not-allowed' });
  }
  const browser = await ag.run('bridge_console_api', { route: 'v2/console/access', bodyJson: '{}' });
  assert.equal(browser.structuredContent.expiresInSeconds, 60);
  assert.match(browser.structuredContent.url, /^http:\/\/127\.0\.0\.1:\d+\/agent-bridge\/ui#ticket=/u);
  assert.doesNotMatch(browser.content[0].text, /ticket=/u);
});

test('Antigravity queue admission is serialized; steer stays first and alerts all three tools until ack', timeout, async t => {
  const env = await fixture(t);
  const owner = await env.register('codex');
  const ag = await env.register('antigravity');
  const send = (id, deliveryMode) => env.task(owner, { action: 'send', recipientId: ag.id, requestId: id, content: id, deliveryMode });
  const normal = await Promise.allSettled(['one', 'two', 'three', 'four'].map(id => send(id, 'queue')));
  assert.equal(normal.filter(item => item.status === 'fulfilled').length, 3);
  const denied = normal.find(item => item.status === 'rejected');
  assert.equal(denied.reason.code, 'recipient/queue-full');
  assert.match(denied.reason.message, /3 条.*上限 3.*steer/u);

  const queuedTask = normal.find(item => item.status === 'fulfilled').value;
  const correction = { action: 'correct', taskId: queuedTask.id, expectedRevision: 1, requestId: 'queued-correction',
    reason: 'follow up', content: 'more details', deliveryMode: 'queue' };
  await assert.rejects(env.task(owner, correction), { code: 'recipient/queue-full' });
  assert.equal((await env.task(owner, { action: 'get', taskId: queuedTask.id })).revision, 1);

  const urgent = await send('urgent');
  const inbox = args => env.inbox(ag, args);
  const listed = (await inbox({ action: 'list', limit: 1 })).messages;
  assert.equal(listed[0].header.taskId, urgent.id);
  assert.equal(urgent.deliveryMode, 'steer');
  assert.equal(listed[0].priority, 'steer');
  assert.match(listed[0].rulesHint, /bridge_task\(action="send"\).*向发送方澄清.*用户明确授权.*发送方统一问用户.*10 分钟无反馈由发送方决定/u);
  assert.ok(listed[0].content.includes(listed[0].rulesHint));
  for (const [name, args] of [
    ['bridge_status', {}], ['bridge_agent', { action: 'get', agentId: owner.id }], ['bridge_task', { action: 'list', ...credentials(ag) }],
  ]) {
    const state = await env.clients.antigravity.call(name, args);
    assert.equal(state.pendingSteer.count, 1);
    assert.equal(state.unreadInbox.count, 4);
  }
  const unrelated = await env.antigravityWithoutSession().call('bridge_status');
  assert.equal(unrelated.pendingSteer, undefined);
  assert.equal(unrelated.unreadInbox, undefined);

  await env.restart();
  assert.equal((await inbox({ action: 'list', limit: 1 })).messages[0].messageId, listed[0].messageId);

  await inbox({ action: 'ack', messageId: listed[0].messageId });
  const normalOnly = await env.clients.antigravity.call('bridge_status');
  assert.equal(normalOnly.pendingSteer, undefined);
  assert.equal(normalOnly.unreadInbox.count, 3);
  await assert.rejects(send('still-full', 'queue'), { code: 'recipient/queue-full' });
  const [firstQueue] = (await inbox({ action: 'list' })).messages;
  await inbox({ action: 'ack', messageId: firstQueue.messageId });
  const retry = ['one', 'two', 'three', 'four'][normal.indexOf(denied)];
  assert.equal((await send(retry, 'queue')).state, 'queued');
});

test('Antigravity reminders count unread messages beyond one inbox page', timeout, async t => {
  const env = await fixture(t);
  const owner = await env.register('codex');
  const ag = await env.register('antigravity');
  for (let index = 0; index < 51; index++) {
    await env.task(owner, { action: 'send', recipientId: ag.id, requestId: `unread-${index}`,
      content: 'Unread message', replyRequired: false, deliveryMode: index === 0 ? 'queue' : 'steer' });
  }
  const status = await env.clients.antigravity.call('bridge_status');
  assert.equal(status.unreadInbox.count, 51);
  assert.equal(status.pendingSteer.count, 50);
  const pre = await runInboxGuard(env.dir, { conversationId: sessions.antigravity, hookEventName: 'PreInvocation' });
  assert.match(pre.injectSteps[0].systemMessage.systemMessage, /51 条未签收消息/u);
});

test('Antigravity guard injects unread metadata and bounds Stop continuation by snapshot and turn', timeout, async t => {
  const env = await fixture(t);
  const owner = await env.register('codex', { sessionId: sessions.codex, alias: '派发会话' });
  const ag = await env.register('antigravity');
  const send = (title, deliveryMode = 'queue') => env.task(owner, { action: 'send', recipientId: ag.id,
    requestId: title, title, content: '测试私有正文', replyRequired: false, deliveryMode });
  const pre = { conversationId: sessions.antigravity, hookEventName: 'PreInvocation' };
  const stop = { ...pre, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true };
  const guard = input => runInboxGuard(env.dir, input);
  assert.deepEqual(await guard(pre), {});
  const first = await send('普通消息');
  const preResult = await guard(pre);
  const prompt = preResult.injectSteps[0].systemMessage.systemMessage;
  assert.match(prompt, /1 条未签收消息/u);
  assert.match(prompt, /派发会话.*普通消息/u);
  assert.match(prompt, /bridge_inbox\(action="list"\).*bridge_inbox\(action="ack"\)/u);
  for (const secret of ['测试私有正文', ag.agentKey, owner.agentKey]) assert.ok(!prompt.includes(secret));
  assert.equal((await guard(stop)).decision, 'continue');
  const continued = { ...stop, continuationActive: true };
  assert.deepEqual(await guard(continued), {});
  const urgent = await send('收尾新到的消息', 'steer');
  assert.match((await guard(continued)).reason, /2 条未签收消息/u);
  assert.deepEqual(await guard(continued), {});
  const third = await send('第三次到达', 'steer');
  assert.deepEqual(await guard(continued), {}, 'one turn must not loop for an ongoing stream of messages');
  for (const item of [first, urgent, third]) {
    await env.inbox(ag, { action: 'ack', messageId: item.receipt.inboxMessageId });
  }
  assert.equal((await env.clients.antigravity.call('bridge_status')).unreadInbox, undefined);
  assert.deepEqual(await guard(stop), {});
});

test('Antigravity Stop prompts for a background listener only for outstanding replies', timeout, async t => {
  const env = await fixture(t, { stopNoticeGraceMs: 40 });
  const ag = await env.register('antigravity');
  const cx = await env.register('codex');
  const start = title => env.task(ag, { action: 'send', recipientId: cx.id, requestId: title, title, content: title });
  const stop = { conversationId: sessions.antigravity, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true };
  const guard = input => runInboxGuard(env.dir, input);
  const pending = await start('等待回报');
  assert.deepEqual(await guard({ ...stop, fullyIdle: false }), {});
  assert.deepEqual(await guard({ ...stop, continuationActive: true }), {});
  for (const terminationReason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS']) {
    assert.deepEqual(await guard({ ...stop, terminationReason }), {});
  }
  const pluginRoot = join(env.dir, 'test plugin');
  const waiting = await runInboxGuard(env.dir, stop, { PLUGIN_ROOT: pluginRoot });
  assert.equal(waiting.decision, 'continue');
  assert.match(waiting.reason, /1 个任务仍在等待回报/u);
  assert.ok(waiting.reason.includes(join(pluginRoot, 'watch-inbox.mjs')));
  assert.ok(waiting.reason.includes('--actor-id ' + ag.id));
  const reply = await env.task(cx, { action: 'send', recipientId: ag.id, requestId: 'linked-reply', content: '已完成',
    replyRequired: false, replyToTaskId: pending.id, replyToRevision: pending.revision });
  assert.match((await guard({ ...stop, continuationActive: true })).reason, /1 条未签收/u);
  await env.inbox(ag, { action: 'ack', messageId: reply.receipt.inboxMessageId });
  assert.deepEqual(await guard(stop), {});

  const acceptance = await start('待验收');
  await env.task(ag, { action: 'complete', taskId: acceptance.id, expectedRevision: acceptance.revision, evidence: '已核验' });
  assert.deepEqual(await guard(stop), {});
  const stalled = await start('目标已停下');
  await env.value('v2/alert', { taskId: stalled.id, errorCode: 'target/stopped' });
  const { messages } = await env.inbox(ag, { action: 'list' });
  for (const message of messages) await env.inbox(ag, { action: 'ack', messageId: message.messageId });
  assert.deepEqual(await guard(stop), {});

  const failed = await start('目标发生运行故障');
  assert.equal((await guard(stop)).decision, 'continue');
  await env.value('v2/alert', { taskId: failed.id, errorCode: 'codex/process-exit' });
  const alerts = (await env.inbox(ag, { action: 'list' })).messages;
  assert.match((await guard(stop)).reason, /未签收/u);
  for (const message of alerts) await env.inbox(ag, { action: 'ack', messageId: message.messageId });
  assert.deepEqual(await guard(stop), {}, 'a handled failure should no longer request a watcher');
});

test('Antigravity guard is silent for unrelated sessions, missing local state and an unresponsive Hub', timeout, async t => {
  const env = await fixture(t);
  await env.register('antigravity');
  const input = { hookEventName: 'PreInvocation', conversationId: 'unrelated-conversation' };
  const before = env.routes.length;
  assert.deepEqual(await runInboxGuard(env.dir, input), {});
  assert.deepEqual(env.routes.slice(before), [prefix + '/v2/inbox/route']);
  const isolated = join(env.dir, 'offline');
  await mkdir(isolated);
  assert.deepEqual(await runInboxGuard(isolated, input), {});
  assert.deepEqual(await runInboxGuard(isolated, {}), {});
  const url = await env.callback(() => {});
  await writeFile(join(isolated, 'endpoint.json'), JSON.stringify({ baseUrl: url }));
  await writeFile(join(isolated, 'token'), 'fixture-token');
  await writeFile(join(isolated, 'agent-keys.json'), JSON.stringify({ 'AG-fixture': 'fixture-key' }));
  assert.deepEqual(await runInboxGuard(isolated, input), {});
});

test('Antigravity registration resolves the conversation title and project through loopback GetConversation', timeout, async t => {
  const calls = [];
  const ls = await listen(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, csrf: req.headers['x-antigravity-csrf-token'], input: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ conversation: { id: sessions.antigravity, title: 'Actual Antigravity title', workspace: { folders: [{ uri: 'file:///D:/projects/AG%20Project' }] } } }));
  });
  t.after(ls.close);
  const env = await fixture(t, { antigravityEnv: {
    ANTIGRAVITY_LS_ADDRESS: ls.url, ANTIGRAVITY_CSRF_TOKEN: 'fixture-csrf', ANTIGRAVITY_CONVERSATION_TITLE: '',
  } });
  const ag = await env.register('antigravity');
  const cx = await env.register('codex');
  assert.equal(ag.sessionTitle, 'Actual Antigravity title');
  assert.equal(ag.projectName, 'AG Project');
  assert.deepEqual(calls, [{ url: '/jetski.product.v1.ConversationService/GetConversation', csrf: 'fixture-csrf', input: { conversationId: sessions.antigravity } }]);
  await env.task(ag, { action: 'send', recipientId: cx.id, requestId: 'title', content: 'body' });
  assert.match(env.codexMessages[0].message, /来自【AG Project · Actual Antigravity title（Antigravity）】的任务：/u);
});

test('Codex, DSH and Antigravity routing tools share one Hub policy', timeout, async t => {
  const env = await fixture(t);
  const routing = (side, args) => env.clients[side].call('bridge_routing', args);
  const initial = await routing('codex', { action: 'get' });
  const roles = [{ role: '跨端只读复核', side: 'antigravity', model: 'fixture-model', reasoningEffort: 'high', maxConcurrency: 2, notes: '' }];
  const saved = await routing('deepseek', { action: 'update', policyJson: JSON.stringify({ roles, expectedRevision: initial.revision }) });
  assert.deepEqual(await routing('antigravity', { action: 'get' }), saved);
  assert.deepEqual(await routing('codex', { action: 'get' }), saved);
  const access = await routing('antigravity', { action: 'console' });
  assert.equal(new URL(access.url).pathname, prefix + '/ui');
});

test('registration uses each side prefix, returns the key once, and forbids same-side sends', timeout, async t => {
  const env = await fixture(t);
  const otherSession = { codex: otherCodexSession, deepseek: 'other-dsh-session', antigravity: 'other-ag-session' };
  for (const [side, prefixPattern] of Object.entries(agentPrefixes)) {
    const agent = await env.register(side);
    assert.match(agent.id, prefixPattern);
    assert.equal(agent.side, side);
    assert.equal(agent.sessionId, sessions[side]);
    assert.ok(typeof agent.agentKey === 'string' && agent.agentKey.length > 0);
    const { agentKey, ...publicAgent } = agent;
    const idleAgent = { ...publicAgent, busy: false, activeTaskCount: 0, activeTask: null, unclosedCount: 0, awaitingAcceptance: 0,
      model: null, reasoningEffort: null, modelLabel: null };
    assert.deepEqual(await env.register(side), publicAgent);
    assert.deepEqual(await env.clients[side].call('bridge_agent', { action: 'get', agentId: agent.id }), idleAgent);
    const { agents } = await env.clients[side].call('bridge_agent', { action: 'list' });
    assert.deepEqual(agents.find(candidate => candidate.id === agent.id), idleAgent);
    assert.ok(!JSON.stringify(agents).includes(agentKey));

    const peer = side === 'antigravity'
      ? await env.antigravityWithoutSession().call('bridge_agent', { action: 'register', sessionId: otherSession[side] })
      : await env.register(side, { sessionId: otherSession[side] });
    assert.notEqual(peer.id, agent.id);
    await assert.rejects(env.task(agent, {
      action: 'send', recipientId: peer.id, requestId: 'same-side', content: 'Same-side task',
    }), { code: 'task/recipient' });
    assert.deepEqual((await env.task(agent, { action: 'list' })).tasks, []);
  }
});

async function taskViews(env, agent, taskId) {
  const { tasks } = await env.task(agent, { action: 'list' });
  return {
    list: tasks.find(task => task.id === taskId),
    get: await env.task(agent, { action: 'get', taskId }),
    refresh: await env.task(agent, { action: 'refresh', taskId }),
  };
}

async function assertOpenViews(env, agent, taskId, state, _secrets) {
  for (const [action, view] of Object.entries(await taskViews(env, agent, taskId))) {
    assert.ok(view, `${agent.side} ${action} includes the task`);
    assert.equal(view.state, state, `${agent.side} ${action}`);
    assert.equal(view.readPolicy, 'open-local');
    assert.equal(view.archiveAvailable, true);
    assert.ok(!JSON.stringify(view).includes(privateTransportReply), `${agent.side} ${action} leaked raw transport reply`);
  }
}

async function deliveredMessages(env, recipient, taskId) {
  if (recipient.side === 'antigravity') {
    const { messages } = await env.inbox(recipient, { action: 'list' });
    return messages.filter(message => message.header.taskId === taskId).map(message => {
      assert.equal(message.recipientId, recipient.id);
      return message;
    });
  }
  return (recipient.side === 'codex'
    ? env.codexMessages.filter(message => message.threadId === recipient.sessionId).map(message => message.message)
    : env.deepseekPrompts.filter(prompt => prompt.sessionId === recipient.sessionId).map(prompt => prompt.content[0].text)
  ).filter(content => content.includes(`[Agent Bridge ${taskId} `)).map(content => ({ content }));
}

for (const ownerSide of Object.keys(sessions)) {
  for (const recipientSide of Object.keys(sessions).filter(side => side !== ownerSide)) {
    test(`${ownerSide} to ${recipientSide} delivers one closure and protects peer content until acceptance`, timeout, async t => {
      const env = await fixture(t);
      const owner = await env.register(ownerSide);
      const recipient = await env.register(recipientSide);
      const third = await env.register(Object.keys(sessions).find(side => side !== ownerSide && side !== recipientSide));
      const title = 'private-original-title';
      const content = 'private-original-content';
      const correctedTitle = 'private-corrected-title';
      const correctedContent = 'private-corrected-content';
      const reason = 'private-correction-reason';
      const completion = 'private-owner-completion-evidence';
      const recipientEvidence = 'private-recipient-confirmation-evidence';
      const ownerEvidence = 'private-owner-confirmation-evidence';

      const send = { action: 'send', recipientId: recipient.id, requestId: 'original-send', title, content };
      const { id: taskId, revision } = await env.task(owner, send);
      assert.equal(revision, 1);
      assert.equal((await env.task(owner, send)).id, taskId);
      const correction = {
        action: 'correct', taskId, expectedRevision: 1, requestId: 'first-correction',
        title: correctedTitle, content: correctedContent, reason,
      };
      assert.equal((await env.task(owner, correction)).revision, 2);
      assert.equal((await env.task(owner, correction)).revision, 2);
      await assert.rejects(env.task(third, { action: 'get', taskId }), { code: 'task/owner' });
      assert.deepEqual((await env.task(third, { action: 'list' })).tasks, []);

      const current = { taskId, expectedRevision: 2 };
      assert.equal((await env.task(owner, { ...current, action: 'complete', evidence: completion })).state, 'awaiting_acceptance');
      const confirm = { ...current, action: 'confirm', verdict: 'accepted' };
      await assert.rejects(env.task(recipient, {
        ...confirm, expectedRevision: 1, evidence: 'stale acceptance',
      }), { code: 'task/revision-conflict' });
      assert.equal((await env.task(recipient, { ...confirm, evidence: recipientEvidence })).state, 'awaiting_acceptance');
      await assert.rejects(env.task(owner, { ...current, action: 'close' }), { code: 'task/acceptance' });
      assert.equal((await deliveredMessages(env, recipient, taskId)).length, 2);

      const ownerSecrets = [title, content, correctedTitle, correctedContent, reason, completion, ownerEvidence];
      await assertOpenViews(env, recipient, taskId, 'awaiting_acceptance', ownerSecrets);
      await assertOpenViews(env, owner, taskId, 'awaiting_acceptance', [recipientEvidence]);
      if (recipientSide === 'codex') assert.equal(env.codexStatusRequests.at(-1).metadataOnly, false);

      const acceptance = { ...confirm, evidence: ownerEvidence };
      const closed = await env.task(owner, acceptance);
      assert.equal(closed.state, 'closed');
      await env.task(owner, acceptance);
      await env.task(owner, { ...current, action: 'close' });
      const messages = await deliveredMessages(env, recipient, taskId);
      const expectedEvents = [['send', 1, true], ['correction', 2, true], ['closed', 2, false]];
      assert.equal(messages.length, expectedEvents.length);
      for (const [index, [type, eventRevision, replyRequired]] of expectedEvents.entries()) {
        const event = `${taskId}:r${eventRevision}:${type}`;
        const message = recipientSide === 'antigravity' ? messages.find(item => item.header.event === event) : messages[index];
        assert.ok(message, `Missing ${event}`);
        if (recipientSide === 'antigravity') {
          assert.deepEqual(message.header, { side: ownerSide, agentId: owner.id, taskId, revision: eventRevision, event, replyRequired });
        }
        assert.ok(message.content.includes(`[Agent Bridge ${taskId} revision=${eventRevision} event=${event} replyRequired=${replyRequired} side=${ownerSide} agentId=${owner.id}]`));
        if (type === 'send') assert.ok(message.content.includes(content));
        if (type === 'correction') assert.ok(message.content.includes(correctedContent));
        if (type === 'closed') assert.ok(!message.content.includes('replyRequired=true'));
      }
      assert.equal(closed.events.filter(event => event.type === 'closed' && event.phase === 'accepted').length, 1);

      for (const agent of [owner, recipient]) {
        for (const view of Object.values(await taskViews(env, agent, taskId))) {
          assert.equal(view.state, 'closed');
          assert.equal(view.readPolicy, 'closed-archive');
          assert.equal(view.archiveAvailable, true);
          assert.equal(view.title, correctedTitle);
          assert.equal(view.content, correctedContent);
          assert.equal(view.history[0].content, content);
          assert.equal(view.completion.evidence, completion);
          assert.equal(view.confirmations[recipient.id].evidence, recipientEvidence);
          assert.equal(view.confirmations[owner.id].evidence, ownerEvidence);
        }
      }
      if (recipientSide === 'codex') assert.equal(env.codexStatusRequests.at(-1).metadataOnly, false);
      const reopened = await env.task(owner, { ...current, action: 'reopen', reason: 'A new change is required' });
      assert.equal(reopened.revision, 3);
      assert.equal(reopened.completion, null);
      assert.deepEqual(reopened.confirmations, {});
      await assertOpenViews(env, recipient, taskId, 'draft', ownerSecrets);
      await assertOpenViews(env, owner, taskId, 'draft', [recipientEvidence]);
    });
  }
}
