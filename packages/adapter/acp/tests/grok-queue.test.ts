import { expect, test } from 'bun:test';
import type { AcpBackendSession } from '../src/adapter';
import { GrokSessionEvents } from '../src/grok-events';

const transport = { sink: { emit: async () => {} } } as unknown as AcpBackendSession;
const first = { id: 'p1', kind: 'prompt', position: 0, text: 'First', version: 0 };
const second = { id: 'p2', kind: 'prompt', position: 1, text: 'Second', version: 0 };
const runningPromptId = 'running';

async function fixture() {
  const events = new GrokSessionEvents();
  const queue = async (entries = [first, second], running = runningPromptId) => {
    await events.notification(transport, '_x.ai/queue/changed', { entries, runningPromptId: running });
  };
  await queue();
  return { events, queue };
}

test('Grok queue edit and remove validate the observed version and wait for a matching snapshot', async () => {
  const { events, queue } = await fixture();
  const updated = { ...second, text: 'Edited', version: 1 };
  const edit = await events.command({ action: 'edit', id: second.id, expectedVersion: 0, newText: 'Edited' }, async (method, params) => {
    expect(method).toBe('_x.ai/queue/edit');
    expect(params).toEqual({ id: second.id, expectedVersion: 0, newText: 'Edited' });
    await queue();
    await queue([first, updated]);
  }, 1000);
  expect(edit).toEqual({ status: 'observed', snapshot: { entries: [first, updated], runningPromptId } });
  await expect(events.command({ action: 'remove', id: second.id, expectedVersion: 0 }, async () => {
    throw new Error('A stale version must not dispatch');
  }, 1000)).rejects.toMatchObject({ code: 'QUEUE_REVISION_MISMATCH' });
  const removal = await events.command({ action: 'remove', id: second.id, expectedVersion: 1 }, async () => queue([first]), 1000);
  expect(removal).toEqual({ status: 'observed', snapshot: { entries: [first], runningPromptId } });
});

test('Grok queue commands use native rebroadcasts and report an unacknowledged edit hold honestly', async () => {
  const { events, queue } = await fixture();
  await expect(events.command({ action: 'hold_edit', id: first.id }, async method => {
    expect(method).toBe('_x.ai/queue/hold_edit');
  }, 1000)).resolves.toEqual({ status: 'sent' });
  await expect(events.command({ action: 'release_edit', id: first.id }, async method => {
    expect(method).toBe('_x.ai/queue/release_edit');
  }, 1000)).resolves.toEqual({ status: 'sent' });
  await expect(events.command({ action: 'reorder', orderedIds: [second.id, first.id] }, async (_, params) => {
    expect(params).toEqual({ orderedIds: [second.id, first.id] });
    await queue([{ ...second, position: 0 }, { ...first, position: 1 }]);
  }, 1000)).resolves.toMatchObject({ status: 'observed' });
  await expect(events.command({ action: 'interject', id: first.id, expectedVersion: 0 }, async () => {
    await queue([{ ...second, position: 0 }]);
    await events.notification(transport, '_x.ai/session/interjection', { interjectionId: first.id, text: first.text });
  }, 1000)).resolves.toMatchObject({ status: 'observed', delivery: 'interjected' });
  await expect(events.command({ action: 'clear' }, async () => queue([]), 1000)).resolves.toEqual({ status: 'observed', snapshot: { entries: [], runningPromptId } });
});

test('Grok queue send-now distinguishes priority promotion from an in-turn interjection', async () => {
  const { events, queue } = await fixture();
  const result = await events.command({ action: 'interject', id: second.id, expectedVersion: 0 }, async () => {
    await queue([{ ...second, position: 0 }, { ...first, position: 1 }]);
  }, 1000);
  expect(result).toMatchObject({ status: 'observed', delivery: 'prioritized' });
});

test('Grok queue removal cannot be confirmed by a prompt leaving the queue to run', async () => {
  const { events, queue } = await fixture();
  const removal = events.command({ action: 'remove', id: first.id, expectedVersion: 0 }, async () => queue([second], first.id), 20);
  await expect(removal).rejects.toMatchObject({ code: 'RESULT_UNKNOWN', outcomeUnknown: true });
});
