import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBridgeServer, waitUntil } from '../deepseek/lib/bridge-server.mjs';
import { createCodexClient } from '../deepseek/lib/codex-client.mjs';
import { createStore } from '../deepseek/lib/store.mjs';
import { agentKeyCache } from '../deepseek/lib/agent-key-cache.mjs';
import { registerLifecycleTools } from '../deepseek/lib/lifecycle-tools.mjs';
import { startStandaloneHub } from '../hub/server.mjs';

const prefix = '/agent-bridge';
const logger = { info() {}, warn() {} };
const secret = 'fixture private peer content';
const session = { codex: '11111111-2222-4333-8444-555555555555', deepseek: 'dsh-fixture', antigravity: 'ag-fixture' };
const auth = agent => ({ actorId: agent.id, agentKey: agent.agentKey });

async function fixture(t) {
  const parent = resolve('work/standalone-hub');
  await mkdir(parent, { recursive: true });
  const stateDir = await mkdtemp(join(parent, 'case-'));
  const cleanup = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    assert.equal(resolve(stateDir, '..'), parent);
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed');
  });
  return { stateDir, cleanup };
}

function api(baseUrl, token) {
  async function http(route, body, authorization = token) {
    const res = await fetch(`${baseUrl}/${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(authorization && { authorization: `Bearer ${authorization}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    return { status: res.status, ...await res.json() };
  }
  async function call(route, body, authorization) {
    const result = await http(route, body, authorization);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
  }
  return {
    http, call,
    register: side => call('v2/agent', { action: 'register', side, sessionId: session[side] }),
    task: (agent, args) => call('v2/task', { ...auth(agent), ...args }),
    inbox: (agent, args = {}) => call('v2/inbox', { ...auth(agent), action: 'list', ...args }),
  };
}

function mockCodex() {
  const sent = [];
  return {
    sent,
    async send(message) {
      sent.push(message);
      return { taskId: `stub-codex-${sent.length}` };
    },
    async status({ taskId, metadataOnly }) {
      return { taskId, state: 'queued', ...(metadataOnly ? {} : { reply: { text: secret } }) };
    },
  };
}

async function standalone(t, client = mockCodex(), config = {}) {
  const { stateDir, cleanup } = await fixture(t);
  const hub = await startStandaloneHub({ stateDir, codexClient: client, logger, ...config });
  cleanup.push(hub.close);
  return { ...hub, ...api(hub.baseUrl, hub.store.token()), stateDir, cleanup, client };
}

test('standalone Codex and Antigravity exchange tasks and complete a bilateral closure without DSH', async t => {
  const env = await standalone(t);
  assert.deepEqual(await env.call('ping'), { protocol: 1, pid: process.pid, hubMode: 'standalone' });
  const health = await env.call('health');
  assert.equal(health.hubMode, 'standalone');
  assert.equal(health.readPolicy, 'open-local');
  assert.deepEqual(health.supportedSides, ['codex', 'deepseek', 'antigravity']);
  assert.deepEqual(health.dsh, { available: false, sessions: 0, running: 0 });
  assert.equal(health.antigravity.available, true);
  assert.equal(JSON.parse(await readFile(env.store.endpointPath, 'utf8')).baseUrl, env.baseUrl);
  await assert.rejects(startStandaloneHub({ stateDir: env.stateDir, codexClient: null, logger }), {
    code: 'bridge/already-running',
  });

  const codex = await env.register('codex');
  const antigravity = await env.register('antigravity');
  assert.match(codex.id, /^CX-/);
  assert.match(antigravity.id, /^AG-/);
  for (const [owner, recipient] of [[codex, antigravity], [antigravity, codex]]) {
    const sent = await env.task(owner, {
      action: 'send', recipientId: recipient.id, requestId: 'first-delivery',
      title: secret, content: secret,
    });
    const taskId = sent.id;
    const current = { taskId, expectedRevision: sent.revision };
    const messages = async () => recipient.side === 'codex'
      ? env.client.sent.filter(item => item.message.includes(taskId)).map(item => item.message)
      : (await env.inbox(recipient)).messages.filter(item => item.header.taskId === taskId).map(item => item.content);
    assert.equal((await messages()).length, 1);
    assert.match((await messages())[0], /replyRequired=true/);
    assert.equal((await env.task(recipient, { action: 'get', taskId })).content, secret);

    await env.task(owner, { ...current, action: 'complete', evidence: secret });
    await env.task(owner, { ...current, action: 'confirm', verdict: 'accepted', evidence: secret });
    const beforeClosure = await env.task(recipient, { action: 'get', taskId });
    assert.equal(beforeClosure.readPolicy, 'open-local');
    assert.equal(beforeClosure.state, 'awaiting_acceptance');
    const accept = { ...current, action: 'confirm', verdict: 'accepted', evidence: 'verified independently' };
    await env.task(recipient, accept);
    await env.task(recipient, accept);
    await env.task(owner, { ...current, action: 'close' });
    const closed = await env.task(recipient, { action: 'get', taskId });
    assert.equal(closed.archiveAvailable, true);
    assert.equal(closed.content, secret);
    assert.equal(closed.events.filter(event => event.type === 'closed' && event.replyRequired === false).length, 1);
    const closureMessages = owner.side === 'codex'
      ? env.client.sent.map(item => item.message)
      : (await env.inbox(owner)).messages.map(item => item.content);
    assert.equal(closureMessages.filter(item => item.includes(`${taskId}:r1:closed replyRequired=false`)).length, 1);

    const reopened = await env.task(owner, { ...current, action: 'reopen', reason: 'New input' });
    assert.equal(reopened.revision, 2);
    const relocked = await env.task(recipient, { action: 'get', taskId });
    assert.equal(relocked.readPolicy, 'open-local');
    assert.equal(relocked.state, 'draft');
  }
  await env.close();
  await assert.rejects(readFile(env.store.endpointPath), { code: 'ENOENT' });
});

function mcp(cleanup, side, stateDir) {
  const child = spawn(process.execPath, [resolve(side, 'server.mjs')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env, AGENT_BRIDGE_AUTOSTART: '1', AGENT_BRIDGE_HOME: '', CODEX_THREAD_ID: session.codex,
      ANTIGRAVITY_CONVERSATION_ID: '',
      DSH_AGENT_BRIDGE_HOME: stateDir, AGENT_BRIDGE_PORT: '0', CODEX_HOME: join(stateDir, 'mock-codex-home'),
    },
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  cleanup.push(async () => {
    child.kill();
    await exited;
  });
  return async (name, args = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    const response = await Promise.race([
      lines.next(),
      exited.then(() => assert.fail(`MCP exited calling ${name}: ${stderr}`)),
    ]);
    assert.equal(response.done, false, stderr);
    const { result, error } = JSON.parse(response.value);
    assert.ok(result, JSON.stringify(error));
    assert.equal(result.isError ?? false, false, JSON.stringify(result.structuredContent));
    return result.structuredContent;
  };
}

async function killTestDaemon(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await delay(20);
  }
  try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function stopAutoStartedHub(endpointPath, previousInstanceId) {
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    const endpoint = await readFile(endpointPath, 'utf8').then(JSON.parse).catch(() => undefined);
    if (endpoint?.hubMode === 'standalone' && endpoint.instanceId !== previousInstanceId) {
      return killTestDaemon(endpoint.pid);
    }
    await delay(40);
  }
}

test('MCP opt-in starts one standalone daemon in an empty profile and both adapters use it', { timeout: 15_000 }, async t => {
  const { stateDir, cleanup } = await fixture(t);
  const endpointPath = join(stateDir, 'endpoint.json');
  cleanup.push(() => stopAutoStartedHub(endpointPath));
  const antigravity = mcp(cleanup, 'antigravity', stateDir);
  const codex = mcp(cleanup, 'codex', stateDir);
  const [agStatus, cxStatus] = await Promise.all([antigravity('bridge_status'), codex('deepseek_status')]);
  assert.equal(agStatus.ready, true);
  assert.equal(agStatus.health.hubMode, 'standalone');
  assert.equal(agStatus.health.dsh.available, false);
  assert.equal(cxStatus.health.hubMode, 'standalone');
  const ag = await antigravity('bridge_agent', { action: 'register', sessionId: session.antigravity });
  const cx = await codex('bridge_agent', { action: 'register', sessionId: session.codex });
  assert.match(ag.id, /^AG-/);
  assert.match(cx.id, /^CX-/);
  const endpoint = JSON.parse(await readFile(endpointPath, 'utf8'));
  const token = (await readFile(endpoint.tokenPath, 'utf8')).trim();
  const agents = await api(endpoint.baseUrl, token).call('v2/agent', { action: 'list' });
  assert.deepEqual(new Set(agents.agents.map(agent => agent.id)), new Set([ag.id, cx.id]));
});

test('MCP opt-in replaces stale discovery after a refused connection', { timeout: 15_000 }, async t => {
  const env = await standalone(t);
  await env.close();
  await writeFile(env.store.endpointPath, JSON.stringify(env.endpoint));
  env.cleanup.push(() => stopAutoStartedHub(env.store.endpointPath, env.endpoint.instanceId));
  const antigravity = mcp(env.cleanup, 'antigravity', env.stateDir);
  assert.equal((await antigravity('bridge_status')).ready, true);
  const endpoint = JSON.parse(await readFile(env.store.endpointPath, 'utf8'));
  assert.notEqual(endpoint.instanceId, env.endpoint.instanceId);
  assert.notEqual(endpoint.pid, process.pid);
});

function dshFixture() {
  const frames = new EventEmitter();
  const prompts = [];
  let seq = 0;
  return {
    prompts,
    event(type, data) { frames.emit('frame', { type: 'event', event: { seq: ++seq, type, data } }); },
    ctx: { sessionController: {
      list: async () => ({ items: [{ id: session.deepseek, blank: false }] }),
      async prompt(prompt, signal) {
        signal.throwIfAborted();
        prompts.push(prompt);
        return { accepted: true };
      },
      async *follow(_address, signal) {
        const events = on(frames, 'frame', { signal });
        try {
          yield { type: 'snapshot', cursor: seq };
          for await (const [frame] of events) yield frame;
        } finally { await events.return(); }
      },
    } },
  };
}

async function embedded({ stateDir, cleanup, codex = null, stopNoticeGraceMs }) {
  const dsh = dshFixture();
  const store = createStore({ stateDir, logger });
  const bridge = createBridgeServer({ ctx: dsh.ctx, store, config: { prefix, taskTimeoutMs: 30_000, stopNoticeGraceMs }, codexRef: { client: codex }, logger });
  bridge.watchCodexClient(codex);
  await bridge.init();
  const server = createServer(bridge.handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}${prefix}`;
  let closing;
  const close = () => closing ??= (async () => {
    bridge.dispose();
    await new Promise(done => {
      server.close(done);
      server.closeAllConnections();
    });
    await bridge.lifecycle.whenIdle();
    await store.close();
  })();
  cleanup.push(close);
  return { ...dsh, ...api(baseUrl, store.token()), baseUrl, bridge, close };
}

async function alertFor(env, owner, recipient, taskId, errorCode) {
  const { messages } = await env.inbox(owner, { action: 'wait', waitMs: 3000 });
  const matching = messages.filter(item => item.header.taskId === taskId && item.header.event.includes(':alert:'));
  assert.equal(matching.length, 1);
  const [message] = matching;
  const eventId = `${taskId}:r1:alert:${errorCode}`;
  assert.deepEqual(message.header, { side: 'hub', taskId, revision: 1, event: eventId, replyRequired: false });
  assert.ok(message.content.startsWith(`[Agent Bridge ${taskId} revision=1 event=${eventId} replyRequired=false]\n`));
  assert.ok(message.content.includes(recipient.id) && message.content.includes(errorCode));
  assert.ok(!JSON.stringify(message).includes(secret));
  const view = await env.task(owner, { action: 'get', taskId });
  assert.equal(view.readPolicy, 'open-local');
  assert.equal(view.archiveAvailable, true);
  const event = view.events.find(event => event.id === eventId);
  assert.equal(event.errorCode, errorCode);
  assert.equal(event.phase, 'accepted');
  assert.equal(event.replyRequired, false);
  return message;
}

for (const failure of ['error', 'timeout', 'restart']) {
  test(`embedded DSH ${failure} pushes exactly one metadata alert and leaves the task open`, async t => {
    const fixtureState = await fixture(t);
    let env = await embedded(fixtureState);
    const owner = await env.register('antigravity');
    const recipient = await env.register('deepseek');
    if (failure === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'error-test', content: secret });
    const transportTaskId = task.receipt.transportTaskId;
    if (failure === 'timeout') {
      t.mock.timers.tick(30_000);
      t.mock.timers.reset();
    } else if (failure === 'restart') {
      await env.close();
      env = await embedded(fixtureState);
    } else {
      env.event('user/message', { content: env.prompts[0].content });
      env.event('assistant/message', { message: { content: [{ type: 'text', text: secret }] } });
      env.event('turn/end', { reason: { kind: 'error' } });
    }
    const errorCode = { error: 'dsh/turn-error', timeout: 'dsh/turn-timeout', restart: 'dsh/interrupted' }[failure];
    await alertFor(env, owner, recipient, task.id, errorCode);
    const duplicate = await env.call('v2/alert', { transportTaskId, errorCode });
    assert.deepEqual(duplicate, { notified: false, taskId: task.id, eventId: `${task.id}:r1:alert:${errorCode}`, errorCode });
    const refreshed = await env.task(owner, { action: 'refresh', taskId: task.id });
    assert.equal(refreshed.receipt.state, 'error');
    assert.equal(refreshed.receipt.reply, undefined);
    assert.equal((await env.inbox(owner)).messages.length, 1);
  });
}

test('a crashing Codex queue CLI triggers one metadata alert even before queue acceptance', async t => {
  const fixtureState = await fixture(t);
  const childArguments = [];
  const client = createCodexClient({
    codexBin: process.execPath, logDir: join(fixtureState.stateDir, 'codex-tasks'),
    spawn(_command, args, options) {
      childArguments.push(args);
      return spawn(process.execPath, ['-e', `console.error(${JSON.stringify(secret)}); process.exit(23);`], options);
    },
  });
  const hub = await startStandaloneHub({ stateDir: fixtureState.stateDir, codexClient: client, logger });
  fixtureState.cleanup.push(hub.close);
  const env = api(hub.baseUrl, hub.store.token());
  await env.call('v2/routing', { codexTransport: 'queue' });
  const owner = await env.register('antigravity');
  const recipient = await env.register('codex');
  const created = await env.task(owner, { action: 'create', recipientId: recipient.id, title: secret, content: secret });
  const failed = await env.http('v2/task', { action: 'send', ...auth(owner), taskId: created.id, expectedRevision: 1 });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'codex/queue-failed');
  assert.equal(childArguments.length, 1);
  await alertFor(env, owner, recipient, created.id, 'codex/queue-failed');
  assert.equal((await env.inbox(owner)).messages.length, 1);
});

test('a Codex run that fails after the delivery receipt alerts through the settlement callback', async t => {
  const { stateDir, cleanup } = await fixture(t);
  let child;
  let exited;
  const client = createCodexClient({
    codexBin: process.execPath, logDir: join(stateDir, 'codex-tasks'),
    spawn(_command, _args, options) {
      const event = JSON.stringify({ type: 'turn.failed', error: { message: secret } }) + '\n';
      child = spawn(process.execPath, ['-e', `
        process.on('message', () => {
          process.stdout.write(${JSON.stringify(event)});
          process.exitCode = 23;
          process.disconnect();
        });
      `], { ...options, stdio: [...options.stdio, 'ipc'] });
      exited = once(child, 'close');
      return child;
    },
  });
  const hub = await startStandaloneHub({ stateDir, codexClient: client, logger });
  cleanup.push(hub.close, async () => {
    if (child?.exitCode === null) child.kill();
    await exited;
    await client.close();
  });
  const env = api(hub.baseUrl, hub.store.token());
  const owner = await env.register('antigravity');
  const recipient = await env.register('codex');
  const sent = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'resume', content: 'fixture' });
  assert.equal(sent.state, 'queued');
  await waitUntil(() => child, 2000, 5);
  child.send('fail');
  await alertFor(env, owner, recipient, sent.id, 'codex/turn-failed');
  assert.equal((await env.inbox(owner)).messages.length, 1);
});

test('a Codex active writer falls back once, updates its receipt, then watches Desktop consumption', async t => {
  const { stateDir, cleanup } = await fixture(t);
  const sessionsDir = join(stateDir, 'fixture-sessions');
  await mkdir(sessionsDir);
  const rollout = join(sessionsDir, `rollout-2026-12-02T01-12-40-${session.codex}.jsonl`);
  const row = (type, payload) => JSON.stringify({ type, payload }) + '\n';
  await writeFile(rollout, row('session_meta', { id: session.codex, source: 'vscode', cwd: stateDir }));
  const spawns = [];
  const client = createCodexClient({
    codexBin: process.execPath, logDir: join(stateDir, 'codex-tasks'), sessionsDir,
    spawn(_command, args, options) {
      spawns.push(args);
      const code = args[0] === 'queue'
        ? 'console.log("Queued message fixture for thread")'
        : 'process.stderr.write("thread-store conflict: thread fixture already has an active writer (code -32600)");process.exitCode=1';
      return spawn(process.execPath, ['-e', code], options);
    },
  });
  const hub = await startStandaloneHub({ stateDir, codexClient: client, logger, stopNoticeGraceMs: 35 });
  cleanup.push(() => client.close(), hub.close);
  const env = api(hub.baseUrl, hub.store.token());
  const owner = await env.register('antigravity');
  const recipient = await env.register('codex');
  const send = { action: 'send', recipientId: recipient.id, requestId: 'active-writer', content: '只投递一次' };
  const first = await env.task(owner, send);
  assert.equal(first.receipt.delivery, 'resume');
  const { transportTaskId } = first.receipt;
  assert.equal((await client.wait({ taskId: transportTaskId, waitMs: 3000 })).state, 'queued');
  const get = () => env.task(owner, { action: 'get', taskId: first.id });
  await waitUntil(async () => (await get()).receipt.fallbackMode === 'queue', 2000, 10);
  for (const task of [await get(), await env.task(owner, { action: 'refresh', taskId: first.id }), await env.task(owner, send)]) {
    assert.equal(task.receipt.transportTaskId, transportTaskId);
    assert.equal(task.receipt.delivery, 'queue');
    assert.equal(task.events[0].receipt.fallbackMode, 'queue');
    assert.match(task.receipt.note, /已自动改走 queue/u);
  }
  assert.deepEqual(spawns.map(args => args[0]), ['exec', 'queue']);
  assert.equal((await env.inbox(owner, { action: 'wait', waitMs: 150 })).messages.length, 0);
  await appendFile(rollout, row('event_msg', { type: 'task_started', turn_id: 'fallback' }) +
    row('event_msg', { type: 'user_message', message: spawns[1].at(-1) }) +
    row('event_msg', { type: 'task_complete', turn_id: 'fallback' }));
  const inbox = await env.inbox(owner, { action: 'wait', waitMs: 3000 });
  assert.deepEqual(inbox.messages.map(item => item.header.event), [`${first.id}:r1:alert:target/stopped`]);
});

test('Codex writer errors are retried only when the first turn never started', async t => {
  for (const started of [false, true]) {
    const { stateDir, cleanup } = await fixture(t);
    const launches = [];
    const client = createCodexClient({ codexBin: process.execPath, logDir: join(stateDir, 'codex-tasks'),
      spawn(_command, args) {
        launches.push(args[0]);
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.kill = () => {};
        queueMicrotask(() => {
          if (args[0] === 'queue') child.stdout.write('Queued message fixture for thread');
          else {
            if (started) child.stdout.write('{"type":"turn.started"}\n');
            child.stdout.write('{"type":"error","message":"thread-store conflict"}\n');
          }
          child.emit('close', args[0] === 'queue' ? 0 : 1, null);
        });
        return child;
      },
    });
    cleanup.push(() => client.close());
    const sent = await client.send({ threadId: session.codex, message: 'isolated writer fixture', replyRequired: false });
    const result = await client.wait({ taskId: sent.taskId, waitMs: 1500 });
    assert.deepEqual(launches, started ? ['exec'] : ['exec', 'queue']);
    assert.equal(result.state, started ? 'error' : 'queued');
    assert.equal(result.fallbackMode, started ? undefined : 'queue');
  }
});

test('the DSH adapter joins the existing standalone Hub and relays errors and non-reply alerts', { timeout: 10_000 }, async t => {
  const env = await standalone(t, undefined, { stopNoticeGraceMs: 120 });
  const dsh = dshFixture();
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-tools') {
        return { url: 'data:text/javascript,export const parameterSchemaSpecToJsonSchema=x=>x;', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  let apply;
  try { ({ apply } = await import('../deepseek/index.js')); }
  finally { hook.deregister(); }

  let handler;
  let dispose;
  const tools = new Map();
  const server = createServer((req, res) => handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  env.cleanup.push(async () => {
    dispose?.();
    await new Promise(done => {
      server.close(done);
      server.closeAllConnections();
    });
  });
  const registered = new Promise(resolve => {
    const watch = (req, res) => {
      if (req.url !== `${prefix}/v2/peer/dsh`) return;
      env.server.off('request', watch);
      res.once('finish', () => resolve(res.statusCode));
    };
    env.server.on('request', watch);
  });
  apply({
    ...dsh.ctx, logger,
    effect(callback) { dispose = callback(); },
    tools: { register(tool) { tools.set(tool.name, tool); return () => {}; } },
    webServer: {
      getOrigin: () => origin,
      register(route) { handler = route.handler; return () => {}; },
    },
  }, { stateDir: env.stateDir, prefix });
  assert.equal(await registered, 200);
  assert.deepEqual((await env.call('health')).dsh, { available: true, sessions: 0, running: 0 });
  assert.equal((await env.call('sessions')).sessions[0].sessionId, session.deepseek);
  const register = tools.get('bridge_agent').execute;
  await assert.rejects(register({ action: 'register', sessionId: 'unknown' }), { code: 'agent/session-not-found' });
  const deepseek = await register({ action: 'register', sessionId: session.deepseek });
  const antigravity = await env.register('antigravity');
  const codex = await env.register('codex');

  const toDsh = await env.task(antigravity, { action: 'send', requestId: 'to-peer', recipientId: deepseek.id, content: 'peer task' });
  dsh.event('user/message', { content: dsh.prompts[0].content });
  dsh.event('turn/end', { reason: 'failed' });
  await alertFor(env, antigravity, deepseek, toDsh.id, 'dsh/turn-failed');

  const fromDsh = await tools.get('bridge_task').execute({
    ...auth(deepseek), action: 'send', recipientId: antigravity.id, requestId: 'from-peer', title: secret, content: secret,
  });
  const errorCode = 'fixture invalid\n' + secret;
  const diagnostic = { taskId: fromDsh.id, errorCode };
  const anonymous = await env.http('v2/alert', diagnostic, null);
  assert.equal(anonymous.error.code, 'auth/missing-token');
  const unauthorized = await env.http('v2/alert', { ...diagnostic, ...auth(antigravity), agentKey: 'wrong' }, null);
  assert.equal(unauthorized.error.code, 'agent/unauthorized');
  const extraBody = await env.http('v2/alert', { ...diagnostic, content: secret });
  assert.equal(extraBody.error.code, 'request/bad-request');
  const outsider = await env.call('v2/alert', { ...diagnostic, ...auth(codex) }, null);
  assert.equal(outsider.notified, false);
  assert.equal(dsh.prompts.length, 1);

  const alert = await env.call('v2/alert', { ...diagnostic, ...auth(antigravity) }, null);
  assert.equal(alert.notified, true);
  assert.equal(alert.errorCode, 'transport/error');
  assert.equal(dsh.prompts.length, 2);
  const alertText = dsh.prompts[1].content[0].text;
  assert.ok(alertText.includes(`${alert.eventId} replyRequired=false`));
  assert.ok(!alertText.includes(secret) && !alertText.includes('replyThreadId') && !alertText.includes('codex_task('));
  dsh.event('user/message', { content: dsh.prompts[1].content });
  dsh.event('turn/end', { reason: 'failed' });
  const view = await env.task(deepseek, { action: 'get', taskId: fromDsh.id });
  assert.equal(view.readPolicy, 'open-local');
  assert.equal(view.events.filter(event => event.type === 'alert').length, 1);
  assert.equal((await env.inbox(antigravity)).messages.filter(message => message.header.taskId === fromDsh.id).length, 1);

  const doneAtPeer = await env.task(antigravity, { action: 'send', requestId: 'peer-done', recipientId: deepseek.id, content: 'peer stop watch' });
  for (const message of (await env.inbox(antigravity)).messages) {
    await env.inbox(antigravity, { action: 'ack', messageId: message.messageId });
  }
  dsh.event('user/message', { content: dsh.prompts.at(-1).content, turn: 5 });
  dsh.event('turn/end', { reason: 'completed', turn: 5 });
  const watched = await env.inbox(antigravity, { action: 'wait', waitMs: 3000 });
  assert.equal(watched.messages[0].header.event, `${doneAtPeer.id}:r1:alert:target/stopped`);
  assert.equal(watched.messages[0].header.replyRequired, false);
});

test('target stopped notice notifies owner once and auto-blocks as stalled on repeat stop', async t => {
  const fixtureState = await fixture(t);
  const env = await embedded({ ...fixtureState, stopNoticeGraceMs: 180 });
  const owner = await env.register('antigravity');
  const recipient = await env.register('deepseek');
  const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'stopped-test', title: 'stop-check', content: 'work item' });
  assert.equal(task.replyRequired, true);
  assert.match(env.prompts[0].content[0].text, /【需要回复】.*bridge_task\(action="send"\)/);
  env.event('user/message', { content: env.prompts[0].content, turn: 1 });
  env.event('turn/end', { reason: { kind: 'completed' }, turn: 1 });
  assert.equal((await env.inbox(owner, { action: 'wait', waitMs: 40 })).messages.length, 0);

  const { messages } = await env.inbox(owner, { action: 'wait', waitMs: 3000 });
  const stopped = messages.find(m => m.header.event === `${task.id}:r1:alert:target/stopped`);
  assert.ok(stopped, 'expected target/stopped notice');
  assert.equal(stopped.header.replyRequired, false);
  assert.match(stopped.content, /停下提示/);

  await env.inbox(owner, { action: 'ack', messageId: stopped.messageId });
  env.event('turn/end', { reason: 'completed', turn: 1 });
  assert.equal((await env.inbox(owner, { action: 'wait', waitMs: 260 })).messages.length, 0);
  env.event('turn/start', { turn: 2 });
  env.event('turn/end', { reason: 'completed', turn: 2 });
  const second = await env.inbox(owner, { action: 'wait', waitMs: 3000 });
  assert.equal(second.messages[0].header.event, `${task.id}:r1:alert:task/stalled`);
  const blocked = await env.task(owner, { action: 'get', taskId: task.id });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.blocked.reason, 'stalled');
  const rejectedSend = await env.http('v2/task', { action: 'complete', ...auth(owner), taskId: task.id, expectedRevision: blocked.revision, evidence: 'nope' });
  assert.equal(rejectedSend.error.code, 'task/blocked');
});

test('replyRequired false renders a one-way DSH delivery and never schedules a stop notice', async t => {
  const env = await embedded({ ...await fixture(t), stopNoticeGraceMs: 60 });
  const owner = await env.register('antigravity');
  const recipient = await env.register('deepseek');
  const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'no-reply', content: 'FYI', replyRequired: false });
  assert.equal(task.replyRequired, false);
  assert.match(env.prompts[0].content[0].text, /replyRequired=false[^\n]*\n【无需回复】/);
  assert.doesNotMatch(env.prompts[0].content[0].text, /bridge_task\(action="send"\)|【需要回复】/);
  env.event('user/message', { content: env.prompts[0].content });
  env.event('turn/end', { reason: 'completed' });
  assert.equal((await env.call('v2/alert', { taskId: task.id, errorCode: 'target/stopped' })).notified, false);
  assert.equal((await env.inbox(owner, { action: 'wait', waitMs: 150 })).messages.length, 0);
  assert.equal((await env.task(owner, { action: 'get', taskId: task.id })).stoppedNotices, 0);
});

test('associated replies and acceptance cancel grace while other tasks remain independent', async t => {
  const env = await embedded({ ...await fixture(t), stopNoticeGraceMs: 350 });
  const owner = await env.register('antigravity');
  const recipient = await env.register('deepseek');
  const dispatch = async requestId => {
    const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId, content: requestId });
    await env.bridge.lifecycle.recordRuntime({ taskId: task.id, eventId: task.events[0].id, phase: 'start' });
    return task;
  };
  const structured = await dispatch('structured');
  const legacy = await dispatch('legacy');
  const accepted = await dispatch('accepted');
  const unrelated = await dispatch('unrelated');
  for (const task of [structured, legacy, accepted, unrelated]) {
    const scheduled = await env.call('v2/alert', {
      errorCode: 'target/stopped', transportTaskId: task.receipt.transportTaskId,
      eventId: task.events[0].id, signalId: 'fixture-turn',
    });
    assert.equal(scheduled.scheduled, true);
  }
  await env.task(recipient, { action: 'send', recipientId: owner.id, requestId: 'structured-reply',
    content: 'Completed.', replyRequired: false, replyToTaskId: structured.id, replyToRevision: structured.revision });
  await env.task(recipient, { action: 'send', recipientId: owner.id, requestId: 'legacy-reply',
    content: `已完成原任务 \`${legacy.id}\`（修订 1）。`, replyRequired: false });
  await env.task(owner, { action: 'complete', taskId: accepted.id, expectedRevision: 1, evidence: 'Verified independently' });

  for (const task of [structured, legacy]) {
    const view = await env.task(owner, { action: 'get', taskId: task.id });
    assert.match(view.lastRecipientReplyAt, /^\d{4}-\d\d-\d\dT/);
  }
  await delay(500);
  const notices = (await env.inbox(owner)).messages.filter(message => message.header.side === 'hub');
  assert.deepEqual(notices.map(message => message.header.event), [`${unrelated.id}:r1:alert:target/stopped`]);
});

test('Codex queue watches only its rollout after dispatch and waits for task consumption', async t => {
  const { stateDir, cleanup } = await fixture(t);
  const sessionsDir = join(stateDir, 'codex', 'sessions');
  const dateDir = join(sessionsDir, '2026', '12', '02');
  await mkdir(dateDir, { recursive: true });
  const rollout = join(dateDir, `rollout-2026-12-02T01-12-40-${session.codex}.jsonl`);
  const otherRollout = join(dateDir, 'rollout-2026-12-02T01-12-40-22222222-2222-4333-8444-555555555555.jsonl');
  const msg = (type, fields = {}) => ({ type: 'event_msg', payload: { type, ...fields } });
  const rows = (...events) => events.map(event => JSON.stringify(event) + '\n').join('');
  await writeFile(rollout, rows(msg('task_complete', { turn_id: 'old' })));
  const client = createCodexClient({
    codexBin: process.execPath, logDir: join(stateDir, 'codex-tasks'), sessionsDir,
    spawn(_command, args, options) {
      assert.equal(args[0], 'queue');
      return spawn(process.execPath, ['-e', 'console.log("Queued message queue-id for thread")'], options);
    },
  });
  cleanup.push(() => client.close());
  const hub = await startStandaloneHub({ stateDir, codexClient: client, logger, stopNoticeGraceMs: 50 });
  cleanup.push(hub.close);
  const env = api(hub.baseUrl, hub.store.token());
  await env.call('v2/routing', { codexTransport: 'queue' });
  const owner = await env.register('antigravity');
  const recipient = await env.register('codex');
  const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'queue-watch', content: '目标任务' });
  const message = `[Agent Bridge ${task.id} revision=1 event=${task.events[0].id} replyRequired=true] 目标任务`;
  await writeFile(otherRollout, rows(msg('user_message', { message }), msg('task_complete', { turn_id: 'other' })));
  await appendFile(rollout, rows(msg('task_started', { turn_id: 'unrelated' }),
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: message }] } },
    msg('task_complete', { turn_id: 'unrelated' })));
  assert.equal(await client.queueMessageConsumed(session.codex, task.events[0].id), false);
  assert.equal((await env.inbox(owner, { action: 'wait', waitMs: 400 })).messages.length, 0);
  const appended = Buffer.from(rows(msg('task_started', { turn_id: 'observed' }),
    msg('user_message', { message }), msg('task_complete', { turn_id: 'observed' }),
    { type: 'turn.completed', turn_id: 'observed' }));
  const split = appended.indexOf(Buffer.from('目标')) + 1;
  await appendFile(rollout, appended.subarray(0, split));
  await delay(280);
  await appendFile(rollout, appended.subarray(split));
  assert.equal(await client.queueMessageConsumed(session.codex, task.events[0].id), true);
  const notices = await env.inbox(owner, { action: 'wait', waitMs: 3000 });
  assert.equal(notices.messages[0].header.event, `${task.id}:r1:alert:target/stopped`);
  await env.inbox(owner, { action: 'ack', messageId: notices.messages[0].messageId });
  assert.equal((await env.inbox(owner, { action: 'wait', waitMs: 350 })).messages.length, 0);
  await appendFile(rollout, rows(msg('task_started', { turn_id: 'follow-up' }),
    { type: 'turn.failed', turn_id: 'follow-up' }));
  const stalled = await env.inbox(owner, { action: 'wait', waitMs: 3000 });
  assert.equal(stalled.messages[0].header.event, `${task.id}:r1:alert:task/stalled`);
});

test('Codex wakes Desktop by default, supports configurable queue, and always resumes exec threads', async t => {
  const { stateDir, cleanup } = await fixture(t);
  const sessionsDir = join(stateDir, 'codex', 'sessions');
  const cwd = join(stateDir, 'exec workspace');
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(cwd);
  const desktop = '22222222-2222-4333-8444-555555555555';
  for (const [id, source] of [[session.codex, 'exec'], [desktop, 'vscode']]) {
    await writeFile(join(sessionsDir, `rollout-2026-12-02T01-12-40-${id}.jsonl`),
      JSON.stringify({ type: 'session_meta', payload: { id, source, cwd } }) + '\n');
  }
  const spawns = [];
  const client = createCodexClient({
    codexBin: process.execPath, logDir: join(stateDir, 'codex-tasks'), sessionsDir, codexHome: join(stateDir, 'codex'),
    spawn(_command, args, options) {
      spawns.push({ args, cwd: options.cwd, home: options.env?.CODEX_HOME });
      const code = args[0] === 'queue' ? 'console.log("Queued message queue-id for thread")'
        : 'process.stdin.resume();process.stdin.on("end",()=>console.log(JSON.stringify({type:"turn.completed",usage:{}})))';
      return spawn(process.execPath, ['-e', code], options);
    },
  });
  cleanup.push(() => client.close());
  const hub = await startStandaloneHub({ stateDir, codexClient: client, logger, stopNoticeGraceMs: 20 });
  cleanup.push(hub.close);
  const env = api(hub.baseUrl, hub.store.token());
  const owner = await env.register('antigravity');
  const execThread = await env.register('codex');
  const desktopThread = await env.call('v2/agent', { action: 'register', side: 'codex', sessionId: desktop });
  assert.equal((await client.listThreads({ all: true, threadId: session.codex }))[0].source, 'exec');
  assert.equal((await env.call('v2/routing')).codexTransport, 'resume');
  const send = (recipient, requestId, options = {}) => env.task(owner, { action: 'send', recipientId: recipient.id, requestId, content: '投递验证', ...options });
  const defaultDesktop = await send(desktopThread, 'default-resume', { replyRequired: false });
  assert.equal(defaultDesktop.receipt.delivery, 'resume');
  assert.equal(defaultDesktop.receipt.fallbackMode, 'resume');
  assert.equal((await client.wait({ taskId: defaultDesktop.receipt.transportTaskId, waitMs: 3000 })).state, 'done');
  await env.call('v2/routing', { codexTransport: 'queue' });
  const executed = await send(execThread, 'resume-transport');
  assert.equal(executed.receipt.delivery, 'resume');
  assert.match(executed.receipt.note, /resume/u);
  assert.equal(executed.events.at(-1).receipt.delivery, 'resume');
  assert.equal(executed.receipt.fallbackMode, 'resume');
  assert.equal((await client.wait({ taskId: executed.receipt.transportTaskId, waitMs: 3000 })).state, 'done');
  assert.deepEqual(spawns[1], {
    args: ['exec', '-C', cwd, 'resume', session.codex, '--json', '--skip-git-repo-check', '-'],
    cwd, home: join(stateDir, 'codex'),
  });
  const inbox = await env.inbox(owner, { action: 'wait', waitMs: 3000 });
  assert.equal(inbox.messages[0].header.event, `${executed.id}:r1:alert:target/stopped`);
  const queued = await send(desktopThread, 'queue-transport');
  assert.equal(queued.receipt.delivery, 'queue');
  assert.equal(queued.receipt.state, 'queued');
  assert.deepEqual(spawns[2].args.slice(0, 3), ['queue', '--thread', desktop]);
});

function controlledCodex(stateDir) {
  const launches = [];
  const client = createCodexClient({
    codexBin: process.execPath, logDir: join(stateDir, 'codex-tasks'), sessionsDir: join(stateDir, 'fixture-sessions'),
    spawn(_command, args) {
      assert.equal(args[0], 'exec');
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
      const launch = { threadId: args[args.indexOf('resume') + 1], input: '' };
      child.stdin.setEncoding('utf8').on('data', chunk => { launch.input += chunk; });
      launch.event = type => child.stdout.write(JSON.stringify({ type }) + '\n');
      launch.exit = () => child.emit('close', 0, null);
      launches.push(launch);
      return child;
    },
  });
  return { client, launches };
}

test('busy Codex threads run accepted resume tasks in FIFO order and keep other threads available', async t => {
  const { stateDir, cleanup } = await fixture(t);
  const { client, launches } = controlledCodex(stateDir);
  const hub = await startStandaloneHub({ stateDir, codexClient: client, logger, maxQueuedPerTarget: 1 });
  cleanup.push(() => client.close(), hub.close);
  const env = api(hub.baseUrl, hub.store.token());
  const owner = await env.register('antigravity');
  const recipient = await env.register('codex');
  const other = await env.call('v2/agent', { action: 'register', side: 'codex', sessionId: '22222222-2222-4333-8444-555555555555' });
  const send = (id, target = recipient.id, deliveryMode) =>
    env.task(owner, { action: 'send', recipientId: target, requestId: id, content: id, replyRequired: false, deliveryMode });
  const one = await send('first-resume');
  await waitUntil(() => launches.length === 1, 2000, 5);
  launches[0].event('turn.started');
  const two = await send('second-resume', recipient.id, 'queue');
  assert.equal(two.receipt.state, 'queued');
  assert.equal(two.receipt.delivery, 'resume');
  assert.equal(two.receipt.fallbackMode, undefined);
  assert.equal((await send('second-resume', recipient.id, 'queue')).receipt.transportTaskId, two.receipt.transportTaskId);
  await assert.rejects(send('third-resume', recipient.id, 'queue'), /上限 1/u);
  const three = await send('steer-through-limit');
  assert.equal(three.deliveryMode, 'steer');
  await send('independent-resume', other.id);
  await waitUntil(() => launches.length === 2, 2000, 5);
  assert.match(launches[1].input, /independent-resume/u);

  launches[0].event('turn.completed');
  assert.equal((await client.wait({ taskId: one.receipt.transportTaskId, waitMs: 2000 })).state, 'done');
  assert.equal(launches.length, 2, 'turn end alone must not release the CLI writer');
  launches[0].exit();
  await waitUntil(() => launches.length === 3, 2000, 5);
  assert.match(launches[2].input, /second-resume/u);
  launches[2].exit();
  await waitUntil(() => launches.length === 4, 2000, 5);
  assert.match(launches[3].input, /steer-through-limit/u);
  launches[1].exit();
  launches[3].exit();
  assert.equal((await client.wait({ taskId: three.receipt.transportTaskId, waitMs: 2000 })).state, 'done');
});

test('waiting Codex resume survives Hub restart with the same receipt and runs only once', async t => {
  const { stateDir, cleanup } = await fixture(t);
  const first = controlledCodex(stateDir);
  let hub = await startStandaloneHub({ stateDir, codexClient: first.client, logger });
  cleanup.push(() => first.client.close());
  cleanup.push(hub.close);
  let env = api(hub.baseUrl, hub.store.token());
  const owner = await env.register('antigravity');
  const recipient = await env.register('codex');
  const input = { action: 'send', recipientId: recipient.id, requestId: 'start-before-restart', content: 'first', replyRequired: false };
  const running = await env.task(owner, input);
  await waitUntil(() => first.launches.length === 1, 2000, 5);
  const runningDir = join(stateDir, 'codex-tasks', running.receipt.transportTaskId);
  const runningMeta = await readFile(join(runningDir, 'meta.json'));
  const runningStatus = await readFile(join(runningDir, 'status.json'));
  const pending = { ...input, requestId: 'waiting-before-restart', content: 'restored exactly once' };
  const waiting = await env.task(owner, pending);
  assert.equal(waiting.receipt.state, 'queued');
  const restoredId = waiting.receipt.transportTaskId;
  await hub.close();
  await first.client.close();
  assert.equal(first.launches.length, 1);
  const before = await first.client.status({ taskId: running.receipt.transportTaskId });
  assert.equal(before.error.code, 'codex/interrupted');
  // Simulate the same process dying before it could persist its interruption.
  await writeFile(join(runningDir, 'meta.json'), runningMeta);
  await writeFile(join(runningDir, 'status.json'), runningStatus);

  const next = controlledCodex(stateDir);
  hub = await startStandaloneHub({ stateDir, codexClient: next.client, logger });
  cleanup.push(() => next.client.close(), hub.close);
  env = api(hub.baseUrl, hub.store.token());
  assert.equal((await next.client.status({ taskId: running.receipt.transportTaskId })).error.code, 'codex/interrupted-uncertain');
  const retried = await env.task(owner, pending);
  assert.equal(retried.id, waiting.id);
  assert.equal(retried.receipt.transportTaskId, restoredId);
  await waitUntil(() => next.launches.length === 1, 2000, 5);
  assert.match(next.launches[0].input, /restored exactly once/u);
  next.launches[0].exit();
  assert.equal((await next.client.wait({ taskId: restoredId, waitMs: 2000 })).state, 'done');
  await next.client.recoverPendingResumes();
  assert.equal(next.launches.length, 1);
});

test('Antigravity tails the environment-selected transcript and handles only tool-free DONE planner responses', async t => {
  const fixtureState = await fixture(t);
  const brainDir = join(fixtureState.stateDir, 'brain');
  const transcriptDir = join(brainDir, session.antigravity, '.system_generated', 'logs');
  await mkdir(transcriptDir, { recursive: true });
  const transcript = join(transcriptDir, 'transcript.jsonl');
  const planner = (step_index, status = 'DONE', tool_calls) => ({
    type: 'PLANNER_RESPONSE', step_index, status, tool_calls,
  });
  const rows = (...events) => events.map(event => JSON.stringify(event) + '\n').join('');
  await writeFile(transcript, rows(planner(1)));
  const envName = 'AGENT_BRIDGE_ANTIGRAVITY_BRAIN_DIR';
  const originalBrainDir = process.env[envName];
  process.env[envName] = brainDir;
  t.after(() => {
    if (originalBrainDir === undefined) delete process.env[envName];
    else process.env[envName] = originalBrainDir;
  });
  const hub = await startStandaloneHub({ stateDir: fixtureState.stateDir, codexClient: mockCodex(), logger, stopNoticeGraceMs: 60 });
  fixtureState.cleanup.push(hub.close);
  const env = api(hub.baseUrl, hub.store.token());
  const owner = await env.register('codex');
  const recipient = await env.register('antigravity');
  const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'transcript-watch', content: 'work' });
  await appendFile(transcript, rows(planner(2, 'RUNNING'), planner(3, 'DONE', [{ id: 'tool-call' }]),
    { type: 'USER_INPUT', status: 'DONE', step_index: 4 }));
  await delay(450);
  assert.equal((await env.task(owner, { action: 'get', taskId: task.id })).stoppedNotices, 0);
  await appendFile(transcript, rows(planner(5, 'DONE', []), planner(5)));
  await delay(450);
  assert.equal((await env.task(owner, { action: 'get', taskId: task.id })).stoppedNotices, 1);
  assert.equal((await env.task(owner, { action: 'get', taskId: task.id })).events.at(-1).errorCode, 'target/stopped');
  await appendFile(transcript, rows(planner(6)));
  await delay(450);
  const blocked = await env.task(owner, { action: 'get', taskId: task.id });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.events.at(-1).errorCode, 'task/stalled');
});

test('DSH tools persist agent keys across registrations and cache rotations preserve other hosts', async t => {
  const fixtureState = await fixture(t);
  const env = await embedded(fixtureState);
  const keyFile = join(fixtureState.stateDir, 'agent-keys.json');
  const installTools = () => {
    const tools = new Map();
    registerLifecycleTools({ tools: { register(tool) { tools.set(tool.name, tool.execute); } } }, env.bridge,
      { stateDir: fixtureState.stateDir });
    return tools;
  };
  const exec = { agent: { id: session.deepseek } };
  const before = installTools();
  const [dsh] = await Promise.all([
    before.get('bridge_agent')({ action: 'register' }, exec),
    agentKeyCache(fixtureState.stateDir).save('CX-fixture', 'other-host-fixture-key'),
  ]);
  const firstCache = JSON.parse(await readFile(keyFile, 'utf8'));
  assert.equal(firstCache[dsh.id], dsh.agentKey);
  assert.equal(firstCache['CX-fixture'], 'other-host-fixture-key');
  const after = installTools();
  assert.deepEqual(await after.get('bridge_task')({ action: 'list', actorId: dsh.id }, exec), { tasks: [] });
  await assert.rejects(after.get('bridge_task')({ action: 'list', actorId: dsh.id }, { agent: { id: 'other-session' } }),
    { code: 'agent/unauthorized' });
  const recovered = await after.get('bridge_agent')({ action: 'claim', recoverKey: true }, exec);
  assert.notEqual(recovered.agentKey, dsh.agentKey);
  const finalCache = JSON.parse(await readFile(keyFile, 'utf8'));
  assert.equal(finalCache[dsh.id], recovered.agentKey);
  assert.equal(finalCache['CX-fixture'], 'other-host-fixture-key');
  assert.deepEqual(await before.get('bridge_task')({ action: 'list', actorId: dsh.id }, exec), { tasks: [] });
});

test('DSH discover, list, and get expose occupancy and the latest publisher across hosts', async t => {
  const fixtureState = await fixture(t);
  const env = await embedded(fixtureState);
  const register = (side, sessionTitle) => env.call('v2/agent', {
    action: 'register', side, sessionId: session[side], sessionTitle,
  });
  const dshRoute = async () => (await env.call('v2/agent', { action: 'discover' })).sessions
    .find(route => route.side === 'deepseek' && route.sessionId === session.deepseek);
  const idle = { busy: false, activeTaskCount: 0, activeTask: null };
  const occupancy = ({ busy, activeTaskCount, activeTask }) => ({ busy, activeTaskCount, activeTask });
  assert.deepEqual(occupancy(await dshRoute()), idle);
  const target = await register('deepseek', 'Worker chat');
  const owner = await register('codex', 'First owner chat');
  const other = await register('antigravity', 'Second owner chat');
  const send = (actor, requestId, title, options) => env.task(actor, {
    action: 'send', recipientId: target.id, requestId, title, content: secret, ...options,
  });
  const get = agent => env.call('v2/agent', { action: 'get', agentId: agent.id });
  const draft = await env.task(other, { action: 'create', recipientId: target.id, content: 'draft' });
  await send(other, 'one-way-occupancy', 'One way', { replyRequired: false });
  assert.deepEqual(occupancy(await get(target)), idle);

  const first = await send(owner, 'occupy', 'Original assignment');
  const expected = {
    busy: true, activeTaskCount: 1,
    activeTask: {
      taskId: first.id, title: first.title, state: first.state, ownerId: owner.id,
      ownerDisplayName: 'First owner chat', ownerSide: 'codex', updatedAt: first.updatedAt,
    },
  };
  const tools = new Map();
  registerLifecycleTools({ tools: { register(tool) { tools.set(tool.name, tool); } } }, env.bridge,
    { stateDir: fixtureState.stateDir });
  const dshTool = tools.get('bridge_agent');
  for (const args of [{ action: 'discover' }, { action: 'list' }, { action: 'get', agentId: target.id }]) {
    const view = await dshTool.execute(args);
    const route = view.sessions?.find(route => route.agentId === target.id) ??
      view.agents?.find(route => route.id === target.id) ?? view;
    assert.deepEqual(occupancy(route), expected);
    assert.doesNotMatch(JSON.stringify(route), new RegExp(secret));
    const rendered = dshTool.output.render(args, view)[0].text;
    assert.match(rendered, /忙碌 · 1 · 由【First owner chat】占用/);
    if (args.action !== 'get') assert.match(rendered, /空闲/);
  }
  assert.deepEqual(occupancy(await dshRoute()), expected);
  assert.deepEqual(occupancy(await get(owner)), idle);

  const conflict = { action: 'send', ...auth(other), recipientId: target.id, requestId: 'competing',
    title: 'Competing assignment', content: 'new task' };
  const denied = await env.http('v2/task', conflict);
  assert.equal(denied.status, 409);
  assert.equal(denied.error.code, 'recipient/busy');
  assert.match(denied.error.message, /Worker chat.*First owner chat.*codex.*Original assignment/);
  const deniedDraft = await env.http('v2/task', { action: 'send', ...auth(other), taskId: draft.id, expectedRevision: 1 });
  assert.equal(deniedDraft.error.code, 'recipient/busy');
  assert.equal((await env.task(other, { action: 'list' })).tasks.length, 2);
  assert.equal(env.prompts.length, 2);

  const followUp = await send(owner, 'same-owner', 'Owner follow-up', { deliveryMode: 'steer' });
  const latest = await get(target);
  assert.equal(latest.activeTaskCount, 2);
  assert.equal(latest.activeTask.taskId, followUp.id);
  const correction = { action: 'correct', ...auth(owner), taskId: first.id, expectedRevision: 1,
    requestId: 'owner-correct', reason: 'Updated scope', content: 'corrected' };
  assert.equal((await env.call('v2/task', correction)).revision, 2);

  const forced = await env.call('v2/task', { ...conflict, forceBusy: true });
  assert.equal((await get(target)).activeTaskCount, 3);
  assert.equal((await env.call('v2/task', conflict)).id, forced.id);
  const competingCorrection = { ...correction, expectedRevision: 2, requestId: 'competing-correction' };
  assert.equal((await env.http('v2/task', competingCorrection)).error.code, 'recipient/busy');
  const unchanged = await env.task(owner, { action: 'get', taskId: first.id });
  assert.equal(unchanged.revision, 2);
  assert.equal(unchanged.rollbackCount, 1);
  assert.equal((await env.call('v2/task', { ...competingCorrection, forceBusy: true })).revision, 3);
});

test('concurrent owners cannot both acquire occupancy and closing, blocking, or deleting releases it', async t => {
  const env = await standalone(t);
  const target = await env.register('antigravity');
  const first = await env.register('codex');
  const second = await env.call('v2/agent', {
    action: 'register', side: 'codex', sessionId: '77777777-1111-4222-8333-aaaaaaaaaaaa', sessionTitle: 'Another Codex chat',
  });
  const dispatch = (actor, requestId) => env.http('v2/task', {
    action: 'send', ...auth(actor), recipientId: target.id, requestId, content: 'race for target',
  });
  const get = () => env.call('v2/agent', { action: 'get', agentId: target.id });
  const move = (actor, task, action, fields = {}) => env.task(actor, {
    action, taskId: task.id, expectedRevision: task.revision, ...fields,
  });
  const outcomes = await Promise.all([dispatch(first, 'first-race'), dispatch(second, 'second-race')]);
  const won = outcomes.findIndex(result => result.ok);
  assert.ok(won >= 0);
  assert.equal(outcomes[1 - won].error.code, 'recipient/busy');
  const actors = [first, second];
  const owner = actors[won];
  const other = actors[1 - won];
  const task = outcomes[won].value;
  assert.equal((await get()).activeTaskCount, 1);
  await env.inbox(target, { action: 'ack', messageId: task.receipt.inboxMessageId });
  await move(owner, task, 'complete', { evidence: 'Reviewed' });
  const { busy, activeTask, awaitingAcceptance, unclosedCount } = await get();
  assert.deepEqual({ busy, activeTask, awaitingAcceptance, unclosedCount },
    { busy: false, activeTask: null, awaitingAcceptance: 1, unclosedCount: 1 });
  const duringAcceptance = await dispatch(other, 'during-acceptance');
  assert.equal(duringAcceptance.ok, true);
  await move(other, duringAcceptance.value, 'delete');
  await move(target, task, 'confirm', { verdict: 'rejected', evidence: 'Changes needed' });
  assert.equal((await get()).activeTask, null);
  await move(owner, task, 'complete', { evidence: 'Reviewed update' });
  await move(target, task, 'confirm', { verdict: 'accepted', evidence: 'Recipient checked' });
  assert.equal((await move(owner, task, 'confirm', { verdict: 'accepted', evidence: 'Owner checked' })).state, 'closed');
  assert.equal((await get()).busy, false);

  const afterClose = await dispatch(other, 'after-acceptance');
  assert.equal(afterClose.ok, true);
  assert.equal((await move(other, afterClose.value, 'block', { reason: 'Needs manual input' })).state, 'blocked');
  assert.equal((await get()).activeTaskCount, 0);

  const afterBlock = await dispatch(owner, 'after-block');
  assert.equal(afterBlock.ok, true);
  const deleted = await move(owner, afterBlock.value, 'delete');
  assert.equal(deleted.deleted, true);
  assert.equal((await get()).activeTask, null);
  assert.equal((await dispatch(other, 'after-delete')).ok, true);
});

test('ended and replied dispatches release busy without losing unclosed counts; new revisions occupy again', async t => {
  const env = await standalone(t);
  const [target, owner] = await Promise.all([env.register('antigravity'), env.register('codex')]);
  const other = await env.call('v2/agent', { action: 'register', side: 'codex', sessionId: '77777777-2222-4222-8333-aaaaaaaaaaaa' });
  const get = () => env.call('v2/agent', { action: 'get', agentId: target.id });
  const send = (actor, requestId) => env.task(actor, { action: 'send', recipientId: target.id, requestId, content: 'actual work' });
  const initial = await send(owner, 'ended-turn');
  assert.equal((await get()).activeTaskCount, 1);
  await env.bridge.lifecycle.recordRuntime({ eventId: initial.events[0].id, taskId: initial.id, phase: 'end' });
  assert.equal((await get()).busy, false);
  assert.equal((await get()).unclosedCount, 1);
  const otherTask = await send(other, 'after-ended');
  assert.equal((await get()).activeTask.ownerId, other.id);
  await env.task(target, { action: 'send', recipientId: other.id, requestId: 'report-done', content: '已回报',
    replyRequired: false, replyToTaskId: otherTask.id, replyToRevision: otherTask.revision });
  assert.equal((await get()).busy, false);
  assert.equal((await get()).unclosedCount, 2);
  await env.task(other, { action: 'edit', taskId: otherTask.id, expectedRevision: otherTask.revision, title: '仅改标题' });
  assert.equal((await get()).busy, false);
  const corrected = await env.task(owner, { action: 'correct', taskId: initial.id, expectedRevision: initial.revision,
    requestId: 'new-turn', reason: '新输入', content: '开始新回合' });
  const view = await get();
  assert.equal(view.busy, true);
  assert.equal(view.activeTask.taskId, corrected.id);
  assert.equal(view.activeTaskCount, 1);
  assert.equal(view.unclosedCount, 2);
  await assert.rejects(send(other, 'still-running'), /忙碌/u);
});

test('failure and stopped alerts release occupancy for the current dispatch without closing the task', async t => {
  const env = await standalone(t, mockCodex(), { stopNoticeGraceMs: 0 });
  const [owner, target] = await Promise.all([env.register('codex'), env.register('antigravity')]);
  const competitor = await env.call('v2/agent', { action: 'register', side: 'codex', sessionId: '77777777-2222-4222-8333-aaaaaaaaaaaa' });
  const get = () => env.call('v2/agent', { action: 'get', agentId: target.id });
  const first = await env.task(owner, { action: 'send', recipientId: target.id, requestId: 'first', content: 'initial' });
  assert.equal((await get()).busy, true);
  await env.call('v2/alert', { taskId: first.id, errorCode: 'transport/error' });
  let view = await get();
  assert.equal(view.busy, false);
  assert.equal(view.unclosedCount, 1);

  const second = await env.task(owner, { action: 'correct', taskId: first.id, expectedRevision: first.revision,
    requestId: 'fresh-revision', reason: 'retry after failure', content: 'second dispatch' });
  assert.equal((await get()).busy, true);
  assert.equal((await env.call('v2/alert', { transportTaskId: first.receipt.transportTaskId,
    errorCode: 'transport/late-error' })).notified, false);
  assert.equal((await get()).busy, true);
  await env.call('v2/alert', { taskId: second.id, errorCode: 'target/stopped' });
  view = await get();
  assert.equal(view.busy, false);
  assert.equal(view.unclosedCount, 1);
  assert.equal((await env.task(owner, { action: 'get', taskId: second.id })).state, 'queued');
  const next = await env.task(competitor, { action: 'send', recipientId: target.id,
    requestId: 'competing after stop', content: 'target is free' });
  assert.equal((await get()).activeTask.taskId, next.id);
});

test('anti-rollback circuit breaker blocks repeated rejections/corrections and explicit block works', async t => {
  const env = await standalone(t);
  const owner = await env.register('antigravity');
  const recipient = await env.register('codex');
  const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'cb-1', title: 'circuit', content: 'v1', maxRollbacks: 2 });

  // 1st rollback via rejection
  await env.task(owner, { action: 'complete', taskId: task.id, expectedRevision: 1, evidence: 'attempt 1' });
  const r1 = await env.task(recipient, { action: 'confirm', taskId: task.id, expectedRevision: 1, verdict: 'rejected', evidence: 'fix 1' });
  assert.equal(r1.state, 'needs_changes');
  assert.equal(r1.rollbackCount, 1);

  // 2nd rollback via correction hits maxRollbacks=2 -> auto-blocks!
  const blocked = await env.task(owner, { action: 'correct', taskId: task.id, expectedRevision: 1, requestId: 'cb-corr-1', reason: 'retry 2', content: 'v2' });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.blocked.reason, 'rollback-limit');
  const { messages } = await env.inbox(owner);
  assert.ok(messages.some(m => m.header.event.endsWith(':alert:task/rollback-limit') && m.header.replyRequired === false));

  // Blocked task rejects further correct/complete until explicit reopen
  const denied = await env.http('v2/task', { action: 'complete', ...auth(owner), taskId: task.id, expectedRevision: blocked.revision, evidence: 'try' });
  assert.equal(denied.error.code, 'task/blocked');

  // Reopen resets rollbackCount and clears blocked
  const reopened = await env.task(owner, { action: 'reopen', taskId: task.id, expectedRevision: blocked.revision, reason: 'human decision' });
  assert.equal(reopened.state, 'draft');
  assert.equal(reopened.rollbackCount, 0);
  assert.equal(reopened.blocked, null);

  // Explicit block by recipient notifies owner
  const sent2 = await env.task(owner, { action: 'send', taskId: task.id, expectedRevision: reopened.revision });
  const manualBlock = await env.task(recipient, { action: 'block', taskId: task.id, expectedRevision: sent2.revision, reason: 'missing asset' });
  assert.equal(manualBlock.state, 'blocked');
  assert.equal(manualBlock.blocked.reason, 'missing asset');
});

test('recoverKey rotates lost agentKey for verified local session', async t => {
  const env = await standalone(t);
  const first = await env.register('codex');
  assert.ok(first.agentKey);
  const plainRepeat = await env.call('v2/agent', { action: 'register', side: 'codex', sessionId: first.sessionId });
  assert.equal(plainRepeat.agentKey, undefined);
  const recovered = await env.call('v2/agent', { action: 'register', side: 'codex', sessionId: first.sessionId, recoverKey: true });
  assert.equal(recovered.id, first.id);
  assert.ok(recovered.agentKey && recovered.agentKey !== first.agentKey);
  const oldKeyFail = await env.http('v2/task', { action: 'list', actorId: first.id, agentKey: first.agentKey });
  assert.equal(oldKeyFail.error.code, 'agent/unauthorized');
  const newKeyOk = await env.http('v2/task', { action: 'list', actorId: recovered.id, agentKey: recovered.agentKey });
  assert.equal(newKeyOk.ok, true);
});
