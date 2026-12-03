#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHome, loopbackJson } from './lib/hub/lib/loopback.mjs';
import { loopbackHttpUrl } from './lib/contracts.mjs';

const failure = code => Object.assign(new Error(code), { code });

export async function watchInbox({ home = bridgeHome(), actorId, sessionId, waitMs = 30_000 } = {}) {
  const endpoint = JSON.parse((await readFile(join(home, 'endpoint.json'), 'utf8')).replace(/^\uFEFF/u, ''));
  const base = loopbackHttpUrl(endpoint.baseUrl);
  if (!base) throw failure('bridge/not-loopback');
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const token = (await readFile(resolve(home, endpoint.tokenPath || 'token'), 'utf8')).trim();
  const keys = JSON.parse(await readFile(join(home, 'agent-keys.json'), 'utf8'));
  if (!actorId && !sessionId) throw failure('agent/current-session-required');
  const route = request => loopbackJson(new URL('v2/agent', base), { token, body: request });
  const registered = actorId
    ? await route({ action: 'get', agentId: actorId })
    : (await route({ action: 'list' })).agents?.find(agent => agent.side === 'antigravity' && agent.sessionId === sessionId);
  if (!registered || registered.side !== 'antigravity' || (sessionId && registered.sessionId !== sessionId)) {
    throw failure('agent/session-not-found');
  }
  const key = Object.hasOwn(keys, registered.id) ? keys[registered.id] : undefined;
  if (typeof key !== 'string' || !key) throw failure('agent/key-unavailable');
  const address = new URL('v2/inbox', base);
  for (;;) {
    const result = await loopbackJson(address, {
      token, body: { action: 'wait', actorId: registered.id, agentKey: key, waitMs }, timeoutMs: waitMs + 5000,
    });
    if (result.messages?.length) return {
      actorId: registered.id, sessionId: registered.sessionId, messages: result.messages,
      ...(result.messages[0].priority === 'steer' && { priority: 'steer' }),
    };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--actor-id')) throw failure('request/watch-arguments');
    const result = await watchInbox({
      actorId: args[1] || process.env.AGENT_BRIDGE_ANTIGRAVITY_AGENT_ID,
      sessionId: process.env.ANTIGRAVITY_CONVERSATION_ID,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    const code = /^[a-zA-Z0-9._/-]{1,100}$/u.test(error?.code ?? '') ? error.code : 'inbox/watch-failed';
    console.error(JSON.stringify({ error: code }));
    process.exitCode = 1;
  }
}
