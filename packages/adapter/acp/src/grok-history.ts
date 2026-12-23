import { HarnessSdkError } from '@anureo/sdk';
import type { HistoryItem, HistoryPage, HistoryReadParams, Item, SessionState } from '@anureo/protocol';
import { AcpUpdateMapper, record } from './mapping';

type Call = (method: string, params: unknown) => Promise<unknown>;
export interface GrokReplayScope { sessionId: string; cwd: string }
type GrokPrompt = { messageId: string; promptIndex: number };

/** User echoes carry both a stable message identity and the current native prompt index. */
export function grokPromptIdentity(update: Record<string, unknown>, includeHidden = false): GrokPrompt | undefined {
  if (update.sessionUpdate !== 'user_message_chunk') return undefined;
  const { messageId, promptIndex, hideFromScrollback } = record(update._meta);
  if ((!includeHidden && hideFromScrollback === true) || typeof messageId !== 'string' || !messageId ||
      typeof promptIndex !== 'number' || !Number.isSafeInteger(promptIndex) || promptIndex < 0) return undefined;
  return { messageId, promptIndex };
}

/** Read replay pages from a fixed revision. A concurrent replay change invalidates all offsets. */
export async function* grokReplay(call: Call, scope: GrokReplayScope, onSnapshot?: (token: string) => void, method = 'session/update', requireSessionId = false): AsyncGenerator<Record<string, unknown>> {
  let offset = 0;
  let expectedTotal: number | undefined;
  let expectedLast: string | undefined;
  for (;;) {
    const response = record(await call('_x.ai/session/updates', { ...scope, offset, limit: 128 }));
    const { updates, totalCount, hasMore, lastEventId } = record(response.result ?? response);
    if (!Array.isArray(updates) || typeof totalCount !== 'number' || !Number.isSafeInteger(totalCount) ||
        totalCount < offset + updates.length || typeof hasMore !== 'boolean') {
      throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok replay page');
    }
    const last = typeof lastEventId === 'string' ? lastEventId : undefined;
    if (expectedTotal !== undefined && (totalCount !== expectedTotal || last !== expectedLast)) {
      throw new HarnessSdkError('HISTORY_CHANGED', 'Grok replay changed while resolving a prompt boundary');
    }
    if (expectedTotal === undefined) onSnapshot?.(JSON.stringify([scope.sessionId, totalCount, last ?? null]));
    expectedTotal = totalCount;
    expectedLast = last;
    for (const value of updates) {
      const frame = record(value);
      if (frame.method === method) {
        const params = record(frame.params);
        if (params.sessionId === scope.sessionId || (!requireSessionId && method === 'session/update' && params.sessionId === undefined)) yield record(params.update);
      }
    }
    offset += updates.length;
    if (!hasMore && offset === totalCount) return;
    if (!hasMore || !updates.length || offset >= totalCount) throw new HarnessSdkError('PROTOCOL_ERROR', 'Incomplete Grok replay page');
  }
}

export async function grokPrompts(call: Call, scope: GrokReplayScope): Promise<GrokPrompt[]> {
  const prompts = new Map<string, GrokPrompt>();
  for await (const update of grokReplay(call, scope)) {
    const prompt = grokPromptIdentity(update);
    if (!prompt) continue;
    const previous = prompts.get(prompt.messageId);
    if (previous && prompt.promptIndex !== previous.promptIndex) throw new HarnessSdkError('HISTORY_IDENTITY_MISMATCH');
    prompts.set(prompt.messageId, prompt);
  }
  return [...prompts.values()];
}

/** Some Grok versions ignore misspelled history filters and return all prompts for the cwd. */
export async function verifyGrokPromptHistory(call: Call, scope: GrokReplayScope, history: readonly string[]): Promise<string[]> {
  if (!history.length) return [];
  const fragments = new Map<string, string[]>();
  for await (const update of grokReplay(call, scope, undefined, 'session/update', true)) {
    const identity = grokPromptIdentity(update);
    const content = record(update.content);
    if (!identity || content.type !== 'text' || typeof content.text !== 'string') continue;
    const parts = fragments.get(identity.messageId) ?? [];
    parts.push(content.text);
    fragments.set(identity.messageId, parts);
  }
  const counts = new Map<string, number>();
  for (const parts of fragments.values()) {
    const text = parts.join('').trim();
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return history.filter(prompt => {
    const text = prompt.trim();
    const count = counts.get(text) ?? 0;
    if (!count) return false;
    counts.set(text, count - 1);
    return true;
  });
}

/** Check identity and order in the fork or rewound session. */
export async function verifyGrokPrefix(call: Call, scope: GrokReplayScope, expected: GrokPrompt[]): Promise<void> {
  try {
    const actual = await grokPrompts(call, scope);
    if (actual.length === expected.length && actual.every(({messageId, promptIndex}, index) =>
      messageId === expected[index]?.messageId && promptIndex === expected[index]?.promptIndex)) return;
  } catch (error) {
    throw new HarnessSdkError('RESULT_UNKNOWN', 'Could not read the updated Grok history', false, true,
      error instanceof HarnessSdkError ? { causeCode: error.code } : undefined);
  }
  throw new HarnessSdkError('HISTORY_IDENTITY_MISMATCH', 'Grok history did not retain the requested prefix', false, true);
}

/** Project settled replay with the same ACP item mapper used for live updates. */
export async function readGrokHistory(call: Call, scope: GrokReplayScope, state: SessionState | undefined, params: Pick<HistoryReadParams, 'sessionId' | 'cursor' | 'limit' | 'snapshotToken'>, childThread = false): Promise<HistoryPage> {
  const cursor = params.cursor ?? '0';
  const offset = Number(cursor);
  if (!/^(0|[1-9][0-9]*)$/.test(cursor) || !Number.isSafeInteger(offset)) throw new HarnessSdkError('CURSOR_INVALID');
  const limit = params.limit ?? 200;
  let snapshotToken: string | undefined;
  let turnId: string | undefined;
  let seen = 0;
  const items: HistoryItem[] = [];
  const turnItems = new Map<string, Item>();
  const replayState: SessionState = state ?? {
    binding: { sessionId: params.sessionId, adapterId: 'acp', runtimeConfigId: 'grok-build' },
    status: 'ready', config: {}, capabilities: {}, capabilityRevision: 0, activeTurnIds: [],
  };
  const mapper = new AcpUpdateMapper({ async emit(event) {
    if (event.type === 'item/started' || event.type === 'item/completed') turnItems.set(event.payload.item.id, event.payload.item);
  } }, () => turnId, () => replayState, () => {}, false);

  async function finishTurn(): Promise<void> {
    if (!turnId) return;
    await mapper.complete();
    for (const item of turnItems.values()) {
      if (seen++ < offset) continue;
      items.push({ turnId, nativeTurnId: turnId, item });
      if (items.length > limit) break;
    }
    turnItems.clear();
    mapper.reset();
  }

  for await (const update of grokReplay(call, scope, token => {
    if (params.snapshotToken !== undefined && token !== params.snapshotToken) throw new HarnessSdkError('HISTORY_CHANGED');
    snapshotToken = token;
  })) {
    const promptId = grokPromptIdentity(update)?.messageId ?? (childThread && update.sessionUpdate === 'user_message_chunk'
      && record(update._meta).hideFromScrollback !== true && typeof record(update._meta).messageId === 'string'
      ? record(update._meta).messageId as string : undefined);
    if (promptId && promptId !== turnId) {
      await finishTurn();
      if (items.length > limit) break;
      turnId = promptId;
    }
    if (turnId) await mapper.update(promptId ? { ...update, messageId: promptId } : update);
  }
  if (items.length <= limit) await finishTurn();
  if (offset > seen) throw new HarnessSdkError('CURSOR_INVALID');
  return {
    items: items.slice(0, limit), nextCursor: items.length > limit ? String(offset + limit) : null,
    ...(snapshotToken ? { snapshotToken } : {}), source: { provider: 'acp', value: scope.sessionId },
  };
}
