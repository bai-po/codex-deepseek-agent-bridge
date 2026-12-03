import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { startStandaloneHub } from '../hub/server.mjs';
import { createBridgeServer } from '../deepseek/lib/bridge-server.mjs';
import { createCodexClient } from '../deepseek/lib/codex-client.mjs';
import { createStore } from '../deepseek/lib/store.mjs';
import { agentKeyCache } from '../deepseek/lib/agent-key-cache.mjs';
import { registerConsoleLauncher } from '../deepseek/console-launcher.mjs';

const THREAD = '11111111-2222-4333-8444-555555555555';
const SECOND_THREAD = '22222222-2222-4333-8444-555555555555';
const LOG = { info() {}, warn() {} };
const PREFIX = '/agent-bridge';
const jsonl = values => values.map(value => JSON.stringify(value) + '\n').join('');
const keys = agent => ({ actorId: agent.id, agentKey: agent.agentKey });

async function fixture(t) {
  const parent = resolve('work/control-panel');
  await mkdir(parent, { recursive: true });
  const stateDir = await mkdtemp(join(parent, 'case-'));
  const teardown = [];
  t.after(async () => {
    try { for (const run of teardown.reverse()) await run(); }
    finally {
      assert.equal(resolve(stateDir, '..'), parent);
      await rm(stateDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  });
  return { stateDir, teardown };
}

function api(base, store) {
  async function raw(route, body, headers) {
    return fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', ...(headers ?? { authorization: 'Bearer ' + store.token() }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function http(route, body, headers) {
    const response = await raw(route, body, headers);
    return { status: response.status, ...await response.json() };
  }
  async function call(route, body, headers) {
    const response = await http(route, body, headers);
    assert.ok(response.ok, JSON.stringify(response.error));
    return response.value;
  }
  return { raw, http, call, base, store,
    register: (side, sessionId, fields) => call('/v2/agent', { action: 'register', side, sessionId, ...fields }),
    task: (agent, fields) => call('/v2/task', { ...keys(agent), ...fields }),
  };
}

async function standalone(f, options = {}) {
  const hub = await startStandaloneHub({ stateDir: f.stateDir, logger: LOG, codexClient: null,
    antigravityBrainDir: join(f.stateDir, 'brain'), ...options });
  f.teardown.push(hub.close);
  return { ...api(hub.baseUrl, hub.store), ...hub };
}

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: 'http://127.0.0.1:' + server.address().port, close: () =>
    new Promise(done => { server.close(done); server.closeAllConnections(); }) };
}

async function embedded(f, controller, options = {}) {
  const store = createStore({ stateDir: f.stateDir, logger: LOG });
  const bridge = createBridgeServer({ ctx: { sessionController: controller }, store,
    config: { prefix: PREFIX, antigravityBrainDir: join(f.stateDir, 'brain'), ...options.config },
    codexRef: { client: options.codex ?? null }, logger: LOG });
  await bridge.init();
  const http = await listen(bridge.handle);
  f.teardown.push(async () => {
    bridge.dispose();
    await http.close();
    await bridge.lifecycle.whenIdle();
    await store.close();
  });
  return { ...api(http.origin + PREFIX, store), bridge, server: http.server, origin: http.origin };
}

test('console uses a single-use link, an HttpOnly same-origin cookie, and authenticated APIs', async t => {
  const env = await standalone(await fixture(t));
  const page = await env.raw('/ui', undefined, {});
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await page.text();
  for (const tab of ['总览与会话', '分工配置', '沟通与工时', '运行日志', '缓存与清理']) assert.ok(html.includes(tab));
  assert.match(html, /data-view="connected" aria-pressed="true">已建立联系/);
  assert.match(html, /data-view="all" aria-pressed="false">全部扫描/);
  for (const host of ['codex', 'deepseek', 'antigravity']) assert.ok(html.includes('data-host="' + host + '"'));
  assert.match(html, /<select name="model"><\/select>/);
  assert.match(html, /<select name="reasoningEffort"><\/select>/);
  assert.match(html, /<select id="codex-transport">[\s\S]*?<option value="resume">[\s\S]*?<option value="queue">/u);
  assert.match(html, /自定义…/);
  assert.ok(!html.includes(env.store.token()) && !html.includes('__BRIDGE_NONCE__'));
  assert.equal((await env.http('/v2/communications', undefined, {})).status, 401);
  const access = await env.call('/v2/console/access', {});
  const url = new URL(access.url);
  assert.equal(url.pathname, PREFIX + '/ui');
  assert.equal(url.search, '');
  const ticket = new URLSearchParams(url.hash.slice(1)).get('ticket');
  assert.ok(ticket && ticket !== env.store.token());
  const response = await env.raw('/ui/login', { ticket }, { origin: url.origin });
  assert.equal(response.status, 200);
  const header = response.headers.get('set-cookie');
  assert.match(header, /HttpOnly; SameSite=Strict/);
  const cookie = header.split(';')[0];
  assert.equal((await env.http('/ui/login', { ticket }, { origin: url.origin })).status, 403);
  assert.equal((await env.call('/v2/routing', undefined, { cookie })).roles.length, 12);
  assert.equal((await env.http('/v2/routing', { roles: [] }, { cookie, origin: 'http://evil.example' })).status, 403);
  assert.equal((await env.http('/v2/agent', { action: 'list' }, { cookie })).status, 401);
});

test('console defaults to connected sessions and requires authorization before connecting discovered hosts', async t => {
  const f = await fixture(t);
  const agDir = join(f.stateDir, 'brain', 'unconnected-ag', '.system_generated', 'logs');
  await mkdir(agDir, { recursive: true });
  await writeFile(join(agDir, 'transcript.jsonl'), jsonl([{ type: 'USER_INPUT', content: 'fixture' }]));
  const options = {
    config: { antigravityEnvironment: {} },
    codex: { async listThreads() { return [
      { threadId: THREAD, title: '已接入 Codex' },
      { threadId: SECOND_THREAD, title: '扫描到的 Codex', cwd: 'D:/fixture/software' },
    ]; } },
  };
  const env = await embedded(f, { list: async () => ({ items: [{ id: 'operator-dsh', title: '扫描到的 DSH' }] }) }, options);
  await env.register('codex', THREAD);
  const get = path => env.call('/v2/console/sessions' + (path ?? ''));
  assert.deepEqual((await get()).sessions.map(row => row.sessionId), [THREAD]);
  const discovered = (await get('?view=all')).sessions.filter(row => !row.registered);
  assert.deepEqual(discovered.map(row => row.sessionId).sort(), [SECOND_THREAD, 'operator-dsh', 'unconnected-ag'].sort());
  const endpoint = '/v2/console/sessions/connect';
  const connect = (row, authorization) => env.http(endpoint, {
    side: row.side, sessionId: row.sessionId, userAuthorized: authorization,
  });
  assert.equal((await connect(discovered[0], false)).error.code, 'agent/authorization-required');
  assert.equal((await env.http(endpoint, { ...discovered[0], userAuthorized: true }, {})).status, 401);
  assert.equal((await get()).sessions.length, 1);
  for (const route of discovered) {
    const result = await connect(route, true);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.value.claimed, false);
    assert.equal(result.value.agentKey, undefined);
    if (route.side === 'codex') assert.equal(result.value.projectName, 'software');
  }
  assert.equal((await get()).sessions.filter(row => row.registered).length, 4);
  assert.equal((await get('?view=all')).sessions.some(row => !row.registered), false);
  assert.equal((await env.http(endpoint, { side: 'antigravity', sessionId: 'unknown', userAuthorized: true })).error.code, 'agent/session-not-found');
});

test('role policy and custom model choices persist and reject stale concurrent updates', async t => {
  const f = await fixture(t);
  const env = await standalone(f);
  const initial = await env.call('/v2/routing');
  assert.equal(initial.maxQueuedPerTarget, 3);
  assert.equal(initial.codexTransport, 'resume');
  assert.deepEqual(initial.roles.filter(role => role.side === 'codex').map(role => role.role), ['复盘与规范（Astra档）', '代码实现与推理（Sol档）', '视觉与界面复核（Terra档）', '取证与检查（Luna档）']);
  const roles = [
    { role: '只读取证与检查', side: 'codex', model: 'fixture-model', reasoningEffort: 'high', maxConcurrency: 3, notes: '局部验收' },
    { role: '只读取证与检查', side: 'deepseek', model: 'fixture-dsh', reasoningEffort: 'low', maxConcurrency: 2, notes: '' },
  ];
  const customModels = [
    { side: 'codex', model: 'fixture-model', reasoningEfforts: ['high'] },
    { side: 'deepseek', model: 'fixture-dsh', reasoningEfforts: ['low'] },
  ];
  assert.equal((await env.http('/v2/routing', { maxQueuedPerTarget: 0 })).error.code, 'routing/invalid');
  assert.equal((await env.http('/v2/routing', { codexTransport: 'invalid' })).error.code, 'routing/invalid');
  const updated = await env.call('/v2/routing', { roles, customModels, maxQueuedPerTarget: 1, codexTransport: 'queue', expectedRevision: initial.revision });
  assert.deepEqual(updated.roles, roles);
  assert.equal(updated.maxQueuedPerTarget, 1);
  assert.equal(updated.codexTransport, 'queue');
  assert.equal((await env.http('/v2/routing', { roles: [roles[0], roles[0]] })).error.code, 'routing/invalid');
  assert.equal(updated.revision, initial.revision + 1);
  assert.equal((await env.http('/v2/routing', { roles: [], expectedRevision: initial.revision })).error.code, 'routing/revision-conflict');
  assert.deepEqual(JSON.parse(await readFile(join(f.stateDir, 'routing-policy.json'), 'utf8')), updated);
  const [cx, ag] = await Promise.all([env.register('codex', THREAD), env.register('antigravity', 'queue-setting')]);
  await env.task(cx, { action: 'send', recipientId: ag.id, requestId: 'first', content: 'first', deliveryMode: 'queue' });
  const second = await env.http('/v2/task', { ...keys(cx), action: 'send', recipientId: ag.id, requestId: 'second', content: 'second', deliveryMode: 'queue' });
  assert.equal(second.error.code, 'recipient/queue-full');
  assert.match(second.error.message, /上限 1/u);
  await env.close();
  const reopened = await standalone(f);
  assert.deepEqual(await reopened.call('/v2/routing'), updated);
  const codex = (await reopened.call('/v2/models')).sides.find(row => row.side === 'codex');
  assert.deepEqual(codex.models, [{ model: 'fixture-model', reasoningEfforts: ['high'], sources: ['custom'] }]);
  const dsh = (await reopened.call('/v2/models')).sides.find(row => row.side === 'deepseek');
  assert.deepEqual(dsh.models, [{ model: 'fixture-dsh', reasoningEfforts: ['low'], sources: ['custom'] }]);
});

test('routing policies saved before codexTransport migrate to resume without changing their revision', async t => {
  const f = await fixture(t);
  const file = join(f.stateDir, 'routing-policy.json');
  const old = { roles: [], customModels: [], maxQueuedPerTarget: 5, revision: 12 };
  await writeFile(file, JSON.stringify(old));
  const env = await standalone(f);
  const migrated = { ...old, codexTransport: 'resume' };
  assert.deepEqual(await env.call('/v2/routing'), migrated);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), migrated);
  assert.equal((await env.call('/v2/routing', { maxQueuedPerTarget: 2 })).codexTransport, 'resume');
});

test('session directory merges recent Codex, DSH and Antigravity model metadata', async t => {
  const f = await fixture(t);
  const codexHome = join(f.stateDir, 'codex');
  const year = join(codexHome, 'sessions', '2026', '12', '02');
  await mkdir(year, { recursive: true });
  const sessionMeta = id => ({ type: 'session_meta', payload: { id, cwd: f.stateDir } });
  await writeFile(join(year, 'rollout-fixture-' + THREAD + '.jsonl'), jsonl([sessionMeta(THREAD),
    { type: 'turn_context', payload: { model: 'older-codex', effort: 'low' } },
    { type: 'turn_context', payload: { collaboration_mode: { settings: { model: 'fixture-codex', reasoning_effort: 'high' } } } },
    { type: 'event_msg', payload: { type: 'unrelated' } }]));
  await writeFile(join(year, 'rollout-fixture-' + SECOND_THREAD + '.jsonl'), jsonl([sessionMeta(SECOND_THREAD)]));
  await writeFile(join(codexHome, 'config.toml'), 'model = "config-model"\nmodel_reasoning_effort = "medium"\n[profiles.test]\nmodel = "wrong-profile"\n');
  await writeFile(join(codexHome, 'models_cache.json'), JSON.stringify({ identity: 'fixture-private-identity', models: [
    { slug: 'cached-codex', display_name: 'Cached model', supported_reasoning_levels: [{ effort: 'xhigh' }],
      identity: 'fixture-private-model-identity' },
  ] }));
  const ag = join(f.stateDir, 'brain', 'ag-model-fixture', '.system_generated', 'logs');
  await mkdir(ag, { recursive: true });
  await writeFile(join(ag, 'transcript.jsonl'), jsonl([
    { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'old-model' },
    { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'agy-latest' },
    { type: 'USER_INPUT', model: 'user-string-ignored' },
  ]));
  const codex = createCodexClient({ codexBin: process.execPath, codexHome, logDir: join(f.stateDir, 'codex-tasks') });
  f.teardown.push(() => codex.close());
  const env = await embedded(f, { list: async () => ({ items: [
    { id: 'dsh-model', title: 'DSH latest', projections: { values: {
      modelSelection: { next: { model: 'dsh-observed', reasoningEffort: 'high' }, lastUsed: { model: 'stale-model' } },
    } } },
    { id: 'dsh-declared' },
  ] }) }, { codex });
  const agents = [
    await env.register('codex', THREAD),
    await env.register('deepseek', 'dsh-model'),
    await env.register('antigravity', 'ag-model-fixture'),
    await env.register('deepseek', 'dsh-declared', { model: 'explicit-dsh', reasoningEffort: 'low' }),
  ];
  const labels = ['fixture-codex · high', 'dsh-observed · high', 'agy-latest', 'explicit-dsh · low'];
  const discovered = (await env.call('/v2/agent', { action: 'discover' })).sessions;
  assert.equal(discovered.find(item => item.sessionId === SECOND_THREAD).modelLabel, 'config-model · medium');
  const listed = (await env.call('/v2/agent', { action: 'list' })).agents;
  for (const [index, agent] of agents.entries()) {
    const get = await env.call('/v2/agent', { action: 'get', agentId: agent.id });
    assert.equal(get.modelLabel, labels[index]);
    assert.equal(listed.find(item => item.id === agent.id).modelLabel, labels[index]);
    assert.equal(discovered.find(item => item.agentId === agent.id).modelLabel, labels[index]);
  }
  const catalog = await env.call('/v2/models');
  assert.ok(catalog.sides.find(row => row.side === 'antigravity').models.some(row => row.model === 'agy-latest'));
  assert.deepEqual(catalog.sides.find(row => row.side === 'codex').models.find(row => row.model === 'cached-codex'), {
    model: 'cached-codex', displayName: 'Cached model', reasoningEfforts: ['xhigh'], sources: ['cache'],
  });
  assert.doesNotMatch(JSON.stringify(catalog), /fixture-private|identity/);
});

test('creating a session requires consent and invokes the selected host capability', async t => {
  const f = await fixture(t);
  const project = join(f.stateDir, 'project with spaces');
  await mkdir(project);
  const cwd = await realpath(project);
  const requests = [];
  const ls = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push({ side: 'antigravity', route: req.url, csrf: req.headers['x-antigravity-csrf-token'], body: input });
    if (input.projectId === 'project-alias' && req.url.startsWith('/jetski.')) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ conversation: { id: 'agy-created' } }));
  });
  f.teardown.push(ls.close);
  const codex = createCodexClient({ codexBin: process.execPath, codexHome: join(f.stateDir, 'codex'), logDir: join(f.stateDir, 'codex-tasks'),
    spawn(_command, args, options) {
      requests.push({ side: 'codex', args, cwd: options.cwd });
      const output = JSON.stringify({ type: 'thread.started', thread_id: THREAD }) + '\n';
      return spawn(process.execPath, ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(' + JSON.stringify(output) + '));'], options);
    },
  });
  f.teardown.push(() => codex.close());
  const controller = {
    list: async () => ({ items: [] }),
    async modelCatalog() {
      return { defaultSelection: { provider: 'fixture-provider', model: 'fixture-chosen-model' },
        groups: [{ id: 'fixture-provider', models: [{ id: 'fixture-chosen-model', reasoning: { efforts: [{ id: 'low' }] } }] }] };
    },
    async create(input) { requests.push({ side: 'deepseek', action: 'create', input }); return { sessionId: 'dsh-created' }; },
    async rename(input) { requests.push({ side: 'deepseek', action: 'rename', input }); },
    async selectModel(input) { requests.push({ side: 'deepseek', action: 'selectModel', input }); return { selected: input }; },
    async prompt(input, signal) {
      signal.throwIfAborted(); requests.push({ side: 'deepseek', action: 'prompt', input }); return { accepted: true };
    },
  };
  const env = await embedded(f, controller, { codex, config: { antigravityEnvironment: {
    ANTIGRAVITY_LS_ADDRESS: ls.origin, ANTIGRAVITY_CSRF_TOKEN: 'fixture-csrf-value',
  } } });
  const create = fields => env.call('/v2/session/create', { title: '新任务', model: 'fixture-chosen-model', prompt: '开始', userAuthorized: true, ...fields });
  assert.equal((await env.http('/v2/session/create', { side: 'codex', title: 'attempt' })).error.code, 'agent/authorization-required');
  for (const invalid of ['relative/path', join(project, 'missing'), join(f.stateDir, 'token')]) {
    const result = await env.http('/v2/session/create', { side: 'codex', title: 'attempt', cwd: invalid, userAuthorized: true });
    assert.equal(result.error.code, 'session/invalid-cwd');
  }
  assert.equal((await env.http('/v2/session/create', { side: 'antigravity', title: 'attempt', cwd, userAuthorized: true })).status, 400);
  assert.equal(requests.length, 0);
  const cx = await create({ side: 'codex', reasoningEffort: 'high', cwd: project });
  assert.equal(cx.sessionId, THREAD);
  assert.equal(cx.claimed, false);
  assert.equal(cx.projectName, 'project with spaces');
  assert.deepEqual(requests[0].args.slice(0, 3), ['exec', '-C', cwd]);
  assert.equal(requests[0].cwd, cwd);
  assert.ok(requests[0].args.includes('--model=fixture-chosen-model') && requests[0].args.includes('model_reasoning_effort="high"'));
  const ds = await create({ side: 'deepseek', reasoningEffort: 'low', cwd: project });
  assert.equal(ds.sessionId, 'dsh-created');
  assert.equal(ds.model, 'fixture-chosen-model');
  assert.deepEqual(requests.slice(1, 5).map(item => item.action), ['create', 'rename', 'selectModel', 'prompt']);
  assert.deepEqual(requests[1].input, { cwd });
  assert.deepEqual(requests[2].input, { sessionId: ds.sessionId, title: '新任务' });
  assert.deepEqual(requests[3].input, { sessionId: ds.sessionId, provider: 'fixture-provider', model: 'fixture-chosen-model', reasoningEffort: 'low' });
  assert.deepEqual(requests[4].input.content, [{ type: 'text', text: '开始' }]);
  const catalog = (await env.call('/v2/models')).sides.find(item => item.side === 'deepseek');
  assert.deepEqual(catalog.models[0].providers, ['fixture-provider']);
  const ag = await create({ side: 'antigravity', projectId: 'project-test' });
  assert.equal(ag.sessionId, 'agy-created');
  assert.equal(ag.agentKey, undefined);
  assert.deepEqual(requests[5], {
    side: 'antigravity', route: '/jetski.product.v1.ConversationService/CreateConversation', csrf: 'fixture-csrf-value',
    body: { title: '新任务', model: 'fixture-chosen-model', projectId: 'project-test', prompt: '开始' },
  });
  await create({ side: 'antigravity', projectId: 'project-alias' });
  assert.deepEqual(requests.slice(6, 8).map(item => item.route), [
    '/jetski.product.v1.ConversationService/CreateConversation', '/product.v1.ConversationService/CreateConversation',
  ]);
  controller.create = async () => ({ sessionId: 'dsh-partial' });
  controller.selectModel = async () => { throw new Error('fixture rejection'); };
  const partial = await create({ side: 'deepseek' });
  assert.equal(partial.sessionId, 'dsh-partial');
  assert.equal(partial.model, undefined);
  assert.match(partial.warnings[0], /所选模型未生效/);
  assert.equal(requests.filter(item => item.action === 'prompt').length, 1);
  delete controller.create;
  assert.equal((await env.http('/v2/session/create', { side: 'deepseek', title: 'test', userAuthorized: true })).error.code,
    'dsh/session-create-unavailable');
});

test('DSH registers its left sidebar and full console, with an authenticated and allowlisted Hub proxy', async t => {
  const f = await fixture(t);
  const hub = await standalone(f);
  const routes = new Map();
  const context = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    connection: { authorizeIndex(request) { return request.headers.get('cookie') === 'fixture=authenticated'; } },
  };
  const proxyPrefix = '/agent-bridge-console/api';
  const host = await listen((req, res) => void routes.get(proxyPrefix).handler(req, res));
  const dispose = registerConsoleLauncher(context, { stateDir: f.stateDir, token: hub.store.token, getOrigin: () => host.origin });
  f.teardown.push(host.close, dispose);
  const registered = routes.get('/agent-bridge-console/access');
  const request = (headers, query = '') => new Request(hub.baseUrl + registered.path + query, { headers });
  const marker = { 'x-agent-bridge-console': '1' };
  assert.equal((await registered.resource(request({ cookie: 'fixture=authenticated' }))).status, 403);
  assert.equal((await registered.resource(request(marker))).status, 401);
  assert.equal((await registered.resource(request(marker, '?token=unused'))).status, 403);
  assert.equal((await registered.resource(request(marker), { principal: { kind: 'guest' } })).status, 401);
  const response = await registered.resource(request({ ...marker, cookie: 'fixture=authenticated' }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const link = await response.json();
  assert.equal(link.expiresInSeconds, 60);
  assert.ok(!link.url.includes(hub.store.token()));
  const url = new URL(link.url);
  const ticket = new URLSearchParams(url.hash.slice(1)).get('ticket');
  assert.equal((await hub.http('/ui/login', { ticket }, { origin: url.origin })).status, 200);
  assert.equal((await hub.http('/ui/login', { ticket }, { origin: url.origin })).status, 403);

  const dshHeaders = { ...marker, cookie: 'fixture=authenticated' };
  const proxy = async (route, { body, headers = dshHeaders, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const response = await fetch(host.origin + proxyPrefix + '/' + route, { method, headers: {
      ...headers, ...(body !== undefined && { 'content-type': 'application/json' }),
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.text();
    assert.ok(!data.includes(hub.store.token()));
    return { status: response.status, ...JSON.parse(data) };
  };
  assert.equal((await proxy('v2/routing', { headers: marker })).status, 401);
  assert.equal((await proxy('v2/routing', { headers: { cookie: dshHeaders.cookie } })).status, 403);
  assert.equal((await proxy('v2/routing', { headers: { ...dshHeaders, origin: 'http://example.invalid' } })).status, 403);
  for (const path of ['v2/agent', 'v2/task', 'ui/login', 'v2/routing?token=ignored', 'v2/console/sessions?view=all&view=all']) {
    assert.equal((await proxy(path)).status, 404);
  }
  for (const path of ['v2/console/sessions?view=connected', 'v2/routing', 'v2/models', 'v2/communications?limit=5', 'v2/logs', 'v2/maintenance?period=all']) {
    assert.equal((await proxy(path)).status, 200);
  }
  assert.equal((await proxy('v2/routing', { body: { codexTransport: 'queue' } })).value.codexTransport, 'queue');
  assert.equal((await hub.call('/v2/routing')).codexTransport, 'queue');
  assert.equal((await proxy('v2/session/create', { body: { side: 'codex', title: 'approval gate' } })).error.code, 'agent/authorization-required');
  assert.equal((await proxy('v2/console/sessions/connect', { body: { side: 'codex', sessionId: THREAD } })).error.code, 'agent/authorization-required');
  const releaseRoute = 'v2/console/tasks/release';
  assert.equal((await proxy(releaseRoute, { body: { agentId: 'AG-NOT-REGISTERED' }, headers: marker })).status, 401);
  assert.equal((await proxy(releaseRoute, { body: { agentId: 'AG-NOT-REGISTERED' } })).error.code, 'agent/authorization-required');
  assert.equal((await proxy(releaseRoute, { body: { agentId: 'AG-NOT-REGISTERED', userAuthorized: true } })).error.code, 'agent/not-found');
  assert.equal((await proxy('v2/console/access', { body: {} })).value.expiresInSeconds, 60);

  const manifest = JSON.parse(await readFile(new URL('../deepseek/package.json', import.meta.url)));
  const bundle = await readFile(new URL(manifest.exports['./client'], new URL('../deepseek/', import.meta.url)), 'utf8');
  assert.match(bundle, /attachShadow/);
  assert.match(bundle, /v2\/console\/tasks\/release/u);
  assert.doesNotMatch(bundle, /<iframe|webview/u);
  let client;
  runInNewContext(bundle,
    { window: { __ModuleLoader__: { load(module) {
      assert.equal(module.id, manifest.name);
      client = module.factory(specifier => { assert.equal(specifier, 'react'); return {}; });
    } } } });
  let definition;
  const slots = new Map();
  const scope = {
    sidebarRightTabs: { register(value) { definition = value; } },
    slots: { inject(_name, callback) { callback(); }, register(value, component) { slots.set(value.name, { ...value, component }); } },
    effect(callback) { callback(); },
    inject(_services, callback) { callback(scope); },
  };
  client.apply(scope);
  assert.equal(definition.guide[0].title(), 'Agent Bridge 控制台');
  assert.equal(slots.get('sidebar.panellist').id, slots.get('main').key);
  assert.equal(slots.get('sidebar.panellist').label(), 'Agent Bridge 控制台');
  assert.equal(typeof slots.get('main').component, 'function');
  assert.equal(slots.get('sidebar.right.pane.tab').key, definition.id);
});

test('console release requires authorization, archives selected work and leaves running tasks alone in bulk', async t => {
  const env = await standalone(await fixture(t));
  const owner = await env.register('codex', THREAD, { alias: '发布方' });
  const target = await env.register('antigravity', 'agy-release-target');
  const otherTarget = await env.register('antigravity', 'agy-release-other');
  const send = (recipientId, requestId) => env.task(owner, { action: 'send', recipientId, requestId, content: '私有任务正文' });
  const active = await send(target.id, 'active');
  const ended = await send(target.id, 'ended');
  const acceptance = await send(target.id, 'awaiting-acceptance');
  const other = await send(otherTarget.id, 'other-session');
  for (const task of [ended, other]) {
    await env.bridge.lifecycle.recordRuntime({ taskId: task.id, eventId: task.events[0].id, phase: 'end' });
  }
  await env.task(owner, { action: 'complete', taskId: acceptance.id, expectedRevision: 1, evidence: '待验收证据' });
  const route = '/v2/console/tasks/release';
  const single = { taskId: active.id, expectedRevision: active.revision, userAuthorized: true };
  const bulk = { agentId: target.id, userAuthorized: true };
  assert.equal((await env.http(route, single, {})).status, 401);
  assert.equal((await env.http(route, { ...single, userAuthorized: false })).status, 403);
  assert.equal((await env.http(route, { ...single, agentId: target.id })).status, 400);
  assert.equal((await env.http(route, { ...single, expectedRevision: 2 })).error.code, 'task/revision-conflict');
  const origin = new URL(env.base).origin;
  const cookie = (await env.raw('/ui/login', { proof: env.store.token() }, { origin }))
    .headers.get('set-cookie').split(';')[0];
  assert.equal((await env.http(route, bulk, { cookie, origin: 'http://other.invalid' })).status, 403);
  const session = async () => (await env.call('/v2/console/sessions')).sessions.find(row => row.agentId === target.id);
  assert.equal((await session()).releasableTaskCount, 2);
  const batch = await env.call(route, bulk, { cookie, origin });
  assert.deepEqual(batch.released.map(task => task.taskId), [ended.id, acceptance.id]);
  assert.equal((await session()).activeTask.taskId, active.id);
  assert.equal((await session()).unclosedCount, 1);
  assert.equal((await env.task(owner, { action: 'get', taskId: other.id })).state, 'queued');
  assert.equal((await env.call(route, single)).released[0].taskId, active.id);
  assert.deepEqual(await env.call(route, single), { released: [] });

  const view = await session();
  assert.equal(view.busy, false);
  assert.equal(view.unclosedCount, 0);
  const tasks = (await env.call('/v2/communications')).tasks;
  const archived = tasks.find(row => row.id === acceptance.id);
  assert.equal(archived.state, 'released');
  assert.equal(archived.releaseAvailable, false);
  assert.equal(archived.readPolicy, 'open-local');
  assert.equal(archived.completion.evidence, '待验收证据');
  assert.equal(archived.events.at(-1).type, 'released');
  assert.equal((await env.call('/v2/inbox', { action: 'list', ...keys(target) })).messages.length, 3);
  assert.equal((await env.http('/v2/task', { action: 'confirm', taskId: archived.id, expectedRevision: 1,
    ...keys(target), evidence: '迟到的确认', verdict: 'accepted' })).error.code, 'task/released');

  const { audit } = await env.call('/v2/logs');
  assert.equal(audit.filter(item => item.direction === 'task-release' && item.stateLabel === '已释放').length, 3);
  const rawAudit = await readFile(env.store.auditPath, 'utf8');
  for (const secret of [env.store.token(), owner.agentKey, '私有任务正文', '待验收证据']) {
    assert.ok(!rawAudit.includes(secret));
  }
  const reopened = await env.task(owner, { action: 'reopen', taskId: active.id, expectedRevision: 1, reason: '重新开始' });
  assert.equal(reopened.state, 'draft');
  assert.equal(reopened.revision, 2);
});

test('communications restore revision content, evidence and measured timing while audit rejects secrets', async t => {
  const f = await fixture(t);
  const events = new EventEmitter();
  let prompt;
  let seq = 0;
  const env = await embedded(f, { list: async () => ({ items: [{ id: 'dsh-worker' }] }),
    async prompt(input) { prompt = input.content; return { accepted: true }; },
    async *follow(_args, signal) {
      const stream = on(events, 'frame', { signal });
      yield { type: 'snapshot', cursor: seq };
      for await (const [frame] of stream) yield frame;
    },
  }, { config: { stopNoticeGraceMs: 45 } });
  const [owner, recipient] = await Promise.all([env.register('antigravity', 'owner'), env.register('deepseek', 'dsh-worker')]);
  const task = await env.task(owner, { action: 'send', recipientId: recipient.id, requestId: 'measured', content: '旧正文' });
  const emit = (type, data) => events.emit('frame', { type: 'event', event: { seq: ++seq, type, data } });
  emit('user/message', { content: prompt, turn: 1 });
  await delay(20);
  emit('turn/end', { reason: 'completed', turn: 1 });
  const [notification] = (await env.call('/v2/inbox', { ...keys(owner), action: 'wait', waitMs: 1000 })).messages;
  assert.match(notification.header.event, /target\/stopped/);
  await env.task(owner, { action: 'complete', taskId: task.id, expectedRevision: 1, evidence: '初次验收' });
  await env.task(recipient, { action: 'confirm', taskId: task.id, expectedRevision: 1, verdict: 'rejected', evidence: '补证据' });
  await env.task(owner, { action: 'correct', taskId: task.id, expectedRevision: 1, reason: '增加覆盖', requestId: 'corr', content: '新正文' });
  const aggregate = await env.call('/v2/communications');
  const shown = aggregate.tasks.find(row => row.id === task.id);
  assert.equal(shown.content, '新正文');
  assert.equal(shown.history[0].content, '旧正文');
  assert.equal(shown.history[0].completion.evidence, '初次验收');
  assert.equal(shown.history[0].replyRequired, true);
  assert.ok(shown.metrics.queueMs >= 0 && shown.metrics.workMs > 0);
  assert.deepEqual([shown.metrics.stopCount, shown.metrics.rollbackCount], [1, 2]);
  assert.equal(aggregate.sessions.find(row => row.agentId === recipient.id).workMs, shown.metrics.workMs);
  await env.task(recipient, { action: 'send', recipientId: owner.id, requestId: 'reply', replyRequired: false,
    replyToTaskId: task.id, replyToRevision: 2, content: '回报内容' });
  const conversation = (await env.call('/v2/communications')).tasks.find(row => row.id === task.id);
  assert.equal(conversation.replies[0].content, '回报内容');
  assert.equal(conversation.replies[0].replyRequired, false);
  await agentKeyCache(f.stateDir).save(recipient.id, 'fixture-key-detect');
  await env.store.audit({ direction: 'antigravity->dsh', taskId: task.id, state: 'done', token: env.store.token(),
    agentKey: 'fixture-key-detect', errorCode: 'fixture-key-detect', sessionId: env.store.token() });
  const logs = await env.call('/v2/logs');
  const serialized = JSON.stringify(logs);
  assert.ok(!serialized.includes(env.store.token()) && !serialized.includes('fixture-key-detect') &&
    !serialized.includes('agentKey') && !serialized.includes('"token"'));
  assert.ok(logs.alerts.some(entry => entry.errorCode === 'target/stopped'));
});

test('logs show task and session names with Chinese stages and failure context, without private payloads', async t => {
  const f = await fixture(t);
  const transportId = 'cx_fixture_1111111111';
  const env = await standalone(f, { maxQueuedPerTarget: 1, codexClient: {
    async send() { return { taskId: transportId, state: 'queued', delivery: 'resume' }; },
    async status() { return { state: 'queued' }; },
  } });
  const [owner, competitor, recipient] = await Promise.all([
    env.register('codex', THREAD, { sessionTitle: '项目发起会话' }),
    env.register('codex', SECOND_THREAD, { sessionTitle: '复核会话' }),
    env.register('antigravity', 'known-session', { sessionTitle: '桌面接收会话' }),
  ]);
  const body = '不应出现在日志的正文';
  const reason = '不应出现在日志的原始受阻原因';
  const send = { action: 'send', recipientId: recipient.id, deliveryMode: 'queue', content: body, title: '校验控制台面板' };
  const task = await env.task(owner, { ...send, requestId: 'first' });
  for (const [actor, requestId, code] of [[competitor, 'busy', 'recipient/busy'], [owner, 'full', 'recipient/queue-full']]) {
    assert.equal((await env.http('/v2/task', { ...send, ...keys(actor), requestId })).error.code, code);
  }
  const blockedTask = await env.task(recipient, { action: 'block', expectedRevision: 1, taskId: task.id, reason });
  const outgoing = await env.task(recipient, { ...send, recipientId: owner.id, requestId: 'process-exit', title: '后台回合诊断' });
  await env.bridge.lifecycle.reportFailure({ transportTaskId: transportId, errorCode: 'codex/process-exit' });
  await env.store.audit({ direction: 'antigravity->codex', sessionId: owner.sessionId, taskId: transportId,
    state: 'error', errorCode: 'codex/process-exit', reason, summary: body, message: 'raw stderr', token: env.store.token() });
  await env.store.audit({ direction: 'session-create', side: 'antigravity', state: 'created', sessionId: recipient.sessionId });

  const key = 'fixture-log-key-should-stay-private';
  await agentKeyCache(f.stateDir).save(competitor.id, key);
  const secret = await env.task(competitor, { ...send, title: '调试 ' + key, requestId: 'redacted',
    replyRequired: false, deliveryMode: 'steer' });
  await env.store.audit({ direction: 'task-dispatch', taskId: secret.id, state: 'queued', note: reason });
  const secretSession = await env.register('antigravity', 'label-check', { sessionTitle: '调试 ' + env.store.token() });
  await env.store.audit({ direction: 'session-create', side: 'antigravity', state: 'created', sessionId: secretSession.sessionId });
  const missingTaskId = 'AB-ac1dc64a-29ab-4d29-9584-77e989091f5f';
  await env.store.audit({ direction: 'task-dispatch', state: 'failed', taskId: missingTaskId, actorId: 'CX-MISSING', errorCode: 'recipient/busy' });
  await env.store.audit({ direction: 'task-dispatch', state: 'done', taskId: task.id, actorId: owner.id });

  const { audit, log, alerts } = await env.call('/v2/logs');
  assert.deepEqual(audit, log);
  const blocked = alerts.find(item => item.errorCode === 'task/blocked');
  assert.deepEqual([blocked.taskTitle, blocked.ownerDisplayName, blocked.recipientDisplayName, blocked.taskId],
    ['校验控制台面板', '项目发起会话', '桌面接收会话', task.id]);
  assert.equal(blocked.actorDisplayName, '桌面接收会话');
  assert.equal(blocked.eventLabel, '任务告警');
  assert.equal(blocked.errorDescription, '任务受阻');
  assert.equal(blocked.stateLabel, '已接收');
  assert.match(blocked.reasonSummary, /等待复核/u);
  const failure = log.find(item => item.errorCode === 'codex/process-exit');
  assert.equal(failure.taskId, outgoing.id);
  assert.equal(failure.transportTaskId, transportId);
  assert.equal(failure.taskTitle, '后台回合诊断');
  assert.equal(failure.direction, 'antigravity->codex');
  assert.equal(failure.eventLabel, 'Antigravity → Codex');
  assert.equal(failure.sessionDisplayName, '项目发起会话');
  assert.equal(failure.actorDisplayName, null);
  assert.equal(failure.errorDescription, 'Codex 进程异常退出');
  assert.equal(failure.stateLabel, '处理失败');
  assert.equal(alerts.filter(item => item.errorCode === failure.errorCode).length, 1);
  const busy = alerts.find(item => item.errorCode === 'recipient/busy' && item.actorId === competitor.id);
  assert.equal(busy.errorDescription, '目标被其他发布者占用');
  assert.equal(busy.senderDisplayName, '复核会话');
  assert.equal(busy.actorDisplayName, '复核会话');
  assert.equal(busy.ownerDisplayName, null);
  assert.equal(busy.sessionDisplayName, '桌面接收会话');
  assert.equal(alerts.find(item => item.errorCode === 'recipient/queue-full').errorDescription, '目标普通排队已满');
  assert.equal(log.find(item => item.sessionId === recipient.sessionId && item.direction === 'session-create').sessionDisplayName, '桌面接收会话');
  assert.equal(log.find(item => item.sessionId === secretSession.sessionId).sessionDisplayName, '[已脱敏]');
  assert.equal(log.find(item => item.taskId === secret.id).taskTitle, '[已脱敏]');
  for (const entries of [audit, alerts]) {
    const missing = entries.find(item => item.taskId === missingTaskId);
    assert.deepEqual([missing.taskTitle, missing.ownerDisplayName, missing.recipientDisplayName, missing.actorDisplayName],
      [null, null, null, null]);
  }
  await env.task(owner, { action: 'delete', taskId: task.id, expectedRevision: blockedTask.revision });
  const archived = await env.call('/v2/logs');
  for (const entries of [archived.audit, archived.alerts]) {
    const deleted = entries.find(item => item.taskId === task.id);
    assert.deepEqual([deleted.taskTitle, deleted.ownerDisplayName, deleted.recipientDisplayName], [null, null, null]);
  }
  const json = JSON.stringify({ audit, alerts });
  for (const privateText of [body, reason, key, 'raw stderr', env.store.token()]) assert.ok(!json.includes(privateText));
});

test('cleanup requires an exact preview and preserves active tasks, pending mail and unrelated files', async t => {
  const f = await fixture(t);
  const activeCache = 'cx_fixture_1111111111';
  const expiredCache = 'cx_fixture_2222222222';
  const env = await standalone(f, { codexClient: {
    async send() { return { taskId: activeCache }; },
    async status() { return { state: 'queued' }; },
  } });
  const [cx, ag] = await Promise.all([env.register('codex', THREAD), env.register('antigravity', 'cleanup-ag', { sessionTitle: '清理收件箱' })]);
  const sent = args => env.task(cx, { action: 'send', recipientId: ag.id, content: 'cleanup', ...args });
  const closed = await sent({ requestId: 'closed' });
  const active = await sent({ requestId: 'active' });
  const update = (participant, action, fields) => env.task(participant, { action, taskId: closed.id, expectedRevision: 1, ...fields });
  await update(cx, 'complete', { evidence: 'ok' });
  await update(cx, 'confirm', { verdict: 'accepted', evidence: 'owner' });
  await update(ag, 'confirm', { verdict: 'accepted', evidence: 'worker' });
  for (const task of [active, closed]) await env.call('/v2/inbox', { ...keys(ag), action: 'ack', messageId: task.receipt.inboxMessageId });
  await env.task(ag, { action: 'send', recipientId: cx.id, requestId: 'active-codex-cache', content: 'keep transport' });
  const old = new Date(Date.now() - 120_000).toISOString();
  for (const id of [activeCache, expiredCache]) {
    const dir = join(f.stateDir, 'codex-tasks', id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'status.json'), JSON.stringify({ state: 'done', updatedAt: old }));
    await writeFile(join(dir, 'reply.txt'), 'fixture');
  }
  await writeFile(join(f.stateDir, 'codex-tasks', expiredCache, 'source.py'), 'must remain');
  await writeFile(env.store.tasksPath, JSON.stringify({ version: 1, tasks: [
    { taskId: 'tsk_finished', sessionId: 'finished-worker', state: 'done', turnEnd: { at: old } },
    { taskId: 'tsk_running', sessionId: 'active-worker', state: 'running' },
  ] }));
  const categories = ['tasks', 'inbox', 'codex-tasks', 'routes'];
  assert.equal((await env.http('/v2/maintenance/cleanup', { action: 'apply', confirmed: true })).error.code, 'maintenance/preview-required');
  const preview = await env.call('/v2/maintenance/cleanup', { action: 'preview', categories });
  assert.deepEqual(preview.categories.map(item => item.eligibleCount), [1, 1, 1, 0]);
  assert.equal(preview.categories[0].entries[0].sessionId, 'finished-worker');
  assert.equal(preview.categories[0].entries[0].timestamp, old);
  assert.equal(preview.categories[1].entries[0].displayName, '清理收件箱');
  const specificInbox = await env.call('/v2/maintenance/cleanup', {
    action: 'preview', categories: ['inbox'], side: 'antigravity', sessionId: 'cleanup-ag',
  });
  assert.deepEqual(specificInbox.categories[0].entries.map(item => item.id), [closed.receipt.inboxMessageId]);
  assert.equal((await env.http('/v2/maintenance/cleanup', { action: 'apply', previewId: preview.previewId })).status, 403);
  const applied = await env.call('/v2/maintenance/cleanup', { action: 'apply', confirmed: true, previewId: preview.previewId });
  assert.deepEqual(applied.categories.map(item => item.removed), [1, 1, 1, 0]);
  assert.equal((await env.store.readTasks())[0].taskId, 'tsk_running');
  assert.equal((await stat(join(f.stateDir, 'codex-tasks', activeCache, 'reply.txt'))).isFile(), true);
  assert.equal(await readFile(join(f.stateDir, 'codex-tasks', expiredCache, 'source.py'), 'utf8'), 'must remain');
  assert.equal((await env.task(cx, { action: 'get', taskId: active.id })).state, 'queued');
  const inbox = JSON.parse(await readFile(join(f.stateDir, 'antigravity-inbox.json'), 'utf8'));
  assert.ok(inbox.records.some(item => item.messageId === active.receipt.inboxMessageId));
  assert.ok(!inbox.records.some(item => item.messageId === closed.receipt.inboxMessageId));
});

test('maintenance binds selected cache records to a session, time window, and current metadata', async t => {
  const f = await fixture(t);
  const env = await standalone(f);
  await env.register('codex', THREAD, { sessionTitle: '清理目标会话' });
  await env.register('codex', SECOND_THREAD, { sessionTitle: '另一个会话' });
  const now = Date.now();
  const hour = 3_600_000;
  const timestamp = elapsed => new Date(now - elapsed * hour).toISOString();
  const example = (number, sessionId, elapsed, state = 'done') => ({
    id: 'cx_fixture_' + String(number).padStart(10, '0'), sessionId, timestamp: timestamp(elapsed), state,
  });
  const target = example(1, THREAD, 4);
  const unchecked = example(2, THREAD, 5);
  const changed = example(3, THREAD, 5);
  const otherSession = example(4, SECOND_THREAD, 4);
  const outside = example(5, THREAD, 28);
  const running = example(6, THREAD, 4, 'running');
  async function cache(item) {
    const dir = join(f.stateDir, 'codex-tasks', item.id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'status.json'), JSON.stringify({ threadId: item.sessionId, updatedAt: item.timestamp, state: item.state }));
    await writeFile(join(dir, 'reply.txt'), 'cached output');
  }
  const items = [target, unchecked, changed, otherSession, outside, running];
  await Promise.all(items.map(cache));
  const filters = { side: 'codex', sessionId: THREAD, period: 'custom', from: timestamp(6), to: timestamp(3) };
  const inventory = await env.call('/v2/maintenance?' + new URLSearchParams(filters));
  assert.equal(inventory.sessions.find(item => item.sessionId === THREAD).displayName, '清理目标会话');
  assert.equal(inventory.categories.find(item => item.category === 'codex-tasks').eligibleCount, 3);
  const age = await env.call('/v2/maintenance?' + new URLSearchParams({ side: 'codex', sessionId: THREAD, period: '24h' }));
  assert.equal(age.categories.find(item => item.category === 'codex-tasks').eligibleCount, 1);
  assert.equal((await env.http('/v2/maintenance?period=custom&from=invalid')).error.code, 'maintenance/time');
  const route = '/v2/maintenance/cleanup';
  const preview = await env.call(route, { action: 'preview', categories: ['codex-tasks'], ...filters });
  const entries = preview.categories[0].entries;
  assert.deepEqual(new Set(entries.map(item => item.id)), new Set([target.id, unchecked.id, changed.id]));
  assert.ok(entries.every(item => item.side === 'codex' && item.sessionId === THREAD && item.displayName === '清理目标会话' &&
    item.category === 'codex-tasks' && item.timestamp && item.bytes > 0));
  const apply = { action: 'apply', previewId: preview.previewId, confirmed: true, ...filters };
  const selected = id => ({ category: 'codex-tasks', id });
  assert.equal((await env.http(route, { ...apply, sessionId: SECOND_THREAD })).error.code, 'maintenance/filter-changed');
  assert.equal((await env.http(route, { ...apply, entries: [selected(otherSession.id)] })).error.code, 'maintenance/selection');
  await cache({ ...changed, timestamp: timestamp(2) });
  assert.equal((await env.call(route, { ...apply, entries: [selected(target.id), selected(changed.id)] })).categories[0].removed, 1);
  for (const item of items) {
    const exists = await stat(join(f.stateDir, 'codex-tasks', item.id, 'reply.txt')).then(() => true, () => false);
    assert.equal(exists, item !== target, item.id);
  }
});

test('watch-inbox CLI exits immediately with a high-priority marker for an urgent one-way message', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const env = await standalone(f);
  const [cx, ag] = await Promise.all([env.register('codex', THREAD), env.register('antigravity', 'agy-watcher')]);
  await agentKeyCache(f.stateDir).save(ag.id, ag.agentKey);
  const waiting = new Promise(done => {
    const listener = req => {
      if (req.url !== PREFIX + '/v2/inbox') return;
      env.server.off('request', listener);
      done();
    };
    env.server.on('request', listener);
  });
  const child = spawn(process.execPath, [resolve('antigravity/watch-inbox.mjs')], {
    env: { ...process.env, AGENT_BRIDGE_HOME: f.stateDir, ANTIGRAVITY_CONVERSATION_ID: ag.sessionId,
      AGENT_BRIDGE_ANTIGRAVITY_AGENT_ID: '' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  f.teardown.push(async () => { if (child.exitCode === null) child.kill(); await exited; });
  let out = '', errors = '';
  child.stdout.setEncoding('utf8').on('data', chunk => out += chunk);
  child.stderr.setEncoding('utf8').on('data', chunk => errors += chunk);
  await Promise.race([waiting, exited.then(() => assert.fail(errors))]);
  const task = await env.task(cx, { action: 'send', recipientId: ag.id, content: '唤醒测试', requestId: 'wait', replyRequired: false, deliveryMode: 'steer' });
  assert.equal((await exited)[0], 0, errors);
  const output = JSON.parse(out);
  assert.equal(output.sessionId, ag.sessionId);
  assert.equal(output.priority, 'steer');
  assert.equal(output.messages[0].header.taskId, task.id);
  assert.equal(output.messages[0].header.replyRequired, false);
  assert.ok(!out.includes(ag.agentKey) && !out.includes(env.store.token()));
  assert.equal((await env.call('/v2/inbox', { ...keys(ag), action: 'list' })).messages.length, 1);
});
