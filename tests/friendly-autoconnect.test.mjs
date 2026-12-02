import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createBridgeServer } from '../deepseek/lib/bridge-server.mjs';
import { createStore } from '../deepseek/lib/store.mjs';

const CODEX_THREAD = '11111111-2222-4333-8444-555555555555';
const DSH_SESSION = 'session-22222222-3333-4444-8555-666666666666';
const AG_SESSION = 'ag-conv-friendly-001';

async function createFixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'ab-friendly-'));
  const store = createStore({ stateDir, logger: { info() {}, warn() {} } });
  const injected = [];
  const codexSent = [];
  const dshSessions = [
    { sessionId: DSH_SESSION, title: '收件方示例', cwd: process.cwd(), running: false, blank: false, agentAvailable: true },
  ];
  const codexThreads = [
    { threadId: CODEX_THREAD, title: '发件方示例', cwd: process.cwd(), updatedAt: new Date().toISOString() },
  ];
  const codexClient = {
    binPath: 'mock-codex',
    async listThreads() { return codexThreads; },
    async send(params) {
      codexSent.push(params);
      return { taskId: `cx_${codexSent.length}`, threadId: params.threadId, state: 'queued', delivery: 'queue' };
    },
    async status({ taskId }) { return { taskId, threadId: CODEX_THREAD, state: 'queued' }; },
  };
  const bridge = createBridgeServer({
    ctx: {
      sessionController: {
        async list() { return { items: dshSessions }; },
        async prompt(req) { injected.push(req); return { accepted: true }; },
        follow(_p, signal) {
          return (async function* () {
            yield { type: 'snapshot', cursor: 0 };
            await new Promise(r => signal.addEventListener('abort', r, { once: true }));
          })();
        },
      },
    },
    store,
    config: { prefix: '/agent-bridge', stateDir, autoNotify: false },
    codexRef: { client: codexClient, toolRegistrationErrors: { codexTools: null, lifecycleTools: null } },
    logger: { info() {}, warn() {} },
    version: '2.0.0',
  });
  await bridge.init();
  const server = createServer(bridge.handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}/agent-bridge`;
  const token = store.token();

  t.after(async () => {
    bridge.dispose();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await store.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  async function post(route, body) {
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  }

  return { post, injected, codexSent };
}

test('displayName resolves from real session titles and discover hides message bodies', async t => {
  const { post } = await createFixture(t);

  const disc = await post('/v2/agent', { action: 'discover', side: 'antigravity' });
  assert.equal(disc.status, 200);
  const dshEntry = disc.json.value.sessions.find(s => s.side === 'deepseek');
  const cxEntry = disc.json.value.sessions.find(s => s.side === 'codex');
  assert.equal(dshEntry?.title, '收件方示例');
  assert.equal(dshEntry?.registered, false);
  assert.equal(cxEntry?.title, '发件方示例');
  assert.equal(cxEntry?.registered, false);

  const ag = await post('/v2/agent', { action: 'register', side: 'antigravity', sessionId: AG_SESSION, sessionTitle: 'AGY 联调对话' });
  assert.equal(ag.status, 200);
  assert.equal(ag.json.value.displayName, 'AGY 联调对话');
  assert.ok(ag.json.value.agentKey);
});

test('authorized connect creates unclaimed route without leaking key, allows send, and lets target claim once', async t => {
  const { post, injected } = await createFixture(t);

  // Register Antigravity sender first
  const agRes = await post('/v2/agent', { action: 'register', side: 'antigravity', sessionId: AG_SESSION, sessionTitle: 'AGY 主控台' });
  const ag = agRes.json.value;

  // Connect without userAuthorized must fail
  const denied = await post('/v2/agent', { action: 'connect', side: 'deepseek', sessionId: DSH_SESSION });
  assert.equal(denied.json.ok, false);

  // Connect with userAuthorized=true succeeds and NEVER leaks agentKey
  const connRes = await post('/v2/agent', { action: 'connect', side: 'deepseek', sessionId: DSH_SESSION, userAuthorized: true });
  assert.equal(connRes.status, 200);
  const target = connRes.json.value;
  assert.match(target.id, /^DS-/);
  assert.equal(target.displayName, '收件方示例');
  assert.equal(target.claimed, false);
  assert.equal('agentKey' in target, false);

  // Antigravity can immediately send a task to the auto-connected DSH session
  const sent = await post('/v2/task', {
    action: 'send',
    side: 'antigravity',
    actorId: ag.id,
    agentKey: ag.agentKey,
    recipientId: target.id,
    title: '自动打通测试',
    content: '验证授权自动打通并投递。',
    requestId: 'autoconnect-req-1',
  });
  assert.equal(sent.status, 200);
  assert.equal(injected.length, 1);
  const deliveredText = injected[0].content[0].text;
  assert.match(deliveredText, /AGY 主控台/);
  assert.match(deliveredText, /claim/);

  // Target DSH session claims its one-time agentKey once
  const claim1 = await post('/v2/agent', { action: 'claim', side: 'deepseek', sessionId: DSH_SESSION });
  assert.equal(claim1.status, 200);
  assert.equal(claim1.json.value.id, target.id);
  assert.equal(claim1.json.value.claimed, true);
  assert.ok(typeof claim1.json.value.agentKey === 'string' && claim1.json.value.agentKey.length > 0);

  // Second claim or register must NEVER leak agentKey again
  const claim2 = await post('/v2/agent', { action: 'claim', side: 'deepseek', sessionId: DSH_SESSION });
  assert.equal(claim2.status, 200);
  assert.equal('agentKey' in claim2.json.value, false);
});
