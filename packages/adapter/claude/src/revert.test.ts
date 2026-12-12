import { expect, test } from 'bun:test';
import { InMemorySessionStore, type SDKMessage, type SDKUserMessage, type SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { BoundedEventQueue, createClient, HarnessSdkError, type SessionEventSink } from '@anureo/sdk';
import { createClaudeAdapter, type ClaudeAdapterOptions, type ClaudeQuery } from './index';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const history: SessionMessage[] = [{ type: 'user', uuid: 'historical', session_id: 'native', parent_tool_use_id: null, parent_agent_id: null, message: { role: 'user', content: 'old' } }];
/** Expose each query generation so revert tests can pause history reads and drive old/new streams.
 * Tests release any history or cleanup gates before disposing the client in finally. */
async function fixture({
  getSessionMessages = async () => history,
  onFirstQueryReturn,
}: {
  getSessionMessages?: ClaudeAdapterOptions['getSessionMessages'];
  onFirstQueryReturn?: () => Promise<void>;
} = {}) {
  const queries: Array<{ output: BoundedEventQueue<SDKMessage>; input: AsyncIterator<SDKUserMessage>; closed: number }> = [];
  const client = await createClient({
    adapter: createClaudeAdapter({ sessionStore: new InMemorySessionStore(), getSessionMessages, queryFactory: ({ prompt }) => {
      if (typeof prompt === 'string') throw new Error('Expected streaming input');
      const q = { output: new BoundedEventQueue<SDKMessage>(), input: prompt[Symbol.asyncIterator](), closed: 0 };
      const onReturn = queries.length === 0 ? onFirstQueryReturn : undefined;
      queries.push(q);
      const query: ClaudeQuery = {
        [Symbol.asyncIterator]: () => q.output[Symbol.asyncIterator](),
        close: () => { q.closed++; q.output.end(); }, interrupt: async () => undefined,
        setModel: async () => {}, setPermissionMode: async () => {}, setMaxThinkingTokens: async () => {}, applyFlagSettings: async () => {},
        supportedModels: async () => [], rewindFiles: async () => ({ canRewind: true }),
        ...(onReturn ? { return: onReturn } : {}),
      };
      return query;
    } }),
    identity: { adapterId: 'claude', runtimeConfigId: 'revert' },
  });
  const session = await client.sessions.create({ cwd: process.cwd() });
  const send = (index: number, value: Record<string, unknown>) => queries[index]!.output.write(value as unknown as SDKMessage);
  return { client, session, queries,
    revert: (requestId: string) => session.request('session/revert', { sessionId: session.id, requestId, scope: 'conversation', boundary: { turnId: 'historical-turn', nativeTurnId: 'historical', relation: 'before' } }),
    async nextInputUuid(index: number) { const next = await queries[index]!.input.next(); if (next.done) throw new Error('Expected an input'); return next.value.uuid!; },
    assistant: (index: number, uuid: string) => send(index, { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [uuid], message: { id: 'message', role: 'assistant', content: [{ type: 'text', text: 'working' }] } }),
    result: (index: number, uuid: string, text: string) => send(index, { type: 'result', subtype: 'success', is_error: false, num_turns: 1, user_message_uuids: [uuid], result: text, usage: {} }),
  };
}

test('Claude rejects revert for pending and active inputs, then creates a distinct execution after idle revert', async () => {
  let reads = 0;
  const f = await fixture({ getSessionMessages: async () => { reads++; return history; } });
  try {
    const pending = f.session.submit({ input: 'first' });
    const firstInputUuid = await f.nextInputUuid(0);
    await expect(f.revert('pending')).rejects.toMatchObject({ code: 'SESSION_BUSY', outcomeUnknown: false });
    await f.assistant(0, firstInputUuid);
    const first = await pending;
    await expect(f.revert('active')).rejects.toMatchObject({ code: 'SESSION_BUSY', outcomeUnknown: false });
    expect(reads).toBe(0);
    expect(f.queries[0]!.closed).toBe(0);
    await f.result(0, firstInputUuid, 'first final');
    expect((await first.result()).text).toBe('first final');
    await f.revert('idle');
    expect(f.queries).toHaveLength(2);
    expect(f.queries[0]!.closed).toBe(1);
    const next = f.session.submit({ input: 'second' });
    const secondInputUuid = await f.nextInputUuid(1);
    await f.result(1, secondInputUuid, 'second final');
    const second = await next;
    expect(second.id).not.toBe(first.id);
    expect((await second.result()).text).toBe('second final');
    expect((await first.result()).text).toBe('first final');
  } finally { await f.client.dispose(); }
});

test('Claude holds revert admission across awaits and rejects competing input, config and revert', async () => {
  const lookupEntered = deferred(), releaseLookup = deferred();
  const cleanupEntered = deferred(), releaseCleanup = deferred();
  const f = await fixture({
    getSessionMessages: async () => { lookupEntered.resolve(); await releaseLookup.promise; return history; },
    onFirstQueryReturn: async () => { cleanupEntered.resolve(); await releaseCleanup.promise; },
  });
  try {
    const reverting = f.revert('first');
    await lookupEntered.promise;
    await expect(f.session.submit({ input: 'racing input' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    await expect(f.revert('second')).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    await expect(f.session.request('session/config/set', { sessionId: f.session.id, requestId: 'config', patch: { model: 'new-model' } })).rejects.toMatchObject({ code: 'SESSION_BUSY' });

    releaseLookup.resolve();
    await cleanupEntered.promise;
    expect(f.queries).toHaveLength(1);
    expect(f.queries[0]!.closed).toBe(1);
    await expect(f.session.submit({ input: 'input during cleanup' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    releaseCleanup.resolve();
    await reverting;

    const next = f.session.submit({ input: 'after revert' });
    const inputUuid = await f.nextInputUuid(1);
    await f.result(1, inputUuid, 'new execution');
    expect((await (await next).result()).text).toBe('new execution');
  } finally {
    releaseLookup.resolve();
    releaseCleanup.resolve();
    await f.client.dispose();
  }
});

test('a failed Claude boundary lookup releases revert admission without replacing the query', async () => {
  const f = await fixture({ getSessionMessages: async () => { throw new HarnessSdkError('TURN_NOT_FOUND'); } });
  try {
    await expect(f.revert('missing')).rejects.toMatchObject({ code: 'TURN_NOT_FOUND' });
    expect(f.session.snapshot.status).toBe('ready');
    const pending = f.session.submit({ input: 'still usable' });
    const inputUuid = await f.nextInputUuid(0);
    await f.result(0, inputUuid, 'original query');
    expect((await (await pending).result()).text).toBe('original query');
    expect(f.queries).toHaveLength(1);
  } finally { await f.client.dispose(); }
});

test('disposing Claude during a boundary lookup cannot create a replacement query later', async () => {
  const lookupEntered = deferred(), releaseLookup = deferred(), lookupReturning = deferred();
  const f = await fixture({ getSessionMessages: async () => { lookupEntered.resolve(); await releaseLookup.promise; lookupReturning.resolve(); return history; } });
  try {
    const reverting = f.revert('closing');
    const rejected = reverting.catch(cause => cause as unknown);
    await lookupEntered.promise;
    await f.client.dispose();
    releaseLookup.resolve(); await lookupReturning.promise;
    expect(await rejected).toMatchObject({ code: 'OBSERVATION_CLOSED' });
    // lookupReturning does not mean revert has finished; give its continuation a chance
    // to run before checking for a replacement query.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.queries).toHaveLength(1);
    expect(f.queries[0]!.closed).toBe(1);
  } finally { releaseLookup.resolve(); await f.client.dispose(); }
});

test('a Claude revert whose replacement query cannot start latches the failure on the backend session', async () => {
  // Drive the adapter directly: through a client, core's recovery handling would mask the backend state.
  let launches = 0;
  const adapter = createClaudeAdapter({ sessionStore: new InMemorySessionStore(), getSessionMessages: async () => history, queryFactory: ({ prompt }) => {
    if (typeof prompt === 'string') throw new Error('Expected streaming input');
    if (++launches > 1) throw new Error('private launch failure');
    const output = new BoundedEventQueue<SDKMessage>();
    return {
      [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
      close: () => output.end(), interrupt: async () => undefined,
      setModel: async () => {}, setPermissionMode: async () => {}, setMaxThinkingTokens: async () => {}, applyFlagSettings: async () => {},
      supportedModels: async () => [], rewindFiles: async () => ({ canRewind: true }),
    } satisfies ClaudeQuery;
  } });
  const sink: SessionEventSink = {
    emit: async () => {}, tryEmit: () => true, bindSubmission: async () => {},
    requestInteraction: async () => { throw new Error('Unexpected interaction'); }, resolveInteraction: async () => {}, fail: async () => {},
  };
  const backend = await adapter.openSession({ requestId: 'open', mode: 'new', binding: { sessionId: 's', adapterId: 'claude', runtimeConfigId: 'r' }, cwd: process.cwd() }, sink);
  try {
    await expect(backend.execute('session/revert', { requestId: 'revert', sessionId: 's', scope: 'conversation', boundary: { turnId: 'historical-turn', nativeTurnId: 'historical', relation: 'before' } })).rejects.toMatchObject({ code: 'CLAUDE_REVERT_FAILED' });
    // The retired query must not be reused: later requests report why the session cannot run.
    await expect(backend.execute('input/submit', { requestId: 'input', sessionId: 's', submissionId: 'sub', input: [{ type: 'text', text: 'after failed revert' }], delivery: 'native' })).rejects.toMatchObject({ code: 'CLAUDE_REVERT_FAILED' });
  } finally { await adapter.dispose(); }
});
