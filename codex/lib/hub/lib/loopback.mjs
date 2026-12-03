import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loopbackHttpUrl } from './contracts.mjs';

export function bridgeHome() {
  return resolve(process.env.AGENT_BRIDGE_HOME || process.env.DSH_AGENT_BRIDGE_HOME ||
    join(homedir(), '.dsh', 'agent-bridge'));
}

export async function loopbackJson(address, { token, body, timeoutMs = 5000 } = {}) {
  const url = loopbackHttpUrl(String(address));
  if (!url) throw Object.assign(new Error('Expected a loopback HTTP endpoint'), { code: 'bridge/not-loopback' });
  const hosts = url.hostname === 'localhost' ? ['127.0.0.1', '[::1]'] : [url.hostname];
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  for (const host of hosts) {
    url.hostname = host;
    try {
      response = await fetch(url, {
        redirect: 'error', signal, method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(token && { authorization: `Bearer ${token}` }),
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      break;
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED' || host === hosts.at(-1)) throw error;
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > 8 * 1024 * 1024) {
      throw Object.assign(new Error('Agent Bridge response is too large'), { code: 'bridge/bad-response' });
    }
    chunks.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!response.ok || result?.ok !== true) {
    throw Object.assign(new Error(result?.error?.message ?? 'Invalid Agent Bridge response'), {
      code: result?.error?.code ?? 'bridge/bad-response', status: response.status,
    });
  }
  return result.value;
}

export async function discoverHub(stateDir, timeoutMs = 500) {
  try {
    const endpoint = JSON.parse((await readFile(join(stateDir, 'endpoint.json'), 'utf8')).replace(/^\uFEFF/u, ''));
    const url = loopbackHttpUrl(endpoint?.baseUrl);
    if (!url) return undefined;
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    const ping = await loopbackJson(new URL('ping', url), { timeoutMs });
    if (ping?.protocol === 1) return { ...endpoint, ...ping, hubMode: ping.hubMode };
  } catch {
    // A missing or stale discovery file does not prove a hub is listening.
  }
  return undefined;
}

export function withHubStartupLock(stateDir, operation, timeoutMs) {
  return withLocalLock(join(stateDir, 'hub-start.lock'), operation, timeoutMs);
}

export async function withLocalLock(lock, operation, timeoutMs = 4000) {
  await mkdir(dirname(lock), { recursive: true });
  const claim = `${lock}.${randomUUID()}.tmp`;
  const owner = `${process.pid}\n${randomUUID()}\n`;
  await writeFile(claim, owner, { flag: 'wx', mode: 0o600 });
  const deadline = Date.now() + timeoutMs;
  const readLock = async () => readFile(lock, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  try {
    while (true) {
      try {
        await link(claim, lock);
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const current = await readLock();
      const pid = Number(current?.split('\n')[0]);
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); }
        catch (error) {
          if (error.code === 'ESRCH' && await readLock() === current) await rm(lock, { force: true });
        }
      }
      if (Date.now() >= deadline) throw Object.assign(new Error('Agent Bridge lock timed out'), { code: 'bridge/not-ready' });
      await delay(40);
    }
    try { return await operation(); }
    finally {
      if (await readLock() === owner) await rm(lock, { force: true });
    }
  } finally {
    await rm(claim, { force: true });
  }
}
