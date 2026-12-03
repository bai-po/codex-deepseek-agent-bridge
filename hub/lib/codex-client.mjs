import {legacyResultView} from './read-policy.mjs';
// DSH -> Codex local task channel (protocol v1, section 3).
//
// Zero dependencies, ESM, Node built-ins only.
//
// Public API (used by dsh-plugin/index.js):
//   createCodexClient({ codexBin?, cwd?, logDir?, resumeTimeoutMs? })
//   client.listThreads({ cwd?, limit?, all? }) -> Promise<Thread[]>
//   client.send({ threadId, message, title?, cwd?, delivery?, timeoutMs? }) -> Promise<TaskHandle>
//   client.wait({ taskId, waitMs? }) -> Promise<TaskSnapshot>
//   client.status({ taskId }) -> Promise<TaskSnapshot>
//   client.cancel({ taskId }) -> Promise<TaskSnapshot>
//
// Implementation notes:
// - `codex exec resume` is spawned with stdio pipes; the task text is written
//   to stdin as UTF-8. stdout is treated as JSONL and decoded with a Buffer
//   based line decoder (multi-byte code points may straddle chunk borders).
// - One resume child per Codex thread at a time. Hub submissions waiting for
//   a writer are persisted and restored before accepting new traffic.
// - Task state is persisted under
//   ~/.dsh/agent-bridge/codex-tasks/<taskId>/{meta.json,events.jsonl,reply.txt}
//   so a restarted plugin can still answer status()/wait() for finished tasks.
// - All errors are plain Error objects with a stable `code` property
//   ('codex/timeout', 'codex/thread-busy', ...). Message bodies are never
//   written to an audit trail by this module (events.jsonl is task-local).

import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createInterface } from 'node:readline';
import { codexCatalog, codexDefaults, codexModel } from './session-models.mjs';
import { codexTurnEnd } from './turn-watch.mjs';

const DEFAULT_RESUME_TIMEOUT_MS = 900_000; // 15 min
const DEFAULT_QUEUE_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_MS = 60_000;
const MAX_WAIT_MS = 120_000;
const POLL_INTERVAL_MS = 250;
const STDERR_KEEP = 2_000;
const SESSION_META_MAX_BYTES = 1 * 1024 * 1024;
const LIST_CONCURRENCY = 8;
const MAX_TERMINAL_TASKS = 100;

const TERMINAL_STATES = new Set(['done', 'error']);
const WRITER_CONFLICT = /already has an active writer|thread-store conflict/iu;
const WRITER_QUEUE_NOTE = '目标线程已有活动写入者（通常由 Codex Desktop 打开），已自动改走 queue 投递。';

function bridgeError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function isTerminal(state) {
  return TERMINAL_STATES.has(state);
}

function clampWait(ms) {
  const n = Number.isFinite(ms) ? Math.trunc(ms) : DEFAULT_WAIT_MS;
  return Math.min(Math.max(n, 0), MAX_WAIT_MS);
}

function makeTaskId() {
  return `cx_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

function tail(text, max = STDERR_KEEP) {
  if (!text) return '';
  return text.length <= max ? text : text.slice(text.length - max);
}

function asIsoString(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizePathForCompare(p) {
  if (!p) return '';
  let out = String(p).replace(/\//g, '\\');
  out = out.replace(/^\\\\\?\\/, '');
  out = out.replace(/\\+$/, '');
  return out.toLowerCase();
}

function safeTaskDirName(taskId) {
  return typeof taskId === 'string' && /^[A-Za-z0-9._-]+$/.test(taskId) && !taskId.includes('..');
}

function isFileSync(p) {
  try {
    return fsSync.statSync(p).isFile();
  } catch {
    return false;
  }
}

// Resolve the codex CLI: explicit option -> PATH -> known install roots.
// Returns null when nothing is found; send() then fails with codex/bin-not-found.
export function resolveCodexBin(explicit) {
  const seen = new Set();
  const candidates = [];
  const add = (p) => {
    if (!p) return;
    const key = path.resolve(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(p);
  };

  if (explicit) {
    add(explicit);
    // An explicit directory option: look for codex.exe inside it.
    try {
      if (fsSync.statSync(explicit).isDirectory()) add(path.join(explicit, 'codex.exe'));
    } catch {
      /* ignore */
    }
  }

  const pathExts = (process.env.PATHEXT || '.EXE;.CMD;.BAT')
    .split(';')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  // We can only spawn real executables without a shell; .exe and extensionless
  // binaries are accepted (the known install ships codex.exe).
  const exts = ['.exe', ...pathExts.filter((e) => e !== '.cmd' && e !== '.bat' && e !== '.exe'), ''];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) add(path.join(dir, `codex${ext}`));
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const installRoots = [
    path.join(localAppData, 'OpenAI', 'Codex', 'bin'),
    path.join(os.homedir(), 'AppData', 'Local', 'OpenAI', 'Codex', 'bin'),
  ];
  const programFiles = process.env.ProgramFiles || (process.env.SystemRoot && path.join(path.dirname(process.env.SystemRoot), 'Program Files'));
  if (programFiles) installRoots.push(path.join(programFiles, 'Codex', 'bin'));
  for (const root of installRoots) {
    let versions = [];
    try {
      versions = fsSync.readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const version of versions) add(path.join(root, version, 'codex.exe'));
    add(path.join(root, 'codex.exe'));
  }

  for (const candidate of candidates) {
    if (isFileSync(candidate)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------
// JSONL line decoding (Buffer based so UTF-8 code points may span chunks)
// ---------------------------------------------------------------------------

export class LineDecoder {
  constructor(maxLineBytes = 8 * 1024 * 1024) {
    this.maxLineBytes = maxLineBytes;
    this.buffer = Buffer.alloc(0);
    this.overflowLine = null;
  }

  /** Feed a raw Buffer chunk; returns every complete line decoded as UTF-8. */
  push(chunk) {
    if (!chunk || chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const lines = [];
    let index;
    while ((index = this.buffer.indexOf(0x0a)) !== -1) {
      let line = this.buffer.subarray(0, index);
      this.buffer = this.buffer.subarray(index + 1);
      if (line.length > 0 && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, line.length - 1);
      }
      lines.push(line.toString('utf8'));
    }
    if (this.buffer.length > this.maxLineBytes) {
      // Defensive: never balloon memory on a pathological stream.
      this.overflowLine = this.buffer.toString('utf8');
      this.buffer = Buffer.alloc(0);
    }
    return lines;
  }

  /** Anything left after the stream ended (no trailing newline). */
  flush() {
    if (this.overflowLine) {
      const line = this.overflowLine;
      this.overflowLine = null;
      return line;
    }
    if (this.buffer.length === 0) return null;
    const line = this.buffer.toString('utf8');
    this.buffer = Buffer.alloc(0);
    return line;
  }
}

/**
 * Parse one line of `codex exec --json` output.
 * Returns null for blank/unparseable lines, otherwise the event object with
 * a `.parseError:true` marker when JSON parsing failed.
 */
export function parseCodexEvent(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return { type: 'client/parse-error', raw: tail(trimmed, 500), parseError: true };
  }
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

/** Read only the first line of a file, streaming so huge rollouts stay cheap. */
function readFirstLine(filePath, maxBytes = SESSION_META_MAX_BYTES) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolve(value);
    };
    const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
    let accumulated = Buffer.alloc(0);
    stream.on('data', (chunk) => {
      accumulated = Buffer.concat([accumulated, chunk]);
      const newline = accumulated.indexOf(0x0a);
      if (newline !== -1) finish(accumulated.subarray(0, newline).toString('utf8'));
      else if (accumulated.length >= maxBytes) finish(accumulated.toString('utf8'));
    });
    stream.on('error', () => finish(null));
    stream.on('end', () => finish(accumulated.length ? accumulated.toString('utf8') : null));
  });
}

async function collectRolloutFiles(root) {
  const files = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/i.test(entry.name)) files.push(full);
    }
  }
  return files;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function threadIdFromFilename(filePath) {
  const base = path.basename(filePath);
  // rollout-<ISO>-<uuid>[_<uuid>].jsonl ; the last UUID is the rollout's own thread.
  const uuids = base.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
  return uuids.length > 0 ? uuids[uuids.length - 1].toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export function createCodexClient(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const codexHome = opts.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const config = {
    codexBin: opts.codexBin !== undefined ? opts.codexBin : resolveCodexBin(null),
    cwd: opts.cwd ? path.resolve(opts.cwd) : process.cwd(),
    logDir: path.resolve(opts.logDir || path.join(os.homedir(), '.dsh', 'agent-bridge', 'codex-tasks')),
    sessionsDir: path.resolve(opts.sessionsDir || path.join(codexHome, 'sessions')),
    indexFile: path.resolve(opts.indexFile || path.join(codexHome, 'session_index.jsonl')),
    configFile: path.resolve(opts.configFile || path.join(codexHome, 'config.toml')),
    modelsCache: path.resolve(opts.modelsCache || path.join(codexHome, 'models_cache.json')),
    resumeTimeoutMs: Number.isFinite(opts.resumeTimeoutMs) ? opts.resumeTimeoutMs : DEFAULT_RESUME_TIMEOUT_MS,
    queueTimeoutMs: Number.isFinite(opts.queueTimeoutMs) ? opts.queueTimeoutMs : DEFAULT_QUEUE_TIMEOUT_MS,
    spawn: typeof opts.spawn === 'function' ? opts.spawn : nodeSpawn,
  };

  if (!config.codexBin) {
    // Re-probe once with the known install layout so `createCodexClient()` is
    // forgiving when the binary appears after the module was imported.
    config.codexBin = resolveCodexBin(null);
  }

  const tasks = new Map(); // taskId -> task
  const resumeQueues = new Map();
  const resumeWorkers = new Map();
  const taskErrorListeners = new Set();
  const taskDoneListeners = new Set();
  const taskStartListeners = new Set();
  const queueFallbackListeners = new Set();
  const sessionChildren = new Set();
  const creatingThreads = new Set();
  const createdThreads = new Map();
  let resumeOrder = 0;
  let closing = false;
  let shutdown;
  if (typeof opts.onTaskError === 'function') taskErrorListeners.add(opts.onTaskError);
  if (typeof opts.onTaskDone === 'function') taskDoneListeners.add(opts.onTaskDone);

  function notifyTaskError(task) {
    if (task.state !== 'error' || task.cancelled || task.replyRequired === false) return;
    const metadata = { taskId: task.taskId, eventId: task.eventId, bridgeTaskId: task.bridgeTaskId,
      error: { code: task.error?.code }, updatedAt: task.updatedAt };
    for (const listener of taskErrorListeners) {
      // The hub may be waiting for send() to record the corresponding receipt.
      void Promise.resolve().then(() => listener(metadata)).catch(() => {});
    }
  }

  function notifyTaskDone(task) {
    if (task.state !== 'done' || task.cancelled || task.replyRequired === false) return;
    const metadata = { taskId: task.taskId, eventId: task.eventId, delivery: task.delivery, updatedAt: task.updatedAt };
    for (const listener of taskDoneListeners) {
      void Promise.resolve().then(() => listener(metadata)).catch(() => {});
    }
  }

  function queueResume(task) {
    const key = task.threadId.toLowerCase();
    const queue = resumeQueues.get(key) ?? [];
    queue.push(task);
    resumeQueues.set(key, queue);
    return key;
  }

  function drainResume(key) {
    if (closing || creatingThreads.has(key) || resumeWorkers.has(key)) return;
    const queue = resumeQueues.get(key);
    if (!queue) return;
    while (queue[0]?.settled) queue.shift();
    const task = queue[0];
    if (!task) return void resumeQueues.delete(key);
    if (!task.prepared) return;
    queue.shift();
    const run = Promise.resolve().then(async () => {
      if (closing || task.settled) return;
      try { await startResume(task); }
      catch (error) { await fail(task, bridgeError('codex/io-error', error.message)); }
      await task.finalized;
    }).finally(() => {
      resumeWorkers.delete(key);
      drainResume(key);
    });
    resumeWorkers.set(key, run);
  }

  async function atomicWrite(file, value) {
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, value, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  function persistMeta(task, required = false) {
    const meta = {
      taskId: task.taskId,
      threadId: task.threadId,
      delivery: task.delivery,
      state: task.state,
      cwd: task.cwd,
      codexBin: task.codexBin || null,
      pid: task.pid || null,
      startedAt: task.startedAt,
      updatedAt: task.updatedAt,
      ...(task.resumePhase && { resumePhase: task.resumePhase, resumeOrder: task.resumeOrder,
        eventId: task.eventId, bridgeTaskId: task.bridgeTaskId, replyRequired: task.replyRequired, timeoutMs: task.timeoutMs }),
      request: { message: task.message, title: task.title ?? null },
      reply: task.reply,
      turnEnd: task.turnEnd,
      usage: task.usage,
      note: task.note,
      fallbackMode: task.fallbackMode,
      warnings: task.warnings,
      error: task.error,
    };
    const body = `${JSON.stringify(meta, null, 2)}\n`;
    const status = JSON.stringify({ ...legacyResultView(task,false), ...(task.resumePhase && { resumePhase: task.resumePhase }) });
    const write = (task.persistChain || Promise.resolve()).then(async () => {
      await atomicWrite(task.metaPath, body);
      await atomicWrite(path.join(task.taskDir, 'status.json'), status);
    });
    task.persistChain = write.catch(err => task.ioErrors.push(`meta: ${err.message}`));
    return required ? write : task.persistChain;
  }

  function appendEvents(task, payload) {
    const line = typeof payload === 'string' ? payload : JSON.stringify(payload);
    task.eventsChain = (task.eventsChain || Promise.resolve())
      .then(() => fs.appendFile(task.eventsPath, `${line}\n`, 'utf8'))
      .catch((err) => {
        task.ioErrors.push(`events: ${err.message}`);
      });
    return task.eventsChain;
  }

  async function finish(task, state, patch = {}) {
    if (task.settled) return;
    task.settled = true;
    if (patch && typeof patch === 'object') Object.assign(task, patch);
    task.state = state;
    delete task.resumePhase;
    task.updatedAt = new Date().toISOString();
    if (task.timer && !task.resumeChildOpen) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    try {
      await task.eventsChain;
    } catch {
      /* already recorded in ioErrors */
    }
    try {
      await fs.writeFile(task.replyPath, task.reply || '', 'utf8');
    } catch (err) {
      task.ioErrors.push(`reply: ${err.message}`);
    }
    await persistMeta(task);
    notifyTaskError(task);
    notifyTaskDone(task);
    try {
      task.resolveFinal?.();
    } catch {
      /* ignore */
    }
    task.emitter.emit('settle');
  }

  function fail(task, error, extra = {}) {
    const code = error && error.code ? error.code : 'codex/error';
    const message = (error && error.message) || 'codex task failed';
    const errorPayload = { code, message, ...extra };
    if (task.stderrTail) errorPayload.stderr = tail(task.stderrTail, STDERR_KEEP);
    appendEvents(task, { type: 'client/failed', code, message, at: new Date().toISOString() });
    return finish(task, 'error', { error: errorPayload });
  }

  function killTree(task) {
    const child = task.child;
    if (!child) return;
    const pid = child.pid;
    if (process.platform === 'win32' && pid) {
      try {
        const killer = nodeSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {});
      } catch {
        /* fall through to child.kill */
      }
    }
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }

  function handleCodexEvent(task, rawLine) {
    appendEvents(task, rawLine);
    const event = parseCodexEvent(rawLine);
    if (!event) return;
    if (event.parseError) {
      task.parseErrors += 1;
      return;
    }
    if (task.settled) return;
    switch (event.type) {
      case 'thread.started': {
        if (typeof event.thread_id === 'string' && event.thread_id) {
          task.codexThreadId = event.thread_id;
        }
        break;
      }
      case 'turn.started': {
        task.turnObserved = true;
        if (task.state !== 'running') {
          task.state = 'running';
          task.updatedAt = new Date().toISOString();
          void persistMeta(task);
          if (task.eventId && task.replyRequired) {
            const metadata = { taskId: task.taskId, eventId: task.eventId, updatedAt: task.updatedAt };
            for (const listener of taskStartListeners) void Promise.resolve().then(() => listener(metadata)).catch(() => {});
          }
        }
        break;
      }
      case 'item.started':
        if (event.item?.type !== 'error') task.turnObserved = true;
        break;
      case 'item.completed': {
        const item = event.item;
        if (!item || typeof item !== 'object') break;
        if (item.type !== 'error') task.turnObserved = true;
        if (item.type === 'agent_message' && typeof item.text === 'string') {
          task.reply = item.text; // last agent message wins
        } else if (item.type === 'error') {
          // Codex reports non-fatal warnings (e.g. unrecognized config keys) as
          // error *items* while the turn keeps running: record, never fail.
          task.warnings.push({ at: new Date().toISOString(), message: item.message || 'codex warning' });
        }
        break;
      }
      case 'turn.completed': {
        task.usage = event.usage && typeof event.usage === 'object' ? event.usage : {};
        task.turnEnd = { reason: 'completed', at: new Date().toISOString() };
        void finish(task, 'done');
        break;
      }
      case 'turn.failed':
      case 'error': {
        const message =
          (event.error && event.error.message) ||
          event.message ||
          (typeof event.error === 'string' ? event.error : 'codex reported an error');
        const failure = bridgeError('codex/turn-failed', message);
        if (task.turnObserved) void fail(task, failure);
        else {
          task.resumeFailure = failure;
          task.writerConflict ||= WRITER_CONFLICT.test(message);
        }
        break;
      }
      default:
        break;
    }
  }

  async function fallbackToQueue(task) {
    const observation = { taskId: task.taskId, eventId: task.eventId, bridgeTaskId: task.bridgeTaskId,
      threadId: task.threadId, replyRequired: task.replyRequired };
    const observers = await Promise.allSettled([...queueFallbackListeners].map(listener =>
      Promise.resolve().then(() => listener(observation))));
    if (closing || task.settled) return;
    task.delivery = 'queue';
    task.fallbackMode = 'queue';
    task.timeoutMs = config.queueTimeoutMs;
    task.stderrTail = '';
    appendEvents(task, { type: 'client/transport-fallback', from: 'resume', to: 'queue', reason: 'active-writer' });
    await persistMeta(task, true);
    if (closing || task.settled) return;
    await startQueue(task);
    await task.finalized;
    if (task.state === 'queued') {
      const receipt = { ...observation, delivery: 'queue', fallbackMode: 'queue', state: 'queued', note: task.note };
      for (const observer of observers) {
        if (observer.status === 'fulfilled' && typeof observer.value === 'function') {
          void Promise.resolve().then(() => observer.value(receipt)).catch(() => {});
        }
      }
    }
  }

  async function startResume(task) {
    const bin = task.codexBin || config.codexBin;
    if (!bin) {
      return fail(
        task,
        bridgeError(
          'codex/bin-not-found',
          'codex CLI not found: pass options.codexBin or put codex.exe on PATH',
        ),
      );
    }
    if (task.resumePhase === 'waiting') {
      // A durable starting marker prevents a restart from replaying a prompt
      // whose consumption could be uncertain.
      task.resumePhase = 'starting';
      await persistMeta(task, true);
      if (closing || task.settled) return;
    }
    // NOTE: -C belongs to `codex exec` (parent); current CLI rejects it after
    // the `resume` subcommand, so it must precede `resume`. The child process
    // also starts in task.cwd as a second layer of cwd control.
    const args = ['exec'];
    if (task.cwd) args.push('-C', task.cwd);
    args.push('resume', task.threadId, '--json', '--skip-git-repo-check', '-');

    let child;
    try {
      child = config.spawn(bin, args, {
        cwd: task.cwd || config.cwd,
        env: { ...process.env, CODEX_HOME: codexHome },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return fail(task, bridgeError('codex/spawn-failed', `failed to spawn codex: ${err.message}`));
    }
    task.child = child;
    task.resumeChildOpen = true;
    const closed = new Promise(resolve => {
      const release = () => {
        task.resumeChildOpen = false;
        clearTimeout(task.timer);
        task.timer = null;
        resolve();
      };
      child.once('close', release);
      child.once('error', () => { if (!child.pid) release(); });
    });
    task.pid = child.pid || null;
    task.spawnedAt = new Date().toISOString();
    void persistMeta(task);

    const decoder = new LineDecoder();
    child.stdout?.on('data', (chunk) => {
      let lines;
      try {
        lines = decoder.push(chunk);
      } catch (err) {
        task.ioErrors.push(`stdout-decode: ${err.message}`);
        return;
      }
      for (const line of lines) handleCodexEvent(task, line);
    });
    child.stdout?.on('error', (err) => task.ioErrors.push(`stdout: ${err.message}`));
    child.stderr?.on('data', (chunk) => {
      const stderr = task.stderrTail + chunk.toString('utf8');
      task.writerConflict ||= WRITER_CONFLICT.test(stderr);
      task.stderrTail = tail(stderr, STDERR_KEEP);
    });
    child.stderr?.on('error', () => {});
    child.on('error', (err) => {
      void fail(task, bridgeError('codex/spawn-failed', `codex process error: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      const rest = decoder.flush();
      if (rest) handleCodexEvent(task, rest);
      if (task.settled) return;
      if (!signal && !task.turnObserved && task.writerConflict && (code !== 0 || task.resumeFailure)) {
        void fallbackToQueue(task).catch(error => fail(task, bridgeError('codex/io-error', error.message)));
        return;
      }
      if (task.resumeFailure) {
        void fail(task, task.resumeFailure);
        return;
      }
      if (code === 0) {
        if (!task.turnEnd) {
          task.turnEnd = {
            reason: 'process-exit',
            exitCode: 0,
            at: new Date().toISOString(),
          };
        }
        void finish(task, 'done');
        return;
      }
      void fail(
        task,
        bridgeError(
          'codex/process-exit',
          `codex exec exited with code ${code}${signal ? ` (signal ${signal})` : ''}`,
        ),
        { exitCode: code, signal: signal || null },
      );
    });

    // Prompt goes over stdin as UTF-8.
    try {
      child.stdin?.on('error', () => {});
      child.stdin?.end(Buffer.from(`${task.message}\n`, 'utf8'));
    } catch (err) {
      task.ioErrors.push(`stdin: ${err.message}`);
    }

    task.timer = setTimeout(() => {
      killTree(task);
      if (task.settled) return;
      task.timedOut = true;
      void fail(
        task,
        bridgeError(
          'codex/timeout',
          `codex exec resume did not finish within ${task.timeoutMs}ms`,
        ),
      );
    }, task.timeoutMs);
    return closed;
  }

  async function startQueue(task) {
    const bin = task.codexBin || config.codexBin;
    if (!bin) {
      return fail(
        task,
        bridgeError(
          'codex/bin-not-found',
          'codex CLI not found: pass options.codexBin or put codex.exe on PATH',
        ),
      );
    }
    let child;
    try {
      child = config.spawn(bin, ['queue', '--thread', task.threadId, '--message', task.message], {
        cwd: task.cwd || config.cwd,
        env: { ...process.env, CODEX_HOME: codexHome },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return fail(task, bridgeError('codex/spawn-failed', `failed to spawn codex: ${err.message}`));
    }
    task.child = child;
    task.pid = child.pid || null;
    task.spawnedAt = new Date().toISOString();
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout = tail(stdout + chunk.toString('utf8'), 8_000);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = tail(stderr + chunk.toString('utf8'), 8_000);
    });
    child.on('error', (err) => {
      void fail(task, bridgeError('codex/spawn-failed', `codex process error: ${err.message}`));
    });
    const timer = setTimeout(() => {
      if (task.settled) return;
      stderr = tail(`${stderr}\n[client] queue command timed out`, 8_000);
      void fail(task, bridgeError('codex/timeout', `codex queue did not finish within ${task.timeoutMs}ms`));
      killTree(task);
    }, task.timeoutMs);
    task.timer = timer;
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (task.settled) return;
      task.stderrTail = tail(stderr, STDERR_KEEP);
      const queued = /Queued message\s+\S+\s+for thread/i.test(stdout);
      if (code === 0 && queued) {
        task.note = task.fallbackMode === 'queue' ? WRITER_QUEUE_NOTE
          : 'queued only: Codex consumes it when the target thread is open in the Codex TUI/Desktop app';
        appendEvents(task, { type: 'client/queue', ok: true, stdout: tail(stdout, 2000) });
        return finish(task, 'queued');
      }
      appendEvents(task, {
        type: 'client/queue',
        ok: false,
        stdout: tail(stdout, 2000),
        stderr: tail(stderr, 2000),
      });
      return fail(
        task,
        bridgeError(
          'codex/queue-failed',
          code === 0
            ? 'codex queue did not confirm the queued message'
            : `codex queue exited with code ${code}${signal ? ` (signal ${signal})` : ''}`,
        ),
        { exitCode: code, signal: signal || null },
      );
    });
    return undefined;
  }

  async function prepareTask(task) {
    await fs.mkdir(task.taskDir, { recursive: true });
    await appendEvents(task, {
      type: 'client/send',
      taskId: task.taskId,
      threadId: task.threadId,
      delivery: task.delivery,
      at: task.startedAt,
      title: task.title ?? null,
      messageLength: task.message.length,
    });
    await persistMeta(task, true);
  }

  function createTask(fields) {
    const taskId = fields.taskId ?? makeTaskId();
    const taskDir = path.join(config.logDir, taskId);
    const task = {
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: 'queued', reply: '', usage: null, turnEnd: null, error: null, note: null,
      child: null, pid: null, timer: null, settled: false, parseErrors: 0,
      warnings: [], ioErrors: [], stderrTail: '',
      ...fields,
      taskId, taskDir, codexBin: config.codexBin,
      metaPath: path.join(taskDir, 'meta.json'),
      eventsPath: path.join(taskDir, 'events.jsonl'),
      replyPath: path.join(taskDir, 'reply.txt'),
      emitter: new EventEmitter(),
    };
    task.finalized = new Promise(resolve => { task.resolveFinal = resolve; });
    tasks.set(taskId, task);
    return task;
  }

  function snapshot(task) {
    return {
      taskId: task.taskId,
      threadId: task.threadId,
      delivery: task.delivery,
      state: task.state,
      reply: task.reply || '',
      turnEnd: task.turnEnd || null,
      usage: task.usage || null,
      error: task.error || null,
      note: task.note || null,
      ...(task.fallbackMode && { fallbackMode: task.fallbackMode }),
      startedAt: task.startedAt,
      updatedAt: task.updatedAt,
      cwd: task.cwd,
      taskDir: task.taskDir,
    };
  }

  async function readTaskFromDisk(taskId) {
    if (!safeTaskDirName(taskId)) return null;
    const taskDir = path.join(config.logDir, taskId);
    let meta;
    try {
      meta = JSON.parse(await fs.readFile(path.join(taskDir, 'meta.json'), 'utf8'));
    } catch {
      return null;
    }
    if (!meta || meta.taskId !== taskId) return null;
    let reply = typeof meta.reply === 'string' ? meta.reply : '';
    if (isTerminal(meta.state)) {
      try {
        reply = await fs.readFile(path.join(taskDir, 'reply.txt'), 'utf8');
      } catch {
        /* keep meta.reply */
      }
    }
    return {
      taskId: meta.taskId,
      threadId: meta.threadId,
      delivery: meta.delivery,
      state: meta.state,
      reply,
      turnEnd: meta.turnEnd || null,
      usage: meta.usage || null,
      error: meta.error || null,
      note: meta.note || null,
      ...(meta.fallbackMode && { fallbackMode: meta.fallbackMode }),
      startedAt: meta.startedAt,
      updatedAt: meta.updatedAt,
      cwd: meta.cwd,
      taskDir,
    };
  }

  function getTask(taskId) {
    if (typeof taskId !== 'string' || !taskId) {
      throw bridgeError('codex/bad-request', 'taskId is required');
    }
    return tasks.get(taskId) || null;
  }

  const client = {
    async recoverPendingResumes() {
      const entries = await fs.readdir(config.logDir, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const directories = entries.filter(entry => entry.isDirectory() && /^cx_[a-z0-9_]+$/u.test(entry.name));
      const pending = await mapLimit(directories, LIST_CONCURRENCY, async ({ name }) => {
        const taskDir = path.join(config.logDir, name);
        const status = await fs.readFile(path.join(taskDir, 'status.json'), 'utf8').then(JSON.parse).catch(() => null);
        if (!status?.resumePhase || isTerminal(status.state)) return null;
        const meta = await fs.readFile(path.join(taskDir, 'meta.json'), 'utf8').then(JSON.parse).catch(() => null);
        if (meta?.taskId !== name || (meta.delivery !== 'resume' && meta.fallbackMode !== 'queue') || !['waiting', 'starting'].includes(meta.resumePhase) ||
            isTerminal(meta.state) || tasks.has(name) || typeof meta.threadId !== 'string' ||
            typeof meta.request?.message !== 'string' || !Number.isSafeInteger(meta.resumeOrder)) return null;
        return meta;
      });
      for (const meta of pending.filter(Boolean).sort((a, b) => a.resumeOrder - b.resumeOrder)) {
        const task = createTask({
          taskId: meta.taskId, threadId: meta.threadId, delivery: meta.delivery, cwd: meta.cwd,
          title: meta.request.title, message: meta.request.message, replyRequired: meta.replyRequired, eventId: meta.eventId,
          bridgeTaskId: meta.bridgeTaskId, fallbackMode: meta.fallbackMode,
          startedAt: meta.startedAt, updatedAt: meta.updatedAt,
          timeoutMs: meta.timeoutMs ?? config.resumeTimeoutMs, resumePhase: meta.resumePhase,
          resumeOrder: meta.resumeOrder, prepared: true,
        });
        resumeOrder = Math.max(resumeOrder, task.resumeOrder);
        if (task.resumePhase === 'waiting') queueResume(task);
        else await fail(task, bridgeError('codex/interrupted-uncertain', 'Hub 重启时投递可能已经开始，请先核对目标会话。'));
      }
      for (const key of resumeQueues.keys()) drainResume(key);
    },
    onTaskError(listener) {
      taskErrorListeners.add(listener);
      return () => taskErrorListeners.delete(listener);
    },
    onTaskDone(listener) {
      taskDoneListeners.add(listener);
      return () => taskDoneListeners.delete(listener);
    },
    onTaskStart(listener) {
      taskStartListeners.add(listener);
      return () => taskStartListeners.delete(listener);
    },
    onQueueFallback(listener) {
      queueFallbackListeners.add(listener);
      return () => queueFallbackListeners.delete(listener);
    },
    async queueMessageConsumed(threadId, eventId) {
      const file = await this.findRolloutPath(threadId);
      if (!file) return false;
      let consumed = false;
      const detect = codexTurnEnd(eventId, () => { consumed = true; });
      const stream = createReadStream(file, { encoding: 'utf8' });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.includes(eventId)) continue;
          let record;
          try { record = JSON.parse(line); } catch { continue; }
          detect(record);
          if (consumed) return true;
        }
        return false;
      } finally {
        stream.destroy();
      }
    },
    async findRolloutPath(threadId) {
      const id = threadId.toLowerCase();
      const matches = (await collectRolloutFiles(config.sessionsDir)).filter(file => threadIdFromFilename(file) === id);
      return matches.sort((a, b) => path.basename(b).localeCompare(path.basename(a)))[0];
    },
    modelDefaults() {
      return codexDefaults(config.configFile);
    },
    modelCatalog() {
      return codexCatalog(config.modelsCache);
    },
    async createSession({ model, reasoningEffort, prompt, cwd = config.cwd }) {
      if (closing || !config.codexBin) throw bridgeError('codex/cli-not-found', 'Codex CLI 不可用');
      const args = ['exec', ...(cwd ? ['-C', cwd] : []), '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never'];
      if (model) args.push('--model=' + model);
      if (reasoningEffort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(reasoningEffort));
      args.push('-');
      return new Promise((resolve, reject) => {
        let child;
        try {
          child = config.spawn(config.codexBin, args, {
            cwd, env: { ...process.env, CODEX_HOME: codexHome },
            windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
          });
        } catch {
          reject(bridgeError('codex/cli-unavailable', '无法启动 Codex CLI'));
          return;
        }
        sessionChildren.add(child);
        let threadId;
        const releaseCreation = () => {
          clearTimeout(timeout);
          sessionChildren.delete(child);
          if (threadId) {
            creatingThreads.delete(threadId);
            drainResume(threadId);
          }
        };
        let timeout = setTimeout(() => {
          child.kill();
          reject(bridgeError('codex/create-uncertain', 'Codex 未在时限内报告新线程编号，请先核对宿主会话'));
        }, Math.min(config.queueTimeoutMs, 25_000));
        let pending = '';
        child.stdout?.setEncoding('utf8').on('data', chunk => {
          pending += chunk;
          let next;
          while ((next = pending.indexOf('\n')) >= 0) {
            const record = parseCodexEvent(pending.slice(0, next));
            pending = pending.slice(next + 1);
            const id = record?.thread_id;
            if (!threadId && record?.type === 'thread.started' && typeof id === 'string' &&
                /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id)) {
              clearTimeout(timeout);
              timeout = setTimeout(() => child.kill(), config.resumeTimeoutMs);
              threadId = id.toLowerCase();
              creatingThreads.add(threadId);
              createdThreads.set(threadId, { cwd });
              if (createdThreads.size > 200) createdThreads.delete(createdThreads.keys().next().value);
              resolve({ sessionId: id });
            }
          }
          if (pending.length > 1024 * 1024) pending = '';
        });
        child.on('error', () => {
          releaseCreation();
          reject(bridgeError('codex/cli-unavailable', '无法启动 Codex CLI'));
        });
        child.on('close', () => {
          releaseCreation();
          reject(bridgeError('codex/create-failed', 'Codex CLI 退出前未报告新线程编号'));
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end(prompt || '请确认会话已就绪，先等待后续任务。');
      });
    },
    close() {
      if (shutdown) return shutdown;
      closing = true;
      for (const child of sessionChildren) child.kill();
      const active = [...tasks.values()];
      shutdown = Promise.all([
        ...resumeWorkers.values(),
        ...active.map(async task => {
          await task.preparation?.catch(() => {});
          if (task.resumeChildOpen) killTree(task);
          if (!task.settled) {
            if (task.resumePhase === 'waiting') {
              task.resolveFinal();
              task.emitter.emit('settle');
            } else {
              if (!task.resumeChildOpen) killTree(task);
              await fail(task, bridgeError('codex/interrupted', 'Agent Bridge Hub stopped'));
            }
          }
          return task.finalized;
        }),
      ]);
      return shutdown;
    },
    codexBin: config.codexBin,
    get available() {
      return Boolean(config.codexBin);
    },
    cwd: config.cwd,
    logDir: config.logDir,
    sessionsDir: config.sessionsDir,

    /**
     * List resumable Codex threads, newest first.
     * @param {{cwd?:string, limit?:number, all?:boolean, threadId?:string}} [params]
     *  - cwd: exact (case-insensitive) cwd filter. Defaults to the client cwd.
     *  - all: true disables the cwd filter and lists every thread.
     *  - limit: default 10, clamped to 1..200.
     *  - threadId: exact match, applied before the limit.
     * @returns {Promise<Array<{threadId:string,cwd:string|null,title:string|null,updatedAt:string,rolloutPath:string}>>}
     */
    async listThreads(params = {}) {
      const { cwd, limit, all, threadId: requestedId, modelMetadata } = params && typeof params === 'object' ? params : {};
      const threadFilter = requestedId?.toLowerCase();
      let wanted = null;
      if (!all) {
        if (typeof cwd === 'string' && cwd) wanted = normalizePathForCompare(cwd);
        else if (config.cwd) wanted = normalizePathForCompare(config.cwd);
      }
      const max = Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 10, 1), 200);

      // title/updated_at index (may be absent on fresh installs)
      const titles = new Map();
      try {
        const raw = await fs.readFile(config.indexFile, 'utf8');
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line);
            if (entry && typeof entry.id === 'string') {
              titles.set(entry.id.toLowerCase(), {
                title: typeof entry.thread_name === 'string' ? entry.thread_name : null,
                updatedAt: asIsoString(entry.updated_at),
              });
            }
          } catch {
            /* skip malformed index lines */
          }
        }
      } catch {
        /* index optional */
      }

      const files = (await collectRolloutFiles(config.sessionsDir)).filter(file => !threadFilter ||
        !threadIdFromFilename(file) || threadIdFromFilename(file) === threadFilter);
      const records = await mapLimit(files, LIST_CONCURRENCY, async (filePath) => {
        let mtimeMs = 0;
        try {
          mtimeMs = (await fs.stat(filePath)).mtimeMs;
        } catch {
          return null;
        }
        const first = await readFirstLine(filePath);
        if (!first) return null;
        let entry;
        try {
          entry = JSON.parse(first);
        } catch {
          return null;
        }
        if (!entry || entry.type !== 'session_meta' || !entry.payload) return null;
        const payload = entry.payload;
        const threadId = String(payload.id || payload.session_id || threadIdFromFilename(filePath) || '');
        if (!threadId || (threadFilter && threadId.toLowerCase() !== threadFilter)) return null;
        if (payload.thread_source === 'subagent' || (payload.source && payload.source.subagent)) return null;
        const threadCwd =
          typeof payload.cwd === 'string'
            ? payload.cwd
            : Array.isArray(payload.runtime_workspace_roots) && typeof payload.runtime_workspace_roots[0] === 'string'
              ? payload.runtime_workspace_roots[0]
              : null;
        const indexEntry = titles.get(threadId.toLowerCase());
        const updatedAt = (indexEntry && indexEntry.updatedAt) || new Date(mtimeMs).toISOString();
        return {
          threadId,
          cwd: threadCwd,
          title: indexEntry?.title || (typeof payload.title === 'string' ? payload.title : null),
          updatedAt,
          rolloutPath: filePath,
          source: typeof payload.source === 'string' ? payload.source : undefined,
          createdAt: asIsoString(payload.timestamp) || asIsoString(entry.timestamp),
          modelHeader: payload,
          _mtimeMs: mtimeMs,
        };
      });

      const deduped = new Map();
      for (const record of records) {
        if (!record) continue;
        if (wanted && normalizePathForCompare(record.cwd) !== wanted) continue;
        const key = record.threadId.toLowerCase();
        const existing = deduped.get(key);
        if (!existing || Date.parse(record.updatedAt) > Date.parse(existing.updatedAt)) {
          deduped.set(key, record);
        }
      }
      const selected = [...deduped.values()]
        .sort((a, b) => {
          const delta = Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
          if (delta !== 0 && Number.isFinite(delta)) return delta;
          return b._mtimeMs - a._mtimeMs;
        })
        .slice(0, max);
      const defaults = modelMetadata ? await client.modelDefaults() : undefined;
      return mapLimit(selected, LIST_CONCURRENCY, async record => ({
          threadId: record.threadId,
          cwd: record.cwd,
          title: record.title,
          updatedAt: record.updatedAt,
          rolloutPath: record.rolloutPath,
          ...(record.source && { source: record.source }),
          ...(modelMetadata && await codexModel(record.rolloutPath, record.modelHeader, defaults)),
        }));
    },

    async deliveryForThread(threadId, preferred = 'queue') {
      const id = threadId.toLowerCase();
      const [thread] = await client.listThreads({ all: true, threadId, limit: 1 });
      const created = createdThreads.get(id);
      const exec = Boolean(created || thread?.source === 'exec');
      if (preferred === 'resume' || exec) return { delivery: 'resume', cwd: thread?.cwd ?? created?.cwd, exec };
      return { delivery: 'queue' };
    },

    /**
     * Start a task without waiting for it to finish.
     * @param {{threadId:string, message:string, title?:string, cwd?:string,
     *          delivery?:'resume'|'queue', timeoutMs?:number}} params
     */
    async send(params = {}, resolvedDelivery) {
      if (closing) throw bridgeError('codex/interrupted', 'Agent Bridge Hub stopped');
      const p = params && typeof params === 'object' ? params : {};
      const threadId = typeof p.threadId === 'string' ? p.threadId.trim() : '';
      const message = typeof p.message === 'string' ? p.message : '';
      if (!threadId) throw bridgeError('codex/bad-request', 'threadId is required');
      if (!message.trim()) throw bridgeError('codex/bad-request', 'message is required');
      if (p.delivery && p.delivery !== 'resume' && p.delivery !== 'queue') {
        throw bridgeError('codex/bad-request', `unsupported delivery: ${p.delivery}`);
      }
      const destination = resolvedDelivery ?? (p.delivery === 'queue'
        ? await client.deliveryForThread(threadId) : { delivery: 'resume' });
      const { delivery } = destination;
      if (closing) throw bridgeError('codex/interrupted', 'Agent Bridge Hub stopped');
      const task = createTask({
        delivery,
        threadId,
        eventId: p.eventId,
        bridgeTaskId: p.bridgeTaskId,
        replyRequired: p.replyRequired !== false,
        message,
        title: typeof p.title === 'string' ? p.title : null,
        cwd: typeof p.cwd === 'string' && p.cwd ? path.resolve(p.cwd) : destination.cwd ?? config.cwd,
        ...(delivery === 'resume' && p.durableResume && { resumePhase: 'waiting', resumeOrder: ++resumeOrder }),
        timeoutMs:
          Number.isFinite(p.timeoutMs) && p.timeoutMs > 0
            ? p.timeoutMs
            : delivery === 'queue'
              ? config.queueTimeoutMs
              : config.resumeTimeoutMs,
      });
      const threadKey = delivery === 'resume' ? queueResume(task) : undefined;
      pruneTasks();

      try {
        task.preparation = prepareTask(task);
        await task.preparation;
        task.prepared = true;
      } catch (err) {
        await fail(task, bridgeError('codex/io-error', `failed to prepare task directory: ${err.message}`));
        if (threadKey) drainResume(threadKey);
        throw bridgeError('codex/io-error', task.error.message, { taskId: task.taskId });
      }

      if (threadKey) drainResume(threadKey);
      else {
        // Desktop queue mode waits for the CLI acknowledgement only.
        if (!task.settled && !closing) void startQueue(task).catch(err => fail(task, err));
        await task.finalized;
        if (task.state === 'error') throw bridgeError(task.error?.code ?? 'codex/queue-failed',task.error?.message ?? 'queue transport failed',{taskId:task.taskId});
      }

      return {
        taskId: task.taskId,
        threadId: task.threadId,
        state: task.state,
        delivery: task.delivery,
        startedAt: task.startedAt,
        taskDir: task.taskDir,
      };
    },

    /**
     * Block until the task reaches a terminal state or waitMs elapses.
     * Uses the task's settle event plus a 250ms safety poll (never a tight loop).
     * @param {{taskId:string, waitMs?:number}} params
     */
    async wait(params = {}) {
      const p = params && typeof params === 'object' ? params : {};
      const waitMs = clampWait(p.waitMs);
      const deadline = Date.now() + waitMs;
      const task = getTask(p.taskId);
      if (!task) {
        const fromDisk = await readTaskFromDisk(p.taskId);
        if (!fromDisk) throw bridgeError('codex/task-not-found', `unknown taskId: ${p.taskId}`);
        if (isTerminal(fromDisk.state)) return fromDisk;
        return waitOnDisk(p.taskId, fromDisk, deadline, waitMs);
      }

      if (isTerminal(task.state)) {
        if (task.finalized) await task.finalized;
        return snapshot(task);
      }

      await new Promise((resolve) => {
        let done = false;
        let interval = null;
        let timer = null;
        const cleanup = () => {
          if (interval) clearInterval(interval);
          if (timer) clearTimeout(timer);
          task.emitter.removeListener('settle', onSettle);
        };
        const settle = () => {
          if (done) return;
          done = true;
          cleanup();
          resolve();
        };
        const onSettle = () => settle();
        task.emitter.once('settle', onSettle);
        interval = setInterval(() => {
          if (done) return;
          if (isTerminal(task.state)) {
            if (task.finalized) task.finalized.then(settle, settle);
            else settle();
          }
        }, POLL_INTERVAL_MS);
        timer = setTimeout(settle, waitMs);
      });
      return snapshot(task);
    },

    /** Non-blocking snapshot, from memory or from the on-disk task record. */
    async status(params = {}) {
      const p = params && typeof params === 'object' ? params : {};
      const task = getTask(p.taskId);
      if (p.metadataOnly === true) {
        if (task) return legacyResultView(snapshot(task),false);
        if (!safeTaskDirName(p.taskId)) throw bridgeError('codex/bad-request','invalid taskId');
        try {
          const meta=JSON.parse(await fs.readFile(path.join(config.logDir,p.taskId,'status.json'),'utf8'));
          if(meta.taskId!==p.taskId)throw Error('task identity mismatch');
          return legacyResultView(meta,false);
        } catch(error) {
          if(error.code!=='ENOENT')throw error;
          try { await fs.access(path.join(config.logDir,p.taskId,'meta.json')); }
          catch { throw bridgeError('codex/task-not-found','unknown taskId'); }
          return {taskId:p.taskId,state:'unknown',reply:null,readPolicy:'push-only-until-closed',archiveAvailable:false,nextAction:'旧记录没有独立元数据；未读取旧正文文件。等待主动消息并完成实际验收。'};
        }
      }
      if (task) return snapshot(task);
      const fromDisk = await readTaskFromDisk(p.taskId);
      if (!fromDisk) throw bridgeError('codex/task-not-found', `unknown taskId: ${p.taskId}`);
      return fromDisk;
    },

    /** Kill a running task (child process tree) and mark it as error. */
    async cancel(params = {}) {
      const p = params && typeof params === 'object' ? params : {};
      const task = getTask(p.taskId);
      if (!task) {
        const fromDisk = await readTaskFromDisk(p.taskId);
        if (!fromDisk) throw bridgeError('codex/task-not-found', `unknown taskId: ${p.taskId}`);
        return fromDisk; // already finished before a restart
      }
      if (!task.settled) {
        task.cancelled = true;
        await fail(task, bridgeError('codex/cancelled', 'task cancelled by caller'));
        killTree(task);
        if (task.delivery === 'resume') drainResume(task.threadId.toLowerCase());
      }
      return snapshot(task);
    },

    /** Read raw events for a task (debugging / UI). */
    async events(params = {}) {
      const p = params && typeof params === 'object' ? params : {};
      if (!safeTaskDirName(p.taskId)) throw bridgeError('codex/bad-request', 'invalid taskId');
      try {
        const raw = await fs.readFile(path.join(config.logDir, p.taskId, 'events.jsonl'), 'utf8');
        return raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return { type: 'client/raw', line };
            }
          });
      } catch (err) {
        throw bridgeError('codex/task-not-found', `no events for taskId ${p.taskId}: ${err.message}`);
      }
    },
  };

  async function waitOnDisk(taskId, initial, deadline, waitMs) {
    let current = initial;
    const pollMs = Math.min(POLL_INTERVAL_MS, Math.max(waitMs, POLL_INTERVAL_MS));
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(remaining, 0))));
      const next = await readTaskFromDisk(taskId);
      if (next) current = next;
      if (isTerminal(current.state)) return current;
    }
    return current;
  }

  function pruneTasks() {
    if (tasks.size <= MAX_TERMINAL_TASKS) return;
    for (const [id, task] of tasks) {
      if (tasks.size <= MAX_TERMINAL_TASKS) break;
      if (task.settled) tasks.delete(id);
    }
  }

  return client;
}

// Internal helpers exposed for the test suite only (not part of the public
// plugin API; index.js must rely on createCodexClient()).
export const __internals = {
  LineDecoder,
  parseCodexEvent,
  resolveCodexBin,
  readFirstLine,
  normalizePathForCompare,
  DEFAULT_RESUME_TIMEOUT_MS,
  MAX_WAIT_MS,
};
