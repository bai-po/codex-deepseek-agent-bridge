// Local collaborative reading policy: active push remains preferred, while
// co-located agents may read open task bodies, evidence, and local sessions.
const clone = value => structuredClone(value);
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, clone(value[key])]));

export function hasVerifiedClosure(task) {
  if (task?.state !== 'closed' || !task.closedAt || !task.completion) return false;
  const revision = task.completion.revision;
  if (!Number.isInteger(revision) || revision < 1) return false;
  if (task.confirmations?.[task.ownerId]?.revision !== revision || task.confirmations?.[task.recipientId]?.revision !== revision) return false;
  return task.events?.some(event => event.type === 'closed' && event.revision === revision && event.phase === 'accepted' && event.replyRequired === false) === true;
}

function receiptView(value) {
  if (!value) return null;
  return pick(value, ['state', 'transportTaskId', 'side', 'delivery', 'replyRequired', 'inboxMessageId', 'note', 'fallbackMode']);
}

export function taskView(task, _actorId) {
  const replyRequired = task.replyRequired !== false;
  if (hasVerifiedClosure(task)) {
    const { stoppedTurnIds, lastRecipientReplyRevision, ...archive } = task;
    return { ...clone(archive), replyRequired, readPolicy: 'closed-archive', archiveAvailable: true, contentAvailable: true };
  }
  return {
    ...pick(task, [
      'id', 'ownerId', 'recipientId', 'title', 'content', 'revision', 'deliveryRevision',
      'state', 'deliveryMode', 'deleted', 'createdAt', 'updatedAt', 'deletedAt', 'closedAt',
      'legacyTaskId', 'legacyDirection', 'history', 'rollbackCount', 'totalRollbacks', 'maxRollbacks',
      'blocked', 'stoppedNotices', 'lastRecipientReplyAt', 'replyToTaskId', 'replyToRevision',
    ]),
    replyRequired,
    readPolicy: 'open-local',
    archiveAvailable: true,
    contentAvailable: true,
    nextAction: task.state === 'blocked'
      ? '任务已受阻熔断，请双方自查原因；人工确认后由发起方调用 reopen 恢复。'
      : task.state === 'released'
        ? '本机操作员已结束占用。若需继续，由发起方调用 reopen 开启新修订。'
      : '优先等待对方主动投递消息；必要时可直接查看任务正文、回报证据或本机会话记录。',
    events: (task.events ?? []).map(event => ({
      ...pick(event, ['id', 'type', 'revision', 'phase', 'replyRequired', 'deliveryMode', 'errorCode', 'at', 'acceptedAt', 'runtime']),
      receipt: receiptView(event.receipt),
      ...(event.error ? { error: pick(event.error, ['code', 'message']) } : {}),
    })),
    receipt: receiptView(task.receipt),
    completion: task.completion ? clone(task.completion) : null,
    confirmations: clone(task.confirmations ?? {}),
    ...(task.rejection ? { rejection: clone(task.rejection) } : {}),
  };
}

export function taskResultView(value, actorId) {
  if (Array.isArray(value?.tasks)) return { tasks: value.tasks.map(task => taskView(task, actorId)) };
  if (typeof value?.id === 'string' && value.state) return taskView(value, actorId);
  return { readPolicy: 'open-local', archiveAvailable: true, ...pick(value, ['state']) };
}

export function legacyResultView(task, archiveAllowed = true) {
  const meta = pick(task, ['taskId', 'threadId', 'delivery', 'fallbackMode', 'note', 'state', 'sessionId', 'cwd', 'title', 'summary', 'status', 'createdAt', 'updatedAt', 'turnSeq', 'matched', 'waitedMs']);
  return {
    ...meta,
    reply: clone(task.reply ?? null),
    turnEnd: clone(task.turnEnd ?? null),
    ...(task.error ? { error: clone(task.error) } : {}),
    archiveAvailable: true,
    readPolicy: archiveAllowed ? 'closed-archive' : 'open-local',
    ...(archiveAllowed ? {} : { nextAction: '优先等待对方主动发送回报；必要时可直接读取本机任务结果或会话记录。' }),
  };
}
