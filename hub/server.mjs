#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridgeServer } from './lib/bridge-server.mjs';
import { createCodexClient } from './lib/codex-client.mjs';
import { bridgeHome, discoverHub, withHubStartupLock } from './lib/loopback.mjs';
import { BRIDGE_RULES_VERSION } from './lib/rules.mjs';
import { createStore } from './lib/store.mjs';
import { normalizePrefix } from './lib/util.mjs';

export async function startStandaloneHub({
  stateDir = bridgeHome(),
  host = '127.0.0.1',
  port = process.env.AGENT_BRIDGE_PORT || 0,
  prefix = '/agent-bridge',
  codexClient,
  stopNoticeGraceMs,
  busyStaleMs,
  maxQueuedPerTarget,
  antigravityBrainDir,
  antigravityEnvironment,
  workspaceRoot = process.cwd(),
  logger = console,
} = {}) {
  if (host !== '127.0.0.1') throw new Error('Standalone Hub must bind to 127.0.0.1');
  port = Number(port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Agent Bridge port');
  prefix = normalizePrefix(prefix);
  stateDir = resolve(stateDir);
  return withHubStartupLock(stateDir, async () => {
    if (await discoverHub(stateDir)) {
      throw Object.assign(new Error('An Agent Bridge hub already owns this state directory'), { code: 'bridge/already-running' });
    }

    const store = createStore({ stateDir, logger });
    const client = codexClient === undefined ? createCodexClient({
      cwd: workspaceRoot, logDir: join(stateDir, 'codex-tasks'), codexHome: process.env.CODEX_HOME,
    }) : codexClient;
    const bridge = createBridgeServer({
      ctx: { sessionController: { list: async () => ({ items: [] }) } },
      config: { prefix, workspaceRoot, hubMode: 'standalone', stopNoticeGraceMs, busyStaleMs, maxQueuedPerTarget,
        antigravityBrainDir, antigravityEnvironment },
      store, codexRef: { client }, logger,
    });
    bridge.watchCodexClient(client);
    const server = createServer(bridge.handle);
    const instanceId = randomUUID();
    let closing;
    function close() {
      return closing ??= withHubStartupLock(stateDir, async () => {
        bridge.dispose();
        await Promise.all([
          new Promise(done => server.close(done)),
          codexClient === undefined && client?.close?.(),
        ]);
        await store.close();
        await bridge.lifecycle.whenIdle();
        const endpoint = await readFile(store.endpointPath, 'utf8').then(JSON.parse).catch(() => undefined);
        if (endpoint?.pid === process.pid && endpoint.instanceId === instanceId) await rm(store.endpointPath, { force: true });
      });
    }

    try {
      await bridge.init();
      server.listen(port, host);
      await once(server, 'listening');
      const baseUrl = `http://${host}:${server.address().port}${prefix}`;
      const endpoint = {
        protocol: 1, pid: process.pid, instanceId, baseUrl, tokenPath: store.tokenPath, workspaceRoot,
        pluginVersion: BRIDGE_RULES_VERSION, hubMode: 'standalone', updatedAt: new Date().toISOString(),
      };
      await store.writeEndpoint(endpoint);
      return { server, bridge, store, endpoint, baseUrl, close };
    } catch (error) {
      // The caller still owns the startup lock while handling startup errors.
      bridge.dispose();
      await new Promise(done => server.close(done));
      await store.close();
      throw error;
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const hub = await startStandaloneHub();
    const shutdown = () => void hub.close().catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    if (process.platform === 'win32') process.once('SIGBREAK', shutdown);
    // On Windows signals sent with process.kill are forceful. A daemon parent
    // that has an IPC channel can request the same graceful shutdown.
    if (process.send) {
      process.on('message', message => {
        if (message === 'shutdown') {
          process.disconnect?.();
          shutdown();
        }
      });
    }
  } catch (error) {
    if (error.code !== 'bridge/already-running') {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
