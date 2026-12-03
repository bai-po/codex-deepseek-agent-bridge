export const SUPPORTED_SIDES = Object.freeze(['codex', 'deepseek', 'antigravity']);
export const SIDE_PREFIX = Object.freeze({ codex: 'CX-', deepseek: 'DS-', antigravity: 'AG-' });
export const DEFAULT_MAX_QUEUED_PER_TARGET = 3;

export const AGENT_SCHEMA = {
  "type": "object",
  "properties": {
    "agentKey": { "type": "string", "description": "Private capability issued once when your session first registers or claims its route. Keep it local." },
    "action": {
      "type": "string",
      "enum": [
        "register",
        "list",
        "get",
        "discover",
        "connect",
        "claim"
      ]
    },
    "sessionId": {
      "type": "string",
      "description": "Actual current host session ID: Codex thread UUID, DeepSeek sessionController ID, or Antigravity conversation ID. Never guess latest."
    },
    "agentId": {
      "type": "string"
    },
    "alias": {
      "type": "string"
    },
    "sessionTitle": { "type": "string", "description": "Optional title for your own host session." },
    "projectName": { "type": "string", "description": "Project name for your own session when the host does not provide it." },
    "model": { "type": "string", "description": "Model used by your current session, when the host does not report it." },
    "reasoningEffort": { "type": "string", "description": "Reasoning effort used by your current session, when known." },
    "userAuthorized": { "type": "boolean", "description": "Set true on connect only after the user approves the selected real session." },
    "recoverKey": { "type": "boolean", "description": "Set true on register or claim to rotate and recover a lost private agentKey for your verified local host session." },
    "side": { "type": "string", "enum": ["codex", "deepseek", "antigravity"], "description": "Target host for connect. Your adapter sets the local host for claim and register." },
    "deliveryEndpoint": {
      "type": "string",
      "description": "Optional Antigravity loopback HTTP callback. Omit to use the push inbox."
    }
  },
  "required": [
    "action"
  ],
  "additionalProperties": false
};

export function agentToolArgs(args, side) {
  return args.action === 'connect' ? { ...args } : { ...args, side };
}

export const INBOX_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'wait', 'ack', 'pending-steer', 'inspect'] },
    actorId: { type: 'string' },
    agentKey: { type: 'string' },
    messageId: { type: 'string' },
    waitMs: { type: 'integer', minimum: 0, maximum: 30000 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
    includeAwaiting: { type: 'boolean' },
  },
  required: ['action', 'actorId'],
  additionalProperties: false,
};

export function loopbackHttpUrl(value) {
  if (typeof value !== 'string') return undefined;
  let url;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && !url.username && !url.password && !url.hash) return url;
  return undefined;
}

export function argumentError(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Arguments must be an object';
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) return key + ' is required';
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) return 'Unknown argument: ' + key;
    const field = schema.properties[key];
    const validType = field.type === 'integer' ? Number.isInteger(value) : typeof value === field.type;
    if (!validType || (field.enum && !field.enum.includes(value))
        || (field.minimum !== undefined && value < field.minimum)
        || (field.maximum !== undefined && value > field.maximum)) return 'Invalid argument: ' + key;
  }
  return undefined;
}

export const ROUTING_TOOL_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: ['get', 'update', 'models', 'console'] },
    policyJson: { type: 'string', description: 'JSON object with roles, customModels, maxQueuedPerTarget, codexTransport (resume or queue), and expectedRevision for update.' },
  },
};

export function routingOperation(args) {
  const invalid = argumentError(ROUTING_TOOL_SCHEMA, args);
  if (invalid) throw Object.assign(new Error(invalid), { code: 'request/bad-request', status: 400 });
  if (args.action === 'get') return { route: 'v2/routing' };
  if (args.action === 'models') return { route: 'v2/models' };
  if (args.action === 'console') return { route: 'v2/console/access', body: {} };
  try {
    const body = JSON.parse(args.policyJson);
    if (body && typeof body === 'object' && !Array.isArray(body)) return { route: 'v2/routing', body };
  } catch { /* Report invalid JSON without echoing it. */ }
  throw Object.assign(new Error('policyJson 必须是 JSON 对象'), { code: 'request/bad-request', status: 400 });
}
export const TASK_SCHEMA = {
  "type": "object",
  "properties": {
    "agentKey": { "type": "string", "description": "Private capability returned once on first registration. Keep locally; never send to the other agent or commit to a repository." },
    "action": {
      "type": "string",
      "enum": [
        "create",
        "list",
        "get",
        "edit",
        "delete",
        "restore",
        "send",
        "refresh",
        "correct",
        "complete",
        "confirm",
        "block",
        "close",
        "reopen",
        "import"
      ]
    },
    "actorId": {
      "type": "string"
    },
    "recipientId": {
      "type": "string"
    },
    "taskId": {
      "type": "string"
    },
    "expectedRevision": {
      "type": "integer"
    },
    "requestId": {
      "type": "string"
    },
    "title": {
      "type": "string"
    },
    "content": {
      "type": "string"
    },
    "replyRequired": {
      "type": "boolean",
      "default": true,
      "description": "Set false for a one-way send with no reply or stop monitoring."
    },
    "forceBusy": {
      "type": "boolean",
      "description": "Explicitly allow send or correct when another agent already has an active task assigned to this recipient."
    },
    "deliveryMode": {
      "type": "string",
      "enum": ["queue", "steer"],
      "description": "send and correct default to steer. Set queue explicitly for ordinary queue admission. Codex uses the configured resume or queue transport and reports the actual channel."
    },
    "replyToTaskId": {
      "type": "string",
      "description": "Original task ID for a direct send that reports back to its owner."
    },
    "replyToRevision": {
      "type": "integer",
      "minimum": 1,
      "description": "Original task revision for replyToTaskId."
    },
    "evidence": {
      "type": "string"
    },
    "verdict": {
      "type": "string",
      "enum": [
        "accepted",
        "rejected"
      ]
    },
    "reason": {
      "type": "string"
    },
    "maxRollbacks": {
      "type": "integer",
      "minimum": 1,
      "maximum": 20
    },
    "includeDeleted": {
      "type": "boolean"
    },
    "legacyTaskId": {
      "type": "string"
    },
    "legacyDirection": {
      "type": "string",
      "enum": [
        "codex-to-deepseek",
        "deepseek-to-codex"
      ]
    }
  },
  "required": [
    "action"
  ],
  "additionalProperties": false
};
