import { randomUUID } from 'node:crypto';
import { isAbsolute, win32 } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { REASONING_EFFORTS, dshModel } from './session-models.mjs';
import { SUPPORTED_SIDES } from './contracts.mjs';

const problem = (code, message, status = 503) => Object.assign(new Error(message), { code, status });

const localPath = value => isAbsolute(value) && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/u.test(value));

async function sessionDirectory(value) {
  const invalid = () => problem('session/invalid-cwd', '工作目录必须是已存在的本机绝对目录', 400);
  if (typeof value !== 'string' || value.length > 4096 || !localPath(value.trim())) throw invalid();
  const cwd = await realpath(value.trim()).catch(() => undefined);
  if (!cwd || !localPath(cwd) || !(await stat(cwd).catch(() => undefined))?.isDirectory()) throw invalid();
  return cwd;
}

export async function sessionCreateInput(args) {
  if (args.userAuthorized !== true) {
    throw problem('agent/authorization-required', '建立会话前需要用户明确确认', 403);
  }
  if (!SUPPORTED_SIDES.includes(args.side)) throw problem('request/bad-request', '请选择真实目标宿主', 400);
  const input = { side: args.side, userAuthorized: true };
  for (const [key, limit] of Object.entries({ title: 200, model: 160, modelProvider: 160, reasoningEffort: 80, projectId: 200, prompt: 16000 })) {
    const value = args[key];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || !value.trim() || value.length > limit) {
      throw problem('request/bad-request', key + ' 格式或长度不正确', 400);
    }
    input[key] = value.trim();
  }
  if (!input.title) throw problem('request/bad-request', '请输入会话标题', 400);
  if (input.modelProvider && input.side !== 'deepseek') {
    throw problem('request/bad-request', '模型提供者选项仅适用于 DeepSeek Harness', 400);
  }
  if (input.side === 'codex' && input.reasoningEffort &&
      !REASONING_EFFORTS.codex.includes(input.reasoningEffort)) {
    throw problem('session/unsupported-effort', 'Codex CLI 不支持该推理等级', 400);
  }
  if (args.cwd !== undefined && args.cwd !== '') {
    if (input.side === 'antigravity') throw problem('request/bad-request', 'Antigravity 使用项目编号选择工作区', 400);
    input.cwd = await sessionDirectory(args.cwd);
  }
  return input;
}

function antigravityService(env) {
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !csrf) throw problem('antigravity/language-server-unavailable', 'Antigravity 语言服务地址或认证未配置');
  let url;
  try {
    url = new URL(address.includes('://') ? address : 'http://' + address);
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  } catch {
    throw problem('antigravity/language-server-address', 'Antigravity 语言服务必须使用本机回环地址');
  }
  return { url, csrf };
}

async function antigravityRequest(method, body, env, timeout = 20_000) {
  const { url, csrf } = antigravityService(env);
  try {
    const request = {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1',
        'x-antigravity-csrf-token': csrf, 'x-codeium-csrf-token': csrf },
      body: JSON.stringify(body),
    };
    url.pathname = '/jetski.product.v1.ConversationService/' + method;
    const response = await fetch(url, request);
    if ([404, 501].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      url.pathname = '/product.v1.ConversationService/' + method;
      return await fetch(url, request);
    }
    return response;
  } catch {
    throw problem('antigravity/language-server-unreachable', '无法连接 Antigravity 本机语言服务', 502);
  }
}

export function antigravityProjectName(env = process.env, conversation) {
  const project = conversation?.project;
  const workspace = conversation?.workspace;
  const folder = (workspace?.folders ?? conversation?.workspaceFolders)?.[0];
  const name = conversation?.projectName || project?.name || conversation?.workspaceName || workspace?.name || folder?.name ||
    env.ANTIGRAVITY_PROJECT_NAME || env.ANTIGRAVITY_WORKSPACE_NAME;
  if (typeof name === 'string' && name.trim()) return name.trim();
  const path = conversation?.cwd || conversation?.workspacePath || folder?.uri || folder?.path ||
    env.ANTIGRAVITY_WORKSPACE_PATH || env.ANTIGRAVITY_WORKSPACE_ROOT || env.ANTIGRAVITY_WORKSPACE_URI ||
    env.ANTIGRAVITY_PROJECT_PATH || env.ANTIGRAVITY_PROJECT_ROOT;
  if (typeof path !== 'string' || !path.trim()) return undefined;
  try { return win32.basename(path.startsWith('file:') ? decodeURIComponent(new URL(path).pathname) : path); }
  catch { return undefined; }
}

export async function getAntigravitySession(sessionId, env = process.env) {
  if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) return undefined;
  try {
    const response = await antigravityRequest('GetConversation', { conversationId: sessionId }, env, 2000);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const result = await response.json();
    const conversation = result?.conversation ?? result;
    const id = conversation?.conversationId ?? conversation?.id;
    if (typeof id === 'string' && id !== sessionId) return undefined;
    const title = [conversation?.title, conversation?.metadata?.title].find(value => typeof value === 'string' && value.trim());
    return { title: title?.trim(), projectName: antigravityProjectName({}, conversation) };
  } catch { return undefined; }
}

export async function createAntigravitySession(input, env = process.env) {
  if (input.reasoningEffort) {
    throw problem('session/unsupported-effort', '当前 Antigravity 创建会话接口没有推理等级参数', 400);
  }
  const { title, model, projectId, prompt } = input;
  const response = await antigravityRequest('CreateConversation', { title, model, projectId, prompt }, env);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw problem('antigravity/create-rejected', 'Antigravity 语言服务拒绝创建会话（HTTP ' + response.status + '）', 502);
  }
  const result = await response.json().catch(() => undefined);
  return { sessionId: result?.conversation?.id ?? result?.conversation?.conversationId ??
    result?.conversationId ?? result?.id };
}

export async function createDshSession(controller, input, defaultCwd) {
  if (typeof controller?.create !== 'function') {
    throw problem('dsh/session-create-unavailable', '当前 DeepSeek Harness 未提供 sessionController.create');
  }
  const { title, model, modelProvider, reasoningEffort, prompt, cwd = defaultCwd } = input;
  let selection;
  if (model || modelProvider || reasoningEffort) {
    if (typeof controller.selectModel !== 'function' || typeof controller.modelCatalog !== 'function') {
      throw problem('dsh/model-selection-unavailable', '当前 DeepSeek Harness 未提供模型目录或会话选模接口');
    }
    const catalog = await Promise.resolve().then(() => controller.modelCatalog()).catch(() => undefined);
    if (!catalog) throw problem('dsh/model-catalog-unavailable', 'DeepSeek Harness 模型目录不可用');
    const defaults = catalog.defaultSelection ?? catalog.default;
    const desired = model ?? defaults?.model;
    const providers = (catalog.groups ?? []).filter(group => (!modelProvider || group.id === modelProvider) &&
      group.models?.some(item => item.id === desired));
    const group = providers.find(group => group.id === defaults?.provider) ?? (providers.length === 1 && providers[0]);
    if (!group) {
      throw problem(providers.length ? 'dsh/model-ambiguous' : 'dsh/model-unavailable',
        providers.length ? 'DeepSeek 模型有多个提供者，请指定提供者' : 'DeepSeek 模型目录中没有该模型', 400);
    }
    const efforts = group.models.find(item => item.id === desired).reasoning?.efforts;
    if (reasoningEffort && Array.isArray(efforts) && !efforts.some(effort => effort.id === reasoningEffort)) {
      throw problem('session/unsupported-effort', 'DeepSeek 模型不支持所选推理强度', 400);
    }
    selection = { provider: group.id, model: desired, ...(reasoningEffort && { reasoningEffort }) };
  }
  let result;
  try { result = await controller.create(cwd ? { cwd } : {}); }
  catch { throw problem('dsh/session-create-rejected', 'DeepSeek Harness 拒绝创建会话', 502); }
  const sessionId = typeof result === 'string' ? result : result?.sessionId?.sessionId ?? result?.sessionId ??
    result?.session?.id?.sessionId ?? result?.session?.id ?? result?.id?.sessionId ?? result?.id;
  if (typeof sessionId !== 'string' || !sessionId.trim()) return {};
  const warnings = [];
  let observed = dshModel(result);
  let selected = !selection;
  if (typeof controller.rename === 'function') {
    try { await controller.rename({ sessionId, title }); }
    catch { warnings.push('DeepSeek 会话已创建，宿主未保存标题，桥接显示名仍可用。'); }
  }
  if (selection) {
    try {
      const response = await controller.selectModel({ sessionId, ...selection });
      observed = dshModel(response?.selected ?? selection);
      selected = true;
    } catch { warnings.push('DeepSeek 会话已创建，所选模型未生效。'); }
  }
  if (prompt && selected) {
    try {
      const accepted = await controller.prompt({ sessionId, requestId: 'agent-bridge:session-create:' + randomUUID(),
        mode: 'queue', content: [{ type: 'text', text: prompt }] }, AbortSignal.timeout(20_000));
      if (accepted?.accepted !== true) throw new Error();
    } catch { warnings.push('DeepSeek 会话已创建，初始指令未获接受。'); }
  }
  return { sessionId, ...observed, ...(warnings.length && { warnings }) };
}
