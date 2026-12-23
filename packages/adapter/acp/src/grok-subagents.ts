import { HarnessSdkError } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_SUBAGENTS_EXTENSION = { name: 'x-anureo/grok-subagents', version: '1' } as const;

export type GrokSubagent = {
  childSessionId: string;
  name: string;
  kind?: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'disconnected';
  canMessage: boolean;
  startedAt?: number;
  durationMs?: number;
  turnCount?: number;
  toolCallCount?: number;
  tokensUsed?: number;
  contextWindowTokens?: number;
  contextUsagePct?: number;
};

export type GrokSubagentCancelReceipt = { status: 'cancel-requested' | 'already-finished' };
export type GrokSubagentMessageReceipt = { status: 'accepted'; messageId: string };

export type GrokChild = Omit<GrokSubagent, 'canMessage'> & {
  subagentId: string;
  address?: string;
  attemptId?: string;
  parentPromptId?: string;
};

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length) return value;
}

function counter(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
}

function statusOf(value: unknown): GrokSubagent['status'] | undefined {
  switch (value) {
    case 'running': case 'completed': case 'failed': case 'disconnected': return value;
    case 'cancelled': case 'interrupted': return 'interrupted';
  }
}

function resultOf(value: unknown): Record<string, unknown> {
  const response = record(value);
  if (typeof response.error === 'string') throw new HarnessSdkError('GROK_SUBAGENT_REFUSED');
  return record(response.result ?? response);
}

export function publicGrokChild(child: GrokChild, allowMessages: boolean): GrokSubagent {
  const { subagentId: _id, address, attemptId: _attempt, parentPromptId: _prompt, ...data } = child;
  return { ...data, canMessage: allowMessages && child.status === 'running' && !!address };
}

function snapshot(value: unknown, parent: string, running: boolean): GrokChild | undefined {
  const data = record(value);
  const subagentId = text(data.subagentId);
  const childSessionId = text(data.childSessionId);
  const status = running ? 'running' : statusOf(data.status);
  if (!subagentId || !childSessionId || !status || data.parentSessionId !== parent || childSessionId === parent) return;
  const kind = text(data.subagentType);
  const address = text(data.agentAddress);
  const metrics = {
    startedAt: counter(data.startedAtEpochMs), durationMs: counter(data.durationMs),
    turnCount: counter(data.turnCount), toolCallCount: counter(data.toolCallCount),
    tokensUsed: counter(data.tokensUsed), contextWindowTokens: counter(data.contextWindowTokens), contextUsagePct: counter(data.contextUsagePct),
  };
  return {
    subagentId, childSessionId, name: text(data.description) ?? kind ?? '', status,
    ...(kind ? { kind } : {}), ...(address ? { address } : {}),
    ...Object.fromEntries(Object.entries(metrics).filter(([, value]) => value !== undefined)),
  };
}

export function grokRunningChildren(value: unknown, parent: string): GrokChild[] {
  const { subagents } = resultOf(value);
  if (!Array.isArray(subagents)) throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok subagent list');
  return subagents.flatMap(value => {
    const child = snapshot(value, parent, true);
    return child ? [child] : [];
  });
}

export function grokChildSnapshot(value: unknown, parent: string, expected: GrokChild): GrokChild | undefined {
  const row = resultOf(value).snapshot;
  if (row === null) return;
  const child = snapshot(row, parent, false);
  if (!child || child.subagentId !== expected.subagentId || child.childSessionId !== expected.childSessionId) {
    throw new HarnessSdkError('SUBAGENT_RELATION_MISMATCH');
  }
  return child;
}

export function grokChildUpdate(update: Record<string, unknown>, parent: string, known?: GrokChild): GrokChild | undefined {
  const childSessionId = text(update.child_session_id);
  const subagentId = text(update.subagent_id);
  const attemptId = text(update.attempt_id);
  if (!childSessionId || !subagentId || childSessionId === parent) return;
  if (update.sessionUpdate === 'subagent_spawned' && update.parent_session_id === parent) {
    const address = text(update.agent_address);
    const kind = text(update.subagent_type);
    const parentPromptId = text(update.parent_prompt_id);
    return {
      subagentId, childSessionId, status: 'running', name: text(update.description) ?? kind ?? '',
      ...(address ? { address } : {}), ...(kind ? { kind } : {}),
      ...(attemptId ? { attemptId } : {}), ...(parentPromptId ? { parentPromptId } : {}),
    };
  }
  if (update.sessionUpdate !== 'subagent_finished' || !known || known.subagentId !== subagentId ||
      (known.attemptId && attemptId && known.attemptId !== attemptId)) return;
  const status = statusOf(update.status);
  if (!status || status === 'running') return;
  const durationMs = counter(update.duration_ms);
  const turnCount = counter(update.turns);
  const toolCallCount = counter(update.tool_calls);
  const tokensUsed = counter(update.tokens_used);
  return {
    ...known, status, ...(durationMs !== undefined ? { durationMs } : {}),
    ...(turnCount !== undefined ? { turnCount } : {}), ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
  };
}

export function grokCancelReceipt(value: unknown, id: string): GrokSubagentCancelReceipt {
  const response = resultOf(value);
  if (response.subagentId === id) {
    const kind = record(response.outcome).kind;
    if (kind === 'cancelled' || (kind === undefined && response.cancelled === true)) return { status: 'cancel-requested' };
    if (kind === 'already_finished') return { status: 'already-finished' };
    if (kind === 'not_found') throw new HarnessSdkError('SUBAGENT_UNAVAILABLE');
  }
  throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok subagent cancellation receipt', false, true);
}

export function grokMessageReceipt(value: unknown): GrokSubagentMessageReceipt {
  const receipt = resultOf(value);
  switch (receipt.kind) {
    case 'accepted':
      if (typeof receipt.messageId === 'string' && receipt.messageId) return { status: 'accepted', messageId: receipt.messageId };
      break;
    case 'rejected': case 'not_active': case 'channel_closed': throw new HarnessSdkError('SUBAGENT_UNAVAILABLE');
    case 'unsupported_content': case 'limit': throw new HarnessSdkError('INVALID_PARAMS');
    case 'saturated': case 'not_accepted_before_deadline': throw new HarnessSdkError('SESSION_BUSY', 'Grok declined to enqueue the message', true);
    case 'admission_uncertain': throw new HarnessSdkError('RESULT_UNKNOWN', 'Grok could not confirm message admission', false, true);
  }
  throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok subagent message receipt', false, true);
}
