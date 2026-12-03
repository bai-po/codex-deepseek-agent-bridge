import { open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { antigravityTranscriptPath } from './turn-watch.mjs';

export const REASONING_EFFORTS = Object.freeze({
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  deepseek: [],
  antigravity: [],
});

const label = value => typeof value === 'string' && value.trim() && value.length <= 160 ? value.trim() : undefined;

export function modelFields(item = {}) {
  if (!item || typeof item !== 'object') return {};
  const model = label(item.model) ?? label(item.model?.id) ?? label(item.model?.name) ?? label(item.modelId) ?? label(item.model_id);
  const reasoningEffort = label(item.reasoningEffort) ?? label(item.reasoning_effort) ??
    label(item.modelReasoningEffort) ?? label(item.model_reasoning_effort) ?? label(item.effort) ?? label(item.reasoning?.effort);
  return { model, reasoningEffort };
}

export function dshModel(item) {
  if (!item || typeof item !== 'object') return {};
  const selection = item.projections?.values?.modelSelection;
  return [selection?.next, selection?.lastUsed, item, item.session, item.header, item.config, item.settings, item.agent].filter(Boolean)
    .map(modelFields).reduce((found, fields) => ({
      model: found.model ?? fields.model,
      reasoningEffort: found.reasoningEffort ?? fields.reasoningEffort,
    }), {});
}

export async function dshCatalog(controller) {
  if (typeof controller?.modelCatalog !== 'function') return [];
  const catalog = await controller.modelCatalog();
  return (catalog?.groups ?? []).flatMap(group => (group.models ?? []).map(item => ({
    side: 'deepseek', provider: label(group.id), model: label(item.id),
    reasoningEfforts: (item.reasoning?.efforts ?? []).map(effort => label(effort.id)).filter(Boolean),
  }))).filter(item => item.model);
}

/** Read recent complete records backwards, without loading a whole conversation. */
export async function* recentJsonl(file, byteLimit = 4 * 1024 * 1024) {
  if (!file) return;
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return;
  try {
    let { size: position } = await handle.stat();
    const floor = Math.max(0, position - byteLimit);
    let carry = Buffer.alloc(0);
    while (position > floor) {
      const length = Math.min(64 * 1024, position - floor);
      position -= length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      const block = Buffer.concat([buffer.subarray(0, bytesRead), carry]);
      let end = block.length;
      for (let at = block.lastIndexOf(10); at >= 0; at = at > 0 ? block.lastIndexOf(10, at - 1) : -1) {
        const row = parseRow(block.subarray(at + 1, end));
        if (row) yield row;
        end = at;
      }
      carry = block.subarray(0, end);
    }
    if (floor === 0) {
      const row = parseRow(carry);
      if (row) yield row;
    }
  } finally { await handle.close(); }
}

function parseRow(bytes) {
  if (!bytes.length) return undefined;
  try { return JSON.parse(bytes.toString('utf8')); } catch { return undefined; }
}

export async function codexDefaults(file) {
  const source = await readFile(file, 'utf8').catch(() => '');
  const fields = {};
  for (const line of source.split(/\r?\n/u)) {
    if (/^\s*\[/u.test(line)) break;
    const match = /^\s*(model|model_reasoning_effort)\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/u.exec(line);
    if (match) fields[match[1]] = match[2] ?? match[3];
  }
  return modelFields(fields);
}

export async function codexCatalog(file) {
  const cache = await readFile(file, 'utf8').then(JSON.parse).catch(() => undefined);
  if (!Array.isArray(cache?.models)) return [];
  return cache.models.slice(0, 500).map(item => ({
    side: 'codex', source: 'cache', model: label(item?.slug), displayName: label(item?.display_name),
    reasoningEfforts: (Array.isArray(item?.supported_reasoning_levels) ? item.supported_reasoning_levels : [])
      .map(level => label(level?.effort)).filter(Boolean),
  })).filter(item => item.model);
}

export async function codexModel(file, header = {}, defaults = {}) {
  let sessionMeta = modelFields(header);
  let model;
  let reasoningEffort;
  for await (const row of recentJsonl(file, 16 * 1024 * 1024)) {
    if (row.type === 'turn_context') {
      const fields = modelFields(row.payload);
      const collaboration = modelFields(row.payload?.collaboration_mode?.settings);
      model ??= fields.model ?? collaboration.model;
      reasoningEffort ??= fields.reasoningEffort ?? collaboration.reasoningEffort;
      if (model && reasoningEffort) break;
    } else if (row.type === 'session_meta') sessionMeta = modelFields(row.payload);
  }
  return { model: model ?? sessionMeta.model ?? defaults.model,
    reasoningEffort: reasoningEffort ?? sessionMeta.reasoningEffort ?? defaults.reasoningEffort };
}

export async function antigravityModel(sessionId, brainDir) {
  for await (const row of recentJsonl(antigravityTranscriptPath(sessionId, brainDir))) {
    if (row.type !== 'PLANNER_RESPONSE') continue;
    const fields = modelFields(row);
    if (fields.model) return fields;
  }
  return {};
}

export async function antigravitySessions(brainDir) {
  if (!brainDir) return [];
  const entries = await readdir(brainDir, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory() && /^[\w-]+$/u.test(entry.name)).map(entry => entry.name);
}

export function defaultBrainDir(homedir) {
  return process.env.AGENT_BRIDGE_ANTIGRAVITY_BRAIN_DIR || join(homedir, '.gemini', 'antigravity', 'brain');
}
