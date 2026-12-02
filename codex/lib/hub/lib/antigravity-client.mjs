import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { loopbackHttpUrl, SIDE_PREFIX } from './contracts.mjs';
import { DELIVERY_RULES_HINT } from './rules.mjs';

const pending = record => record.state === 'queued';
const notFound = () => Object.assign(new Error('此收件箱中没有该消息'), { code: 'inbox/not-found', status: 404 });

function postEnvelope(endpoint, envelope) {
  const url = loopbackHttpUrl(endpoint);
  if (!url) return Promise.resolve(false);

  return new Promise(resolve => {
    const body = JSON.stringify(envelope);
    const req = request(url, {
      agent: false,
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      lookup(_host, options, callback) {
        // Keep localhost local even if the machine's resolver maps it elsewhere.
        const addresses = [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }];
        if (options.all) callback(null, addresses);
        else callback(null, addresses[1].address, addresses[1].family);
      },
    }, res => {
      resolve(res.statusCode >= 200 && res.statusCode < 300);
      res.destroy();
    });
    req.on('error', () => resolve(false));
    req.end(body);
  });
}

export function createAntigravityClient({ stateDir }) {
  const file = join(stateDir, 'antigravity-inbox.json');
  const waiters = new Map();
  const deliveries = new Map();
  let records = new Map();
  let writes = Promise.resolve();
  let disposed = false;

  async function init() {
    await mkdir(stateDir, { recursive: true });
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.records)) throw new Error('Unsupported Antigravity inbox state');
      records = new Map(saved.records.map(record => [record.messageId, record]));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  function commit(operation) {
    const write = writes.then(async () => {
      const next = new Map(records);
      const result = operation(next);
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify({ version: 1, records: [...next.values()] }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      records = next;
      return result;
    });
    writes = write.catch(() => {});
    return write;
  }

  function receipt(record) {
    return {
      state: record.state,
      transportTaskId: record.messageId,
      side: 'antigravity',
      replyRequired: record.replyRequired,
      inboxMessageId: record.messageId,
    };
  }

  async function deliver({ target, owner, sender = owner, task, eventId, header, rulesHint, content, replyRequired }) {
    if (target.side !== 'antigravity' || !target.id.startsWith(SIDE_PREFIX.antigravity)) {
      throw Object.assign(new Error('Antigravity 投递要求已注册的 AG- 接收方'), { definitive: true });
    }
    const messageId = 'ag_' + createHash('sha256').update(JSON.stringify([target.id, eventId])).digest('hex');
    const existing = records.get(messageId);
    if (existing) return receipt(existing);
    if (deliveries.has(messageId)) return deliveries.get(messageId);

    const envelope = {
      messageId,
      recipientId: target.id,
      header: header ?? { side: sender.side, agentId: sender.id, taskId: task.id, revision: task.revision, event: eventId, replyRequired },
      rulesHint: rulesHint ?? (replyRequired ? DELIVERY_RULES_HINT : '本任务已闭环，后续无需回复。'),
      content,
      pushedAt: new Date().toISOString(),
    };
    const delivery = (async () => {
      const accepted = await postEnvelope(target.deliveryEndpoint, envelope);
      const record = {
        messageId,
        recipientId: target.id,
        replyRequired,
        state: accepted ? 'delivered' : 'queued',
        updatedAt: new Date().toISOString(),
        ...(!accepted && { envelope }),
      };
      await commit(next => next.set(messageId, record));
      if (!accepted) for (const wake of waiters.get(target.id) ?? []) wake();
      return receipt(record);
    })();
    deliveries.set(messageId, delivery);
    try {
      return await delivery;
    } finally {
      deliveries.delete(messageId);
    }
  }

  function list({ actorId, limit = 20, includeAcked = false }) {
    const messages = [];
    for (const record of records.values()) {
      if (record.recipientId !== actorId || !record.envelope || (!includeAcked && !pending(record))) continue;
      messages.push(structuredClone({ ...record.envelope, acknowledgedAt: record.acknowledgedAt ?? null }));
      if (messages.length >= limit) break;
    }
    return messages;
  }

  function wait({ actorId, waitMs = 30_000, limit, signal }) {
    const messages = list({ actorId, limit });
    if (messages.length || waitMs <= 0 || disposed || signal?.aborted) return Promise.resolve(messages);
    return new Promise(resolve => {
      const listeners = waiters.get(actorId) ?? new Set();
      waiters.set(actorId, listeners);
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', wake);
        listeners.delete(wake);
        if (listeners.size === 0) waiters.delete(actorId);
        resolve(list({ actorId, limit }));
      };
      const timer = setTimeout(wake, Math.min(waitMs, 30_000));
      listeners.add(wake);
      signal?.addEventListener('abort', wake, { once: true });
    });
  }

  async function ack({ actorId, messageId }) {
    const stored = records.get(messageId);
    if (!stored?.envelope || stored.recipientId !== actorId) throw notFound();
    const record = stored.acknowledgedAt ? stored : await commit(next => {
      const current = next.get(messageId);
      if (current.acknowledgedAt) return current;
      const updatedAt = new Date().toISOString();
      const acked = { ...current, state: 'delivered', acknowledgedAt: updatedAt, updatedAt };
      next.set(messageId, acked);
      return acked;
    });
    return { messageId, acknowledged: true, updatedAt: record.updatedAt };
  }

  function status({ taskId }) {
    const record = records.get(taskId);
    return { taskId, state: record?.state ?? 'unknown', side: 'antigravity', updatedAt: record?.updatedAt ?? null };
  }

  function pendingCount() {
    return [...records.values()].filter(pending).length;
  }

  function dispose() {
    disposed = true;
    for (const listeners of waiters.values()) for (const wake of listeners) wake();
  }

  return { init, deliver, list, wait, ack, status, pendingCount, dispose };
}
