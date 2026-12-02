import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bridgeHome as defaultBridgeHome, discoverHub } from './lib/loopback.mjs';

let launching;

export async function ensureStandaloneHub({
  bridgeHome = defaultBridgeHome(),
  hubScriptPath = fileURLToPath(new URL('./server.mjs', import.meta.url)),
  timeoutMs = 4000,
} = {}) {
  bridgeHome = resolve(bridgeHome);
  const deadline = Date.now() + timeoutMs;
  const existing = await discoverHub(bridgeHome, Math.max(1, Math.min(500, deadline - Date.now())));
  if (existing) return existing;

  let spawnError;
  const child = spawn(process.execPath, [resolve(hubScriptPath)], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, AGENT_BRIDGE_HOME: bridgeHome, DSH_AGENT_BRIDGE_HOME: bridgeHome },
  });
  child.on('error', error => { spawnError = error; });
  child.unref();
  while (Date.now() < deadline && !spawnError) {
    const live = await discoverHub(bridgeHome, Math.max(1, Math.min(500, deadline - Date.now())));
    if (live) return live;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(50, remaining));
  }
  if (child.exitCode === null && child.signalCode === null) child.kill();
  throw Object.assign(new Error('Agent Bridge Hub did not become ready', { cause: spawnError }), { code: 'bridge/not-ready' });
}

// MCP servers try discovery again on future tool calls, but spawn at most once
// per connection failure. Concurrent first calls share the same startup attempt.
export async function loadWithStandaloneHub(loadBridge, ping) {
  if (process.env.AGENT_BRIDGE_AUTOSTART !== '1') return loadBridge();
  try {
    const bridge = await loadBridge();
    await ping(bridge);
    return bridge;
  } catch (error) {
    if (error.code !== 'bridge/not-ready' && error.code !== 'ECONNREFUSED') throw error;
    if (error.details?.cause && error.details.cause !== 'ECONNREFUSED') throw error;
    const attempt = launching ??= ensureStandaloneHub();
    try { await attempt; }
    finally { if (launching === attempt) launching = undefined; }
    return loadBridge();
  }
}
