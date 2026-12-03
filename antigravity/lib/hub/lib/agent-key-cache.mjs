import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withLocalLock } from './loopback.mjs';

export function agentKeyCache(stateDir) {
  const file = join(stateDir, 'agent-keys.json');
  async function readKeys() {
    try {
      const keys = JSON.parse(await readFile(file, 'utf8'));
      if (keys && typeof keys === 'object' && !Array.isArray(keys)) return keys;
    } catch { /* A missing or unreadable cache can be rebuilt. */ }
    return {};
  }

  return {
    async read(agentId) {
      if (!agentId) return undefined;
      const keys = await readKeys();
      return Object.hasOwn(keys, agentId) && typeof keys[agentId] === 'string' ? keys[agentId] : undefined;
    },
    async save(agentId, agentKey) {
      if (!agentId || !agentKey) return;
      try {
        await withLocalLock(`${file}.lock`, async () => {
          const keys = { ...await readKeys(), [agentId]: agentKey };
          const temp = `${file}.${randomUUID()}.tmp`;
          try {
            await writeFile(temp, JSON.stringify(keys, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            await rename(temp, file);
          } finally {
            await rm(temp, { force: true });
          }
        });
      } catch { /* The issued credential remains usable if local caching fails. */ }
    },
  };
}
