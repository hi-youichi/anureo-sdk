import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createClient } from '@anureo/sdk';
import { createGrokBuildAcpAdapter } from '../src/index';
import { rejectionOf } from './test-helpers';

const fixture = resolve(import.meta.dirname, 'fixtures/grok-acp.mjs');

async function open(mode: string) {
  const adapter = createGrokBuildAcpAdapter({ command: process.execPath, requestTimeoutMs: 3_000 });
  adapter.options.args = [fixture, `--interject=${mode}`];
  const client = await createClient({ adapter, identity: { adapterId: 'grok-build', runtimeConfigId: 'interject-fixture' } });
  return { adapter, client };
}

test('Grok interject routes text to the active native session', async () => {
  const { adapter, client } = await open('active');
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    expect(session.capabilities.extensions).toContainEqual({ name: 'x-anureo/session-interject', version: '1' });
    const other = await client.sessions.create({ cwd: process.cwd() });
    await expect(adapter.interject(session.id, 'too soon')).rejects.toMatchObject({ code: 'TURN_NOT_ACTIVE' });
    const turn = await session.submit({ input: 'start' });
    const otherTurn = await other.submit({ input: 'other' });
    await expect(adapter.interject(session.id, ' \n ')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(turn.steer({ input: 'exact turn' })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
    expect(await adapter.interject(session.id, 'Change course.')).toEqual({ status: 'queued' });
    expect(await turn.result()).toMatchObject({ status: 'completed', text: 'Running. Change course.' });
    expect(await adapter.interject(other.id, 'Keep going.')).toEqual({ status: 'queued' });
    expect(await otherTurn.result()).toMatchObject({ status: 'completed', text: 'Running. Keep going.' });
    await expect(adapter.interject(session.id, 'too late')).rejects.toMatchObject({ code: 'TURN_NOT_ACTIVE' });
    await session.close();
    await expect(adapter.interject(session.id, 'closed')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  } finally { await client.dispose(); }
});

test('Grok interject returns queue acceptance even if the original prompt ends first', async () => {
  const { adapter, client } = await open('late');
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    const turn = await session.submit({ input: 'start' });
    expect(await adapter.interject(session.id, 'Follow up.')).toEqual({ status: 'queued' });
    expect(await turn.result()).toMatchObject({ status: 'completed', text: 'Running. ' });
  } finally { await client.dispose(); }
});

test('Grok interject reports unsupported versions without stopping or replacing the prompt', async () => {
  const { adapter, client } = await open('unsupported');
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    const turn = await session.submit({ input: 'start' });
    const error = await rejectionOf(adapter.interject(session.id, 'Change course.'));
    expect(error).toMatchObject({ code: 'CAPABILITY_UNSUPPORTED', outcomeUnknown: false });
    expect(session.capabilities.extensions).not.toContainEqual({ name: 'x-anureo/session-interject', version: '1' });
    await session.interrupt();
    expect(await turn.result()).toMatchObject({ status: 'interrupted', text: 'Running. ' });
  } finally { await client.dispose(); }
});

test('a stranded native interjection starts a distinct turn and completes once', async () => {
  const { adapter, client } = await open('native-followup');
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    const events = session.events()[Symbol.asyncIterator]();
    const original = await session.submit({ input: 'start' });
    expect(await adapter.interject(session.id, 'Follow up.', 'interject-1')).toEqual({ status: 'queued' });
    expect(await original.result()).toMatchObject({ status: 'completed', text: 'Running. ' });
    const starts = [];
    let answer: string | undefined;
    let ended = 0;
    for (;;) {
      const next = await events.next();
      if (next.done) break;
      const e = next.value;
      if (e.type === 'turn/started') starts.push(e.payload);
      if (e.turnId === 'remote-turn-1' && e.type === 'item/completed' && e.payload.item.type === 'agentMessage') answer = e.payload.item.text;
      if (e.type === 'turn/completed' && e.payload.turnId === 'remote-turn-1') ended++;
      if (e.type === 'notice' && JSON.stringify(e.payload.raw).includes('/fixture/done')) break;
    }
    expect(starts).toHaveLength(2);
    expect(starts[1]).toEqual({ turnId: 'remote-turn-1', nativeTurnId: 'interject-1', origin: 'native', sourceInterjectionId: 'interject-1' });
    expect(answer).toBe('Follow-up response.');
    expect(ended).toBe(1);
    expect(session.snapshot.activeTurnIds).toEqual([]);
    await events.return?.();
  } finally { await client.dispose(); }
});

test('Grok interject reports an unknown outcome for an invalid native receipt', async () => {
  const { adapter, client } = await open('invalid-receipt');
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    const turn = await session.submit({ input: 'start' });
    const error = await rejectionOf(adapter.interject(session.id, 'Change course.'));
    expect(error).toMatchObject({ code: 'PROTOCOL_ERROR', outcomeUnknown: true });
    expect(await turn.result()).toMatchObject({ status: 'completed', text: 'Running. Change course.' });
  } finally { await client.dispose(); }
});
