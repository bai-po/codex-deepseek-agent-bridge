export const SUPPORTED_SIDES = Object.freeze(['codex', 'deepseek', 'antigravity']);
export const SIDE_PREFIX = Object.freeze({ codex: 'CX-', deepseek: 'DS-', antigravity: 'AG-' });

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
    action: { type: 'string', enum: ['list', 'wait', 'ack'] },
    actorId: { type: 'string' },
    agentKey: { type: 'string' },
    messageId: { type: 'string' },
    waitMs: { type: 'integer', minimum: 0, maximum: 30000 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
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
