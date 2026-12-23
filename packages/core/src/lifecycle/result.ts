// Retains ordered item content and usage for one execution's terminal result.
import type { AhpEvent, Item, Usage } from '@anureo/protocol';
import { HarnessSdkError } from '../errors';
import type { TurnResult } from '../types';
import { immutable } from './immutable';

/** Estimate retained protocol data without serializing or copying a potentially large result. */
export function retainedResultSize(result: TurnResult, limit: number): number {
  const pending: unknown[] = [result];
  let bytes = 0;
  while (pending.length > 0 && bytes <= limit) {
    const value = pending.pop();
    if (typeof value === 'string') {
      bytes += value.length * 2;
    } else if (value !== null && typeof value === 'object') {
      for (const key in value) {
        bytes += 8 + key.length * 2;
        if (bytes > limit) return limit + 1;
        pending.push((value as Record<string, unknown>)[key]);
      }
    }
  }
  return Math.min(bytes, limit + 1);
}

/**
 * Session.context creates one accumulator per execution. Session.retainEvent supplies privacy-projected
 * events in publication order and uses the terminal snapshot to resolve the promise read by Turn.result.
 * Session owns event validation, publication and execution reclamation.
 */
export class ResultAccumulator {
  /**
   * Retain detached turn usage and item content before Session.retainEvent publishes the event.
   * Snapshots replace buffered content and completed items ignore subsequent deltas. Conflicting
   * patches and clone failures propagate to Session.emit.
   */
  accept(event: AhpEvent): void {
    switch (event.type) {
      case 'usage/updated':
        if (event.payload.scope === 'turn') this.usage = structuredClone(event.payload);
        break;
      case 'item/started':
      case 'item/completed':
        this.retainSnapshot(event.payload.item);
        // Mark completion only after retention succeeds, so a rejected snapshot cannot suppress deltas.
        if (event.type === 'item/completed') this.completed.add(event.payload.item.id);
        break;
      case 'item/delta':
        if (!this.completed.has(event.payload.itemId)) this.acceptDelta(event.payload);
        break;
    }
  }
  /**
   * Build a detached, frozen snapshot from the current retention. Turn-scoped usage in the terminal
   * event takes precedence over the latest retained turn usage. Final messages are joined with
   * newlines in first-seen order. Failed results without native error details get TURN_FAILED.
   * Session.retainEvent resolves the promise read by Turn.result with this snapshot for every native
   * terminal status, then publishes the terminal event and ends the execution stream. If cloning or
   * freezing throws, Session.emit rejects before the snapshot or event is delivered.
   */
  finish(payload: Extract<AhpEvent, { type: 'turn/completed' }>['payload']): TurnResult {
    const items = [...this.items.values()].map(materializeItem);
    const usage = payload.usage?.scope === 'turn' ? payload.usage : this.usage;
    // Walk parent chains to keep subagent messages out of the host-visible turn text.
    const memberItems = new Map<string, boolean>();
    const isMemberItem = (item: Item): boolean => {
      const path = new Set<string>();
      let current: Item | undefined = item;
      let member = false;
      while (current && !path.has(current.id)) {
        if (current.type === 'subagent') { member = true; break; }
        const cached = memberItems.get(current.id);
        if (cached !== undefined) { member = cached; break; }
        path.add(current.id);
        current = current.parentItemId ? this.items.get(current.parentItemId)?.snapshot : undefined;
      }
      for (const id of path) memberItems.set(id, member);
      return member;
    };
    const common = { text: finalMessageText(items, isMemberItem), items, ...(usage ? { usage } : {}) };
    if (payload.status === 'failed') {
      const error = payload.error ?? {
        code: 'TURN_FAILED',
        message: 'Turn failed',
        retryable: false,
        outcomeUnknown: false,
      };
      return immutable({ ...common, status: 'failed', error });
    }
    if (payload.status === 'interrupted') {
      return immutable({ ...common, status: 'interrupted', ...(payload.error ? { error: payload.error } : {}) });
    }
    return immutable({ ...common, status: payload.status });
  }
  /**
   * Release retained items, completion markers and usage. Previously returned snapshots stay independent.
   */
  clear(): void {
    this.items.clear();
    this.completed.clear();
    this.usage = undefined;
  }

  private readonly items = new Map<string, RetainedItem>();
  private readonly completed = new Set<string>();
  private usage?: Usage;
  /**
   * Apply a delta for an item without a completion marker. Snapshot patches take the replacement
   * path. Text deltas buffer only their matching field on a retained item. Retention failures
   * propagate to accept.
   */
  private acceptDelta({ itemId, kind, value, text }: ItemDelta): void {
    const entry = this.items.get(itemId);
    if (kind === 'patch') {
      this.applySnapshotPatch(entry?.snapshot, value);
      return;
    }
    if (!entry || text === undefined) return;
    const item = entry.snapshot;
    if (item.type === 'agentMessage' && kind === 'text') this.append(entry, 'text', item.text, text);
    else if (item.type === 'reasoning' && (kind === 'reasoningSummary' || kind === 'text')) {
      const field = kind === 'reasoningSummary' ? 'summary' : 'text';
      this.append(entry, field, item[field], text);
    }
    else if (item.type === 'toolCall' && kind === 'output') this.append(entry, 'output', item.output, text);
  }
  /**
   * acceptDelta passes patch values here after Session.publish has projected them.
   * Only a patch object with a type discriminator can replace a snapshot. SecretRedactor.deltaValue
   * validates its shape upstream. Throw PROTOCOL_ERROR on a missing base item or a mismatch in ID
   * or family. A valid patch replaces the snapshot and discards its text buffer.
   */
  private applySnapshotPatch(current: Item | undefined, value: ItemDelta['value']): void {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !('type' in value)) return;
    if (!current || value.id !== current.id || value.type !== current.type) {
      throw new HarnessSdkError('PROTOCOL_ERROR', 'Conflicting item snapshot');
    }
    this.retainSnapshot(value as unknown as Item);
  }
  /**
   * Buffer chunks until materialization. An empty chunk can establish an absent or non-string field.
   */
  private append(entry: RetainedItem, field: TextField, previous: unknown, chunk: string): void {
    const pending = entry.bufferedText?.[field];
    if (!chunk.length && (pending || typeof previous === 'string')) return;
    const buffers = entry.bufferedText ??= {};
    const chunks = buffers[field] ??= [typeof previous === 'string' ? previous : ''];
    chunks.push(chunk);
  }
  /**
   * Store a detached snapshot and discard its provisional buffer. Map replacement preserves the
   * item's first-seen position for finish.
   */
  private retainSnapshot(item: Item): void {
    this.items.set(item.id, { snapshot: structuredClone(item) });
  }
}

type ItemDelta = Extract<AhpEvent, { type: 'item/delta' }>['payload'];

/** Fields acceptDelta can reconstruct provisionally. */
type TextField = 'text' | 'summary' | 'output';
/** Mutable retention owned by ResultAccumulator; finish materializes buffers without changing this state. */
interface RetainedItem {
  /** Detached authoritative value, kept separate from provisional text. */
  snapshot: Item;
  /** Separate buffers let reasoning text and summary grow independently. */
  bufferedText?: Partial<Record<TextField, string[]>>;
}

/**
 * ResultAccumulator.finish maps retained entries through this callback in first-seen item order.
 * Overlay provisional text without consuming its buffer; finish still owns detaching/freezing the
 * result, since entries without buffers return their retained snapshot directly.
 */
function materializeItem({ snapshot, bufferedText }: RetainedItem): Item {
  if (!bufferedText) return snapshot;
  return { ...snapshot, ...Object.fromEntries(Object.entries(bufferedText).map(([field, chunks]) => [field, chunks.join('')])) } as Item;
}

/**
 * ResultAccumulator.finish derives host-visible text from materialized items. Keep final messages in
 * retained order, including empty messages and their separators; interim messages remain in items.
 */
function finalMessageText(items: readonly Item[], isExcluded?: (item: Item) => boolean): string {
  return items
    .filter((item): item is Extract<Item, { type: 'agentMessage' }> => item.type === 'agentMessage' && item.phase === 'final' && !(isExcluded?.(item) ?? false))
    .map(item => item.text)
    .join('\n');
}
