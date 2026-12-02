import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate as nextTurn } from 'node:timers/promises';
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

function mcpClient(side, dir, conversationId, cleanup) {
  const env = { ...process.env, DSH_AGENT_BRIDGE_HOME: dir };
  delete env.CODEX_THREAD_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  if (conversationId) env.ANTIGRAVITY_CONVERSATION_ID = conversationId;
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

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-bridge-tri-party-'));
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
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function startHub() {
    const store = createStore({ stateDir: dir, logger });
    const bridge = createBridgeServer({
      store, logger, config: { prefix, stateDir: dir },
      ctx: { sessionController: {
        list: async () => ({ items: [sessions.deepseek, 'other-dsh-session'].map(id => ({ id })) }),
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
    registerLifecycleTools({ tools: { register: tool => tools.set(tool.name, tool) } }, bridge);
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
    antigravity: mcpClient('antigravity', dir, sessions.antigravity, cleanup),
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
    assert.deepEqual(await env.register(side), publicAgent);
    assert.deepEqual(await env.clients[side].call('bridge_agent', { action: 'get', agentId: agent.id }), publicAgent);
    const { agents } = await env.clients[side].call('bridge_agent', { action: 'list' });
    assert.deepEqual(agents.find(candidate => candidate.id === agent.id), publicAgent);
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
        const message = messages[index];
        if (recipientSide === 'antigravity') {
          assert.deepEqual(message.header, { side: ownerSide, agentId: owner.id, taskId, revision: eventRevision, event, replyRequired });
        }
        assert.ok(message.content.includes(`[Agent Bridge ${taskId} revision=${eventRevision} event=${event} replyRequired=${replyRequired} side=${ownerSide} agentId=${owner.id}]`));
      }
      assert.ok(messages[0].content.includes(content));
      assert.ok(messages[1].content.includes(correctedContent));
      assert.ok(!messages[2].content.includes('replyRequired=true'));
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
