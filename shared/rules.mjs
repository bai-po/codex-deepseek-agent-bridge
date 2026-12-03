export const BRIDGE_RULES_VERSION = '2.0.2';
export const READ_POLICY = 'open-local';
export const SUPPORTED_READ_POLICIES = Object.freeze(['open-local', 'push-only-until-closed']);
const CLARIFICATION_RULE = '有疑问先用 bridge_task(action="send") 向发送方澄清，需用户明确授权时可直接询问，其余由发送方统一问用户，10 分钟无反馈由发送方决定下一步';

export const IRON_RULES = Object.freeze([
  '零隐式记忆：每条派发与回报都自包含，包含目标、范围、验收、任务编号、修订和回信地址。',
  '结构化协议优先：按工具声明的动作、修订号、requestId、验收结论和证据字段表达意图。用稳定 requestId 重试。',
  '事实导向纠偏：写明实际结果、预期和最小修复。所有者用 correct 更正，验收方用带证据的 confirm 确认或退回；遇阻塞或达回滚上限时由核心熔断并自查。',
]);

export const T3_CROSS_SOFTWARE_RULES = Object.freeze([
  '跨软件派发前核对授权、工具能力、目标端和真实会话。使用双方有权访问的材料。本机适配器自动缓存会话 agentKey，丢失时可用 recoverKey=true 为当前真实会话恢复。',
  '使用明确的桥接工具主动发送进度和结论。排队、送达、确认和验收分别按实际状态报告。',
  CLARIFICATION_RULE + '。',
  '优先通过主动消息协作，不以 sleep 死循环轮询；同机协作时可按需读取开放任务正文、回报证据与本机会话记录。闭环通知、停下提示与受阻提示无需回信。',
  '简洁输出规则（Concise Output Rule）：面向用户聚焦任务、结论和下一步，并用会话标题（displayName）指代对端。只在报错、投递异常、排查故障或用户明确询问时展示相关 taskId、agentId、sessionId、eventId、requestId、transportTaskId 或原始回执 JSON。',
  '授权自动打通规则（Authorized Auto-Connect Rule）：目标未登记时，先用 bridge_agent(action="discover") 核对真实会话标题。取得用户授权后，才用 bridge_agent(action="connect", userAuthorized: true, ...) 打通并发送。接收端在当前会话 claim 密钥。',
]);

export const DELIVERY_RULES_HINT = '【需要回复】' + CLARIFICATION_RULE +
  '，完成后用同一工具向消息头中的发送方回报并引用原 taskId 和 revision。';
