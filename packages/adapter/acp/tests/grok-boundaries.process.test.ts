import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createClient, type Session } from '@anureo/sdk';
import { createGrokBuildAcpAdapter } from '../src/index';
import { rejectionOf } from './test-helpers';

const fixture = resolve(import.meta.dirname, 'fixtures/grok-acp.mjs');

test('Grok forks and rewinds exact native prompt boundaries across duplicate text and replay pages', async () => {
  const adapter = createGrokBuildAcpAdapter({ command: process.execPath, requestTimeoutMs: 5_000 });
  adapter.options.args = [fixture, '--native-boundaries'];
  const identity = { adapterId: 'grok-build', runtimeConfigId: 'boundaries' };
  const client = await createClient({ adapter, identity });
  try {
    const cwd = process.cwd();
    const childCwd = resolve(cwd, 'packages');
    const source = await client.sessions.create({ cwd });
    const submitted = await (await source.submit({ input: 'Repeated' })).result();
    expect(submitted.status).toBe('completed');
    await (await source.submit({ input: 'Repeated' })).result();
    await (await source.submit({ input: 'Last' })).result();

    const history = (session: Session, requestId: string) => session.request('history/read', { sessionId: session.id, requestId });
    const firstPage = await source.request('history/read', { sessionId: source.id, requestId: 'page-one', limit: 1 });
    const nextPage = await source.request('history/read', { sessionId: source.id, requestId: 'page-two',
      cursor: firstPage.nextCursor!, snapshotToken: firstPage.snapshotToken, limit: 1 });
    expect(firstPage.items[0]?.item.type).toBe('userMessage');
    expect(nextPage.items[0]?.item.type).toBe('agentMessage');
    expect(nextPage.items[0]?.turnId).toBe(firstPage.items[0]?.turnId);
    const prompts = (await history(source, 'parents')).items.filter(entry => entry.item.type === 'userMessage');
    expect(new Set(prompts.map(entry => entry.nativeTurnId)).size).toBe(3);

    const fork = (turnId: string, relation: 'before' | 'through', sessionId: string) => client.openSession({
      requestId: sessionId, binding: { sessionId, ...identity }, cwd: childCwd, mode: 'fork',
      fork: { sourceSessionId: source.id, sourceCwd: cwd, nativeRef: source.binding.nativeRef, boundary: { turnId, relation } },
    });
    const first = prompts[0]!.nativeTurnId!;
    const second = prompts[1]!.nativeTurnId!;
    const third = prompts[2]!.nativeTurnId!;
    const beforeSecond = await fork(second, 'before', 'before-second');
    const throughSecond = await fork(second, 'through', 'through-second');
    const beforeFirst = await fork(first, 'before', 'empty');
    expect((await history(beforeSecond, 'one')).items.filter(entry => entry.item.type === 'userMessage')).toHaveLength(1);
    expect((await history(throughSecond, 'two')).items.filter(entry => entry.item.type === 'userMessage')).toHaveLength(2);
    expect((await history(beforeFirst, 'empty-history')).items).toEqual([]);

    const rewound = await source.request('session/revert', { sessionId: source.id, requestId: 'rewind',
      boundary: { turnId: first, relation: 'through' }, scope: 'conversation' });
    expect(rewound).toMatchObject({ appliedScope: 'conversation', removedNativeTurnIds: [second, third] });
    expect((await history(source, 'after-rewind')).items.filter(entry => entry.item.type === 'userMessage').map(entry => entry.nativeTurnId)).toEqual([first]);
    const stalePage = source.request('history/read', { sessionId: source.id, requestId: 'stale-page',
      cursor: firstPage.nextCursor!, snapshotToken: firstPage.snapshotToken, limit: 1 });
    expect(await rejectionOf(stalePage)).toMatchObject({ code: 'HISTORY_CHANGED' });
    expect(await rejectionOf(fork(second, 'through', 'removed-prompt'))).toMatchObject({ code: 'TURN_NOT_FOUND' });
  } finally { await client.dispose(); }
});
