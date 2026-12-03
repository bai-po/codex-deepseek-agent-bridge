import { watchFile, unwatchFile } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const END_EVENTS = new Set(['task_complete', 'turn_aborted', 'turn.completed', 'turn.failed']);
const START_EVENTS = new Set(['task_started', 'turn_started', 'turn.started']);

export function antigravityTranscriptPath(sessionId, brainDir) {
  if (!/^[\w-]+$/u.test(sessionId)) return undefined;
  return join(brainDir || process.env.AGENT_BRIDGE_ANTIGRAVITY_BRAIN_DIR ||
    join(homedir(), '.gemini', 'antigravity', 'brain'), sessionId, '.system_generated', 'logs', 'transcript.jsonl');
}

export function antigravityTurnEnd(record) {
  if (record?.type !== 'PLANNER_RESPONSE' || record.status !== 'DONE') return undefined;
  if (record.tool_calls != null && (!Array.isArray(record.tool_calls) || record.tool_calls.length)) return undefined;
  return typeof record.step_index === 'number' || typeof record.step_index === 'string'
    ? `step:${record.step_index}`
    : true;
}

export function codexTurnEnd(eventId, onConsumed) {
  const marker = ` event=${eventId} `;
  let consumed = false;
  let active = false;
  let turnId;
  const completed = new Set();
  const containsMarker = value => typeof value === 'string'
    ? value.includes(marker)
    : Array.isArray(value) && value.some(item => containsMarker(item?.text ?? item));
  return record => {
    const event = record?.type === 'event_msg' || record?.type === 'response_item' ? record.payload : record;
    const type = event?.type;
    const id = event?.turn_id ?? event?.turnId ?? event?.turn?.id;
    if (START_EVENTS.has(type)) {
      if (id && completed.has(id)) return;
      active = true;
      turnId = id;
    }
    const item = event?.item;
    const userText = type === 'user_message' ? event.message ?? event.content
      : type === 'message' && event.role === 'user' ? event.content
      : type === 'item_completed' && ['user_message', 'userMessage', 'UserMessage'].includes(item?.type) ? item.content
      : undefined;
    if (userText !== undefined) {
      if (!consumed && containsMarker(userText)) {
        consumed = true;
        onConsumed?.(record.timestamp);
      }
      if (consumed && !(id && completed.has(id))) {
        active = true;
        if (id) turnId = id;
      }
    }
    if (!consumed || !active || !END_EVENTS.has(type) || (id && (completed.has(id) || (turnId && turnId !== id)))) {
      return undefined;
    }
    const ended = id ?? turnId;
    if (ended) completed.add(ended);
    active = false;
    turnId = undefined;
    return ended ? `turn:${ended}` : true;
  };
}

async function fileStats(file) {
  if (!file) return undefined;
  try { return await stat(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Capture EOF before dispatch. Read only complete JSONL records appended after it. */
export async function prepareTurnWatch(locate, detect, onError) {
  let file = await locate();
  let previous = await fileStats(file);
  let position = previous?.size ?? 0;
  let partial = Buffer.alloc(0);
  let skipLine = false;
  return onTurnEnd => {
    let closed = false;
    let reading = false;
    let dirty = false;
    let searchTimer;

    async function drain() {
      dirty = true;
      if (reading || closed) return;
      reading = true;
      try {
        while (dirty && !closed) {
          dirty = false;
          const current = await fileStats(file);
          if (!current) continue;
          if (current.size < position || (previous && (previous.ino !== current.ino || previous.dev !== current.dev))) {
            position = 0;
            partial = Buffer.alloc(0);
            skipLine = false;
          }
          previous = current;
          if (position >= current.size) continue;
          const handle = await open(file, 'r');
          try {
            const buffer = Buffer.alloc(CHUNK_BYTES);
            while (position < current.size && !closed) {
              const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, current.size - position), position);
              if (!bytesRead) break;
              const chunkStart = position;
              position += bytesRead;
              let start = 0;
              for (let end = buffer.indexOf(10); end >= 0 && end < bytesRead; end = buffer.indexOf(10, start)) {
                if (!skipLine && partial.length + end - start <= MAX_LINE_BYTES) {
                  let record;
                  try { record = JSON.parse(Buffer.concat([partial, buffer.subarray(start, end)]).toString('utf8')); }
                  catch { /* A malformed line has no turn metadata. */ }
                  const signal = detect(record);
                  if (signal) onTurnEnd(signal === true ? `byte:${current.ino}:${chunkStart + end}` : signal, record);
                }
                start = end + 1;
                partial = Buffer.alloc(0);
                skipLine = false;
              }
              if (start < bytesRead && !skipLine) {
                skipLine = partial.length + bytesRead - start > MAX_LINE_BYTES;
                partial = skipLine ? Buffer.alloc(0) : Buffer.concat([partial, buffer.subarray(start, bytesRead)]);
              }
            }
          } finally {
            await handle.close();
          }
        }
      } catch (error) {
        if (!closed && error.code !== 'ENOENT') onError(error);
      } finally {
        reading = false;
      }
    }

    async function attach() {
      if (!file) {
        try { file = await locate(); } catch (error) { onError(error); }
      }
      if (closed) return;
      if (file) {
        watchFile(file, { interval: 250, persistent: false }, drain);
        void drain();
      } else {
        searchTimer = setTimeout(attach, 2000);
        searchTimer.unref?.();
      }
    }

    void attach();
    return () => {
      closed = true;
      clearTimeout(searchTimer);
      if (file) unwatchFile(file, drain);
    };
  };
}
