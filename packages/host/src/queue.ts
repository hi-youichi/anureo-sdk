import type { InputBlock,JsonObject,JsonSchema } from '@anureo/protocol';
import type { HxQueueItem,HxQueueState } from './legacy-protocol';
import { HostError } from './errors';

type QueueRemoval = {
  operationId: string;
  state: 'queued' | 'failed';
  position: number;
  previousItemId?: string;
  nextItemId?: string;
};
/** The durable execution snapshot stays private; public input is the caller's original content. */
export type StoredQueueItem=HxQueueItem&{
  executionInput:InputBlock[];configSnapshot:JsonObject;modelSnapshot?:string;runtimeConfigId:string;ownerId:string;
  overrides?:JsonObject;outputSchema?:JsonSchema;removal?:QueueRemoval;dispatchRequested?:true;
};
export type StoredQueueState=Omit<HxQueueState,'items'>&{items:StoredQueueItem[]};
export function publicQueue(state:StoredQueueState):HxQueueState {
  return {revision:state.revision,paused:state.paused,items:state.items.map(({executionInput,configSnapshot,modelSnapshot,runtimeConfigId,ownerId,overrides,outputSchema,removal,dispatchRequested,...item})=>item)};
}
export const queuePending=(item:HxQueueItem)=>!['completed','cancelled'].includes(item.state);

export function cancelQueueItem(queue: StoredQueueState, item: StoredQueueItem, operationId: string, now: number): void {
  if (item.state !== 'queued' && item.state !== 'failed') throw new HostError('QUEUE_ITEM_BUSY');
  const position = queue.items.indexOf(item);
  item.removal = {
    operationId,
    state: item.state,
    position,
    previousItemId: queue.items[position - 1]?.id,
    nextItemId: queue.items[position + 1]?.id,
  };
  item.state = 'cancelled';
  delete item.dispatchRequested;
  item.updatedAt = now;
}

export function queueRemoval(item: StoredQueueItem, operationId: string): QueueRemoval {
  if (item.state !== 'cancelled' || item.removal?.operationId !== operationId) {
    throw new HostError('QUEUE_REMOVAL_UNAVAILABLE');
  }
  return item.removal;
}

export function restoreQueueItem(queue: StoredQueueState, item: StoredQueueItem, operationId: string, now: number): void {
  const removal = queueRemoval(item, operationId);
  const next = queue.items.findIndex(candidate => candidate.id === removal.nextItemId);
  const previous = queue.items.findIndex(candidate => candidate.id === removal.previousItemId);
  let position = Math.min(removal.position, queue.items.length);
  if (next >= 0) position = next;
  else if (previous >= 0) position = previous + 1;
  delete item.removal;
  item.state = removal.state;
  item.updatedAt = now;
  queue.items.splice(position, 0, item);
}
