import { HarnessSdkError, waitForRequest } from '@anureo/sdk';
import type { AcpBackendSession } from './adapter';
import { grokPromptIdentity } from './grok-history';
import { record } from './mapping';

export const GROK_QUEUE_EVENTS = { name: 'x-anureo/grok-queue', version: '1' } as const;
const QUEUE_COMMANDS = new Set(['edit', 'remove', 'interject', 'reorder', 'clear', 'hold_edit', 'release_edit']);

export type GrokQueueEntry = {
  id: string;
  version: number;
  text: string;
  position: number;
  kind: string;
  owner?: string;
  lastEditor?: string;
};

export type GrokQueueSnapshot = { entries: GrokQueueEntry[]; runningPromptId?: string; runningText?: string };

export type GrokQueueCommand =
  | { action: 'edit'; id: string; expectedVersion: number; newText: string }
  | { action: 'remove'; id: string; expectedVersion: number }
  | { action: 'interject'; id: string; expectedVersion: number; newText?: string }
  | { action: 'reorder'; orderedIds: readonly string[] }
  | { action: 'clear'; owner?: string }
  | { action: 'hold_edit' | 'release_edit'; id: string };

export type GrokQueueCommandResult =
  | { status: 'observed'; snapshot: GrokQueueSnapshot; delivery?: 'interjected' | 'running' | 'prioritized' }
  | { status: 'sent' };

type QueueObservation = { snapshot: GrokQueueSnapshot; interjectionId?: string; interjectionText?: string };

function queueEntry(value: unknown): GrokQueueEntry | undefined {
  const { id, version, text, position, kind, owner, lastEditor } = record(value);
  if (typeof id !== 'string' || !id || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 ||
      typeof text !== 'string' || typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0 || typeof kind !== 'string') return;
  return { id, version, text, position, kind, ...(typeof owner === 'string' ? { owner } : {}), ...(typeof lastEditor === 'string' ? { lastEditor } : {}) };
}

/** Native prompt ids scope notifications. User message ids separately identify branchable history. */
export class GrokSessionEvents {
  private runningPromptId?: string;
  private runningText?: string;
  private queue: GrokQueueEntry[] = [];
  private lastQueueSnapshot?: string;
  private observed = new Set<string>();
  private settled = new Set<string>();
  private interjections = new Set<string>();
  private queueWaiter?: (observation: QueueObservation) => void;

  get hasPendingPrompt(): boolean { return Boolean(this.runningPromptId || this.queue.length); }

  get queueSnapshot(): GrokQueueSnapshot | undefined {
    if (this.lastQueueSnapshot === undefined) return;
    return this.readQueue();
  }

  private readQueue(): GrokQueueSnapshot {
    return { entries: this.queue.map(entry => ({ ...entry })), ...(this.runningPromptId ? { runningPromptId: this.runningPromptId } : {}),
      ...(this.runningText !== undefined ? { runningText: this.runningText } : {}) };
  }

  async command(command: GrokQueueCommand, notify: (method: string, params: Record<string, unknown>) => Promise<void>, timeoutMs: number): Promise<GrokQueueCommandResult> {
    if (this.queueWaiter) throw new HarnessSdkError('SESSION_BUSY');
    const initial = this.queueSnapshot;
    if (!initial) throw new HarnessSdkError('GROK_QUEUE_UNOBSERVED');
    const { action, ...params } = command;
    if (!QUEUE_COMMANDS.has(action)) throw new HarnessSdkError('INVALID_PARAMS');
    const entry = 'id' in command ? initial.entries.find(candidate => candidate.id === command.id) : undefined;
    if ('id' in command && !entry) throw new HarnessSdkError('QUEUE_ITEM_NOT_FOUND');
    if ('expectedVersion' in command && entry?.version !== command.expectedVersion) throw new HarnessSdkError('QUEUE_REVISION_MISMATCH');
    if ('newText' in command && (typeof command.newText !== 'string' || !command.newText.trim())) throw new HarnessSdkError('INVALID_PARAMS');

    const method = `_x.ai/queue/${action}`;
    if (action === 'hold_edit' || action === 'release_edit') {
      await waitForRequest(() => notify(method, params), {}, timeoutMs);
      return { status: 'sent' };
    }
    if (action === 'reorder') {
      const ids = new Set(command.orderedIds);
      if (ids.size !== command.orderedIds.length || ids.size !== initial.entries.length || initial.entries.some(row => !ids.has(row.id))) {
        throw new HarnessSdkError('QUEUE_ORDER_INVALID');
      }
    }
    const applies = (observation: QueueObservation): boolean => {
      const { entries, runningPromptId } = observation.snapshot;
      switch (command.action) {
        case 'edit': return entries.some(row => row.id === command.id && row.version > command.expectedVersion && row.text === command.newText);
        case 'remove': return runningPromptId === initial.runningPromptId && !entries.some(row => row.id === command.id);
        case 'interject': return delivery(observation) !== undefined;
        case 'reorder': return entries.length === command.orderedIds.length && entries.every((row, index) => row.id === command.orderedIds[index]);
        case 'clear': return runningPromptId === initial.runningPromptId && !entries.some(row => command.owner === undefined || row.owner === command.owner);
        default: return false;
      }
    };
    const delivery = (observation: QueueObservation): 'interjected' | 'running' | 'prioritized' | undefined => {
      if (command.action !== 'interject') return;
      const matches = (text?: string) => command.newText === undefined || command.newText === text;
      if (observation.interjectionId === command.id && matches(observation.interjectionText)) return 'interjected';
      if (observation.snapshot.runningPromptId === command.id && matches(observation.snapshot.runningText)) return 'running';
      const first = observation.snapshot.entries[0];
      if (initial.entries[0]?.id !== command.id && first?.id === command.id && matches(first.text)) return 'prioritized';
    };
    if (action !== 'interject' && (action === 'edit' && entry?.text === command.newText || applies({ snapshot: initial }))) {
      return { status: 'observed', snapshot: initial };
    }

    const confirmation = Promise.withResolvers<QueueObservation | undefined>();
    this.queueWaiter = observation => { if (applies(observation)) confirmation.resolve(observation); };
    try {
      const observation = await waitForRequest(async () => {
        await notify(method, params);
        return confirmation.promise;
      }, {}, timeoutMs);
      if (!observation) throw new HarnessSdkError('RESULT_UNKNOWN', 'Grok did not confirm the queue change', false, true);
      const effect = delivery(observation);
      return { status: 'observed', snapshot: observation.snapshot, ...(effect ? { delivery: effect } : {}) };
    } catch (error) {
      if (error instanceof HarnessSdkError && error.code === 'REQUEST_TIMEOUT') {
        throw new HarnessSdkError('RESULT_UNKNOWN', 'Grok did not confirm the queue change', false, true);
      }
      throw error;
    } finally {
      this.queueWaiter = undefined;
      confirmation.resolve(undefined);
    }
  }

  rememberInterjection(id: string): void { remember(this.interjections, id); }

  async promptUpdate(session: AcpBackendSession, update: Record<string, unknown>, metadata: Record<string, unknown>): Promise<boolean> {
    const { promptId } = metadata;
    if (typeof promptId !== 'string' || !promptId || promptId === session.activeTurn) return false;
    if (this.settled.has(promptId)) return true;
    const identity = grokPromptIdentity(update, true);
    if (!this.observed.has(promptId)) {
      if (!identity || this.runningPromptId !== promptId) return false;
      this.observed.add(promptId);
      const origin = this.interjections.delete(identity.messageId) ? identity.messageId : undefined;
      await session.observeNativeTurn(promptId, identity.messageId, origin);
    }
    await session.updateObservedTurn(promptId, identity ? { ...update, messageId: identity.messageId } : update);
    return true;
  }

  async notification(session: AcpBackendSession, method: string, params: Record<string, unknown>): Promise<boolean> {
    if (method === '_x.ai/queue/changed') {
      if (!Array.isArray(params.entries)) return false;
      const entries = params.entries.map(queueEntry);
      if (!entries.every((entry): entry is GrokQueueEntry => entry !== undefined)) return false;
      const runningPromptId = typeof params.runningPromptId === 'string' && params.runningPromptId ? params.runningPromptId : undefined;
      this.queue = entries;
      this.runningPromptId = runningPromptId && !this.settled.has(runningPromptId) ? runningPromptId : undefined;
      this.runningText = this.runningPromptId && typeof params.runningText === 'string' ? params.runningText : undefined;
      const data = this.readQueue();
      const snapshot = JSON.stringify(data);
      this.queueWaiter?.({ snapshot: data });
      if (snapshot !== this.lastQueueSnapshot) {
        this.lastQueueSnapshot = snapshot;
        await session.sink.emit({ type: 'extension', payload: { ...GROK_QUEUE_EVENTS, method: 'queue/changed', data } });
      }
      return true;
    }

    if (method === '_x.ai/session/interjection') {
      if (typeof params.text !== 'string') return false;
      const id = typeof params.interjectionId === 'string' ? params.interjectionId : undefined;
      const snapshot = this.queueSnapshot;
      if (snapshot && id) this.queueWaiter?.({ snapshot, interjectionId: id, interjectionText: params.text });
      // The matching Host input has its own audit event. Keep its identity for a possible fallback prompt.
      if (id && this.interjections.has(id)) return true;
      await session.sink.emit({ type: 'extension', payload: { ...GROK_QUEUE_EVENTS, method: 'session/interjection', data: {
        text: params.text, ...(id ? { interjectionId: id } : {}),
      } } }, session.interactionTurn ? { turnId: session.interactionTurn } : undefined);
      return true;
    }

    const update = record(params.update);
    const completion = method === '_x.ai/session_notification' && update.sessionUpdate === 'turn_completed';
    if (!completion && method !== '_x.ai/session/prompt_complete') return false;
    const promptId = completion ? update.prompt_id : params.promptId;
    const stopReason = completion ? update.stop_reason : params.stopReason;
    if (typeof promptId !== 'string' || !promptId) return false;
    if (this.runningPromptId === promptId) { this.runningPromptId = undefined; this.runningText = undefined; }
    remember(this.settled, promptId);
    if (this.observed.delete(promptId)) await session.finishObservedTurn(promptId, typeof stopReason === 'string' ? stopReason : 'unknown');
    return true;
  }
}

function remember(ids: Set<string>, id: string): void {
  ids.add(id);
  if (ids.size > 256) ids.delete(ids.values().next().value!);
}
