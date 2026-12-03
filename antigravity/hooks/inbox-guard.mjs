#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackHttpUrl } from '../lib/contracts.mjs';
import { bridgeHome, loopbackJson } from '../lib/hub/lib/loopback.mjs';

const IO_TIMEOUT = 750;
const MAX_UNREAD_CONTINUATIONS = 2;
const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''));

function label(value, fallback, credentials) {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (!text || /[a-f0-9]{32,128}|sk-[a-z0-9_-]{12}|\bBearer\s+\S+/iu.test(text) ||
      credentials.some(credential => text.includes(credential))) return fallback;
  return text.slice(0, 100);
}

function unreadPrompt(inbox, credentials) {
  const examples = (inbox.messages ?? []).map(message =>
    JSON.stringify({ 来源: label(message.senderDisplayName, '来源未登记', credentials),
      任务: label(message.taskTitle, '任务标题未记录', credentials) }));
  return `Agent Bridge 有 ${inbox.count} 条未签收消息。请先调用 bridge_inbox(action="list") 查看，逐条处理后调用 bridge_inbox(action="ack")。` +
    (examples.length ? '\n以下是用于识别消息的来源与任务标题：\n' + examples.join('\n') : '');
}

async function saveState(file, state) {
  const temp = file + '.' + randomUUID() + '.tmp';
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(temp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function inboxGuard(input, { home = bridgeHome(), env = process.env } = {}) {
  const event = input?.hookEventName;
  const sessionId = typeof input?.conversationId === 'string' ? input.conversationId.trim() : '';
  if (!sessionId || sessionId.length > 200 ||
      (event !== 'PreInvocation' && (event !== 'Stop' || input.terminationReason !== 'NO_TOOL_CALL'))) return {};

  try {
    const [endpoint, keys] = await Promise.all([
      readJson(join(home, 'endpoint.json')), readJson(join(home, 'agent-keys.json')),
    ]);
    if (!keys || !Object.keys(keys).some(key => key.startsWith('AG-') && typeof keys[key] === 'string' && keys[key])) return {};
    const base = loopbackHttpUrl(endpoint?.baseUrl);
    if (!base) return {};
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    const token = (await readFile(resolve(home, endpoint.tokenPath || 'token'), 'utf8')).trim();
    if (!token) return {};
    const call = (path, body) => loopbackJson(new URL(path, base), { token, body, timeoutMs: IO_TIMEOUT });
    const { route } = await call('v2/inbox/route', { sessionId });
    if (route?.side !== 'antigravity' || route.sessionId !== sessionId || !/^AG-[A-Za-z0-9_-]+$/u.test(route.id)) return {};
    const agentKey = Object.hasOwn(keys, route.id) ? keys[route.id] : undefined;
    if (typeof agentKey !== 'string' || !agentKey) return {};

    const awaiting = event === 'Stop' && input.fullyIdle === true && input.continuationActive !== true;
    const inbox = await call('v2/inbox', { action: 'inspect', actorId: route.id, agentKey, limit: 5,
      ...(awaiting && { includeAwaiting: true }) });
    const credentials = [token, ...Object.values(keys)].filter(value => typeof value === 'string' && value.length > 5);
    if (event === 'PreInvocation') {
      return inbox.count > 0 ? { injectSteps: [{ systemMessage: { systemMessage: unreadPrompt(inbox, credentials) } }] } : {};
    }

    const stateFile = join(resolve(env.PLUGIN_DATA || home), 'inbox-guard',
      createHash('sha256').update(sessionId).digest('hex') + '.json');
    const continuing = input.continuationActive === true;
    if (inbox.count > 0 && typeof inbox.version === 'string') {
      const prior = continuing ? await readJson(stateFile).catch(() => null) : null;
      const count = Number.isSafeInteger(prior?.unreadContinuations) ? prior.unreadContinuations : 0;
      if (prior?.version === inbox.version || count >= MAX_UNREAD_CONTINUATIONS) return {};
      await saveState(stateFile, { version: inbox.version, unreadContinuations: count + 1 });
      return { decision: 'continue', reason: unreadPrompt(inbox, credentials) };
    }
    if (awaiting && inbox.awaitingCount > 0) {
      await saveState(stateFile, { unreadContinuations: 0 });
      const watcher = env.PLUGIN_ROOT ? resolve(env.PLUGIN_ROOT, 'watch-inbox.mjs')
        : fileURLToPath(new URL('../watch-inbox.mjs', import.meta.url));
      return { decision: 'continue', reason: `Agent Bridge 有 ${inbox.awaitingCount} 个任务仍在等待回报。请先启动后台任务运行 ` +
        `node "${watcher}" --actor-id ${route.id}，然后结束当前回合。收到输出后查看收件箱并签收。` };
    }
    if (!continuing) await rm(stateFile, { force: true }).catch(() => {});
  } catch {
    // The bridge is optional for other conversations and for a stopped Hub.
  }
  return {};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let result = {};
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 1024 * 1024) break;
      chunks.push(chunk);
    }
    if (size <= 1024 * 1024) result = await inboxGuard(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch { /* Invalid hook input is a silent pass. */ }
  process.stdout.write(JSON.stringify(result) + '\n');
}
