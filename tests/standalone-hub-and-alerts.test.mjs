import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBridgeServer } from '../deepseek/lib/bridge-server.mjs';
import { createCodexClient } from '../deepseek/lib/codex-client.mjs';
import { createStore } from '../deepseek/lib/store.mjs';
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

async function standalone(t, client = mockCodex()) {
  const { stateDir, cleanup } = await fixture(t);
  const hub = await startStandaloneHub({ stateDir, codexClient: client, logger });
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

async function embedded({ stateDir, cleanup, codex = null }) {
  const dsh = dshFixture();
  const store = createStore({ stateDir, logger });
  const bridge = createBridgeServer({ ctx: dsh.ctx, store, config: { prefix, taskTimeoutMs: 30_000 }, codexRef: { client: codex }, logger });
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
  const runClient = { ...client, send: input => client.send({ ...input, delivery: 'resume' }) };
  const hub = await startStandaloneHub({ stateDir, codexClient: runClient, logger });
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
  child.send('fail');
  await alertFor(env, owner, recipient, sent.id, 'codex/turn-failed');
  assert.equal((await env.inbox(owner)).messages.length, 1);
});

test('the DSH adapter joins the existing standalone Hub and relays errors and non-reply alerts', { timeout: 10_000 }, async t => {
  const env = await standalone(t);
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
});

test('target stopped notice notifies owner once and auto-blocks as stalled on repeat stop', async t => {
  const fixtureState = await fixture(t);
  const env = await embedded(fixtureState);
  const owner = await env.register('antigravity');
  const recipient = await env.register('deepseek');
  const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'stopped-test', title: 'stop-check', content: 'work item' });
  env.event('user/message', { content: env.prompts[0].content });
  env.event('turn/end', { reason: { kind: 'completed' } });

  const { messages } = await env.inbox(owner, { action: 'wait', waitMs: 3000 });
  const stopped = messages.find(m => m.header.event === `${task.id}:r1:alert:target/stopped`);
  assert.ok(stopped, 'expected target/stopped notice');
  assert.equal(stopped.header.replyRequired, false);
  assert.match(stopped.content, /停下提示/);

  const second = await env.call('v2/alert', { taskId: task.id, errorCode: 'target/stopped' });
  assert.equal(second.notified, true);
  assert.equal(second.errorCode, 'task/stalled');
  const blocked = await env.task(owner, { action: 'get', taskId: task.id });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.blocked.reason, 'stalled');
  const rejectedSend = await env.http('v2/task', { action: 'complete', ...auth(owner), taskId: task.id, expectedRevision: blocked.revision, evidence: 'nope' });
  assert.equal(rejectedSend.error.code, 'task/blocked');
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
