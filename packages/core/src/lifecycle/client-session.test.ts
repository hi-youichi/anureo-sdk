// Exercises cooperating client/session lifecycle contracts; must not replace production admission or cleanup policy.
import { expect, test } from 'bun:test';
import sdkPackage from '../../package.json' with { type: 'json' };
import { Client, createClient, HarnessSdkError, type ClientOptions, type HarnessAdapter, type SessionEventSink, type SessionMethod } from '../index';
import { AHP_PROTOCOL_CONTRACT, AHP_PROTOCOL_VERSION, type AhpEvent, type AhpRequestMap, type AhpResultMap, type Capabilities } from '@anureo/protocol';
import { deferred } from './deferred';

/** Fixture close receipt keeps native stop unconfirmed so tests cannot mistake observation teardown for execution completion. */
const closeResult = { closed: true, observationClosed: true, executionStopped: 'unconfirmed' } as const;
/** Fixture negotiation advertises the controls used below; tests override behavior through Run rather than capability bypasses. */
const capabilities: Capabilities = {
  input: { delivery: ['native', 'afterTurn'], steer: { target: 'turn', atomicMatch: true }, interrupt: { targets: ['turn','session'], reportsPendingInputs: true } },
  turn: { inputModalities: ['text'], overrides: ['model'] },
  session: { history: true, resume: true, fork: ['before'], revert: ['conversation'] },
  config: { options: [{ id: 'model', scope: 'session', schema: { type: 'string' } }] },
  review: true, compact: true, goal: { actions: ['set','clear'] }, interactions: ['userInput'],
};
/** fixture supplies this callback to its backend execute port, recording dispatch before the test controls events, receipt or rejection. */
type Run = (method: SessionMethod, params: AhpRequestMap[SessionMethod], sink: SessionEventSink) => Promise<unknown>;
/** Build a public client/session around Run and return native dispatch, event and release probes. Client invokes the fixture adapter ports; setup failures reject. Tests own gates/readers and must await client.dispose in finally; the fixture starts no processes. */
async function fixture(run: Run, options: Partial<ClientOptions> = {}, wait?: { timeoutMs: number }, supported: Capabilities = capabilities) {
  // Native open assigns the sink before session creation resolves or any test can dispatch.
  let sink!: SessionEventSink, disposals = 0;
  const calls: Array<{ method: SessionMethod; params: AhpRequestMap[SessionMethod] }> = [];
  const adapter: HarnessAdapter = {
    /** withStructuredOutput forwards Client.initialize here; assert negotiation and return capabilities without acquiring native resources. */
    async initialize(p) { expect(p.protocolContract).toBe(AHP_PROTOCOL_CONTRACT); return { protocolVersion: 1, protocolContract: AHP_PROTOCOL_CONTRACT, runtime: { name: 'fixture', version: '1', adapter: 'fixture' }, capabilities: supported }; },
    /** OutputSession.open invokes this port; capture its forwarding sink and return an owned in-memory backend. */
    async openSession(p, events) {
      sink = events;
      return { binding: p.binding, capabilities: supported,
        /** OutputSession.execute invokes this backend port; record the attempt and propagate Run's receipt or rejection without retries. */
        async execute<M extends SessionMethod>(method: M, params: AhpRequestMap[M]): Promise<AhpResultMap[M]> { calls.push({ method, params }); return await run(method, params, sink) as AhpResultMap[M]; },
        /** OutputSession.dispose releases this backend; count attempts so tests can detect repeated cleanup. */
        async dispose() { disposals++; },
      };
    },
    /** Client.dispose reaches this through the output wrapper after session cleanup; the fixture owns no adapter resources. */
    async dispose() {},
  };
  const client = await createClient({ adapter, identity: { adapterId: 'fixture', runtimeConfigId: 'local' }, ...options }, wait);
  return { client, adapter, session: await client.sessions.create({ cwd: process.cwd() }), calls,
    /** Tests read the captured forwarding sink after open resolves, including for events after a caller wait ends. */
    get sink() { return sink; },
    /** Tests read completed native release attempts after awaiting lifecycle cleanup. */
    get disposals() { return disposals; }
  };
}
/** Test Run callbacks await ordered turn/started publication before binding or item events; sink rejection stops the simulated native sequence. */
async function started(sink: SessionEventSink, turnId: string) { await sink.emit({ type: 'turn/started', payload: { turnId } }); }
/** Tests and Run callbacks await final-item then terminal publication, propagating sink failure. Reuse the item ID across turns to expose missing execution isolation; callers still own fixture cleanup. */
async function completed(sink: SessionEventSink, turnId: string, text = 'answer') {
  await sink.emit({ type: 'item/completed', payload: { item: { id: 'reused', type: 'agentMessage', text, phase: 'final' } } }, { turnId });
  await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } });
}
/** Submission-specific Run callbacks recover their known request type here; this test assertion neither validates params nor changes native admission. */
const asSubmitParams = (p: AhpRequestMap[SessionMethod]) => p as AhpRequestMap['input/submit'];

/** Publish the start, then explicitly bind the submission. Run callbacks can still gate or omit a native acceptance receipt. */
async function startAndBind(sink: SessionEventSink, { submissionId, turnId }: { submissionId: string; turnId: string }) {
  await started(sink, turnId);
  await sink.bindSubmission(submissionId, turnId);
}

/** Publish the start and return a receipt so OutputSession.execute can bind the submission from it. */
async function startWithReceipt(sink: SessionEventSink, { submissionId, turnId }: { submissionId: string; turnId: string }): Promise<AhpResultMap['input/submit']> {
  await started(sink, turnId);
  return { submissionId, accepted: true, disposition: 'started', turnId };
}

/** Gate the native receipt after binding and require submit to return a Turn first; the public observer must reach completion without an acknowledgement dependency. Finally release both gate and client. */
function hookRequest(sessionId: string, requestId: string, input: string): AhpRequestMap['input/submit'] {
  return { sessionId, requestId, submissionId: `input-${requestId}`, delivery: 'native', input: [{ type: 'text', text: input }] };
}

test('input hooks apply to submit, steer and raw requests and validate the final detached input', async () => {
  const seen: string[] = [];
  const validators: NonNullable<NonNullable<ClientOptions['hooks']>['beforeInput']>[number][] = [
    event => {
      seen.push(`${event.method}:${(event.input[0] as { text: string }).text}`);
      Object.assign(event.input[0]!, { text: 'callback mutation' });
    },
    event => { expect(event.input[0]).toMatchObject({ text: 'final' }); },
  ];
  const f = await fixture(async (method, p, sink) => {
    const submission = asSubmitParams(p);
    if (method === 'turn/steer') return { submissionId: submission.submissionId, accepted: true, turnId: 'active' };
    if (submission.requestId !== 'raw') {
      await started(sink, 'active');
      await sink.bindSubmission(submission.submissionId, 'active');
    }
    return { submissionId: submission.submissionId, disposition: 'dispatched' };
  }, { hooks: {
    inputRevision: 'r1',
    transformInput: [
      () => [{ type: 'text', text: 'intermediate' }],
      event => { expect(event.input[0]).toMatchObject({ text: 'intermediate' }); return [{ type: 'text', text: 'final' }]; },
    ],
    beforeInput: validators,
  } });
  try {
    validators.push(() => ({ action: 'deny' }));
    expect(f.client.inputHookRevision).toBe('r1');
    const turn = await f.session.submit({ input: 'submit', delivery: 'afterTurn' });
    await turn.steer({ input: 'steer' });
    await f.session.request('input/submit', hookRequest(f.session.id, 'raw', 'raw'));
    expect(seen).toEqual(['input/submit:final', 'turn/steer:final', 'input/submit:final']);
    expect(f.calls.map(call => asSubmitParams(call.params).input)).toEqual(Array.from({ length: 3 }, () => [{ type: 'text', text: 'final' }]));
    expect(f.calls[0]!.params).toMatchObject({ delivery: 'afterTurn' });
    expect(f.calls[1]!.params).toMatchObject({ expectedTurnId: 'active' });
  } finally { await f.client.dispose(); }
});

test('input policy rejection is deduplicated and sends only safe failure metadata', async () => {
  const entered = deferred<void>(), release = deferred<void>();
  let ran = 0;
  const f = await fixture(async () => { throw new Error('unexpected native dispatch'); }, { hooks: {
    inputRevision: 'r1',
    beforeInput: [async () => {
      ran++;
      entered.resolve();
      await release.promise;
      throw new HarnessSdkError('PRIVATE_ERROR', 'private callback error', false, true);
    }],
  } });
  const events: AhpEvent[] = [];
  const reading = (async () => { try { for await (const event of f.session.events()) events.push(event); } catch {} })();
  try {
    const params = hookRequest(f.session.id, 'once', 'private input');
    const first = f.session.request('input/submit', params);
    const duplicate = f.session.request('input/submit', params);
    await entered.promise;
    await expect(f.session.request('input/submit', { ...params, input: [{ type: 'text', text: 'different' }] }))
      .rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT' });
    const safe = { code: 'HOOK_FAILED', message: 'HOOK_FAILED', outcomeUnknown: false };
    const outcomes = Promise.allSettled([first, duplicate]);
    release.resolve();
    expect(await outcomes).toMatchObject([
      { status: 'rejected', reason: safe }, { status: 'rejected', reason: safe },
    ]);
    await f.sink.emit({ type: 'notice', payload: { severity: 'info', code: 'BARRIER', message: 'barrier' } });
    expect(events.filter(event => event.type === 'submission/status')).toMatchObject([
      { payload: { submissionId: params.submissionId, status: 'rejected', error: safe } },
    ]);
    expect(ran).toBe(1);
    expect(f.calls).toHaveLength(0);
  } finally { release.resolve(); await f.client.dispose(); await reading; }
});

test('deny, invalid replacement and oversized inputs stop before backend submission', async () => {
  const f = await fixture(async () => { throw new Error('unexpected native dispatch'); }, {
    runtime: { queue: { maxFrameBytes: 1_024 } },
    hooks: {
      inputRevision: 'r1',
      transformInput: [event => {
        const block = event.input[0];
        if (block?.type !== 'text') return;
        switch (block.text) {
          case 'invalid': return [];
          case 'large': return [{ type: 'text', text: 'x'.repeat(2_048) }];
          case 'image': return [{ type: 'image', mimeType: 'image/png', data: 'AA==' }];
        }
      }],
      beforeInput: [() => ({ action: 'deny' })],
    },
  }, undefined, { ...capabilities, turn: { ...capabilities.turn, outputSchema: true } });
  try {
    for (const [input, code] of [
      ['deny', 'HOOK_DENIED'], ['invalid', 'HOOK_FAILED'],
      ['large', 'FRAME_TOO_LARGE'], ['image', 'CAPABILITY_UNSUPPORTED'],
    ] as const) {
      const outputSchema = input === 'deny' ? { type: 'invalid-schema-type' } : undefined;
      await expect(f.session.submit({ input, outputSchema })).rejects.toMatchObject({ code, outcomeUnknown: false });
    }
    expect(f.calls).toHaveLength(0);
  } finally { await f.client.dispose(); }
});

test('cancelQueued cancels the current hook batch once and returns both local and native IDs', async () => {
  const entered = deferred<void>(), release = deferred<void>(), aborted = deferred<void>();
  const f = await fixture(async (method, params) => {
    if (method === 'session/interrupt') return { accepted: true, cancelled: ['native'] };
    return { submissionId: asSubmitParams(params).submissionId, disposition: 'dispatched' };
  }, { hooks: {
    inputRevision: 'r1',
    beforeInput: [async (event, { signal }) => {
      if (event.requestId !== 'first') return;
      signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      entered.resolve();
      await release.promise;
    }],
  } }, undefined, { ...capabilities, input: { ...capabilities.input!, interrupt: { ...capabilities.input!.interrupt!, cancelQueued: true } } });
  try {
    const first = f.session.request('input/submit', hookRequest(f.session.id, 'first', 'x'));
    const second = f.session.request('input/submit', hookRequest(f.session.id, 'second', 'x'));
    await entered.promise;
    const params = { sessionId: f.session.id, requestId: 'interrupt', cancelQueued: true };
    const interrupted = f.session.request('session/interrupt', params);
    const third = f.session.request('input/submit', hookRequest(f.session.id, 'third', 'x'));
    const replay = f.session.request('session/interrupt', params);
    await aborted.promise;
    const cancelled = { code: 'REQUEST_ABORTED', outcomeUnknown: false };
    await expect(first).rejects.toMatchObject(cancelled);
    await expect(second).rejects.toMatchObject(cancelled);
    const receipt: AhpResultMap['session/interrupt'] = { accepted: true, cancelled: ['input-first', 'input-second', 'native'] };
    await expect(interrupted).resolves.toEqual(receipt);
    await expect(replay).resolves.toEqual(receipt);
    await expect(third).resolves.toMatchObject({ submissionId: 'input-third' });
    release.resolve();
    expect(f.calls.map(call => call.method)).toEqual(['session/interrupt', 'input/submit']);
  } finally { release.resolve(); await f.client.dispose(); }
});

test('an unsupported queue interrupt leaves hooks pending and a native refusal preserves local cancellation', async () => {
  for (const supportsCancellation of [false, true]) {
    const entered = deferred<void>(), release = deferred<void>();
    const f = await fixture(async (method, params) => {
      if (method === 'session/interrupt') throw new HarnessSdkError('NATIVE_REFUSED');
      return { submissionId: asSubmitParams(params).submissionId, disposition: 'dispatched' };
    }, { hooks: { inputRevision: 'r1', beforeInput: [async () => { entered.resolve(); await release.promise; }] } }, undefined, {
      ...capabilities,
      input: { ...capabilities.input!, interrupt: { ...capabilities.input!.interrupt!, cancelQueued: supportsCancellation } },
    });
    try {
      const waiting = f.session.request('input/submit', hookRequest(f.session.id, 'held', 'x'));
      const outcome = Promise.allSettled([waiting]);
      await entered.promise;
      await expect(f.session.interrupt({ cancelQueued: true })).rejects.toMatchObject({
        code: supportsCancellation ? 'NATIVE_REFUSED' : 'CAPABILITY_UNSUPPORTED',
      });
      release.resolve();
      if (supportsCancellation) {
        expect(await outcome).toMatchObject([{ status: 'rejected', reason: { code: 'REQUEST_ABORTED', outcomeUnknown: false } }]);
      } else {
        expect(await outcome).toMatchObject([{ status: 'fulfilled', value: { submissionId: 'input-held' } }]);
      }
      expect(f.calls.map(call => call.method)).toEqual([supportsCancellation ? 'session/interrupt' : 'input/submit']);
    } finally { release.resolve(); await f.client.dispose(); }
  }
});

test('closing and observation failure reject inputs still in hooks with a definite outcome', async () => {
  for (const mode of ['close', 'dispose', 'fail'] as const) {
    const entered = deferred<void>(), release = deferred<void>();
    const f = await fixture(async () => closeResult, { hooks: {
      inputRevision: 'r1',
      beforeInput: [async () => { entered.resolve(); await release.promise; }],
    } });
    try {
      const waiting = f.session.submit({ input: 'held' });
      await entered.promise;
      const closing = mode === 'fail' ? f.sink.fail(new HarnessSdkError('PROTOCOL_ERROR')) : f.session[mode]();
      const code = { close: 'SESSION_CLOSING', dispose: 'SESSION_CLOSED', fail: 'PROTOCOL_ERROR' }[mode];
      await expect(waiting).rejects.toMatchObject({ code, outcomeUnknown: false });
      release.resolve();
      await closing;
      expect(f.calls.map(call => call.method)).toEqual(mode === 'close' ? ['session/close'] : []);
    } finally { release.resolve(); await f.client.dispose(); }
  }
});

test('a hook deadline frees the queue while an uncooperative callback is still running', async () => {
  const entered = deferred<void>(), release = deferred<void>();
  let signal: AbortSignal | undefined;
  const f = await fixture(async (_method, params) => ({ submissionId: asSubmitParams(params).submissionId, disposition: 'dispatched' }), { hooks: {
    inputRevision: 'r1',
    timeoutMs: 40,
    beforeInput: [async (event, context) => {
      if (event.requestId !== 'held') return;
      signal = context.signal;
      entered.resolve();
      await release.promise;
    }],
  } });
  try {
    const waiting = f.session.request('input/submit', hookRequest(f.session.id, 'held', 'x'));
    await entered.promise;
    await expect(waiting).rejects.toMatchObject({ code: 'HOOK_TIMEOUT', outcomeUnknown: false });
    expect(signal?.aborted).toBe(true);
    await f.session.request('input/submit', hookRequest(f.session.id, 'next', 'x'));
    release.resolve();
    expect(f.calls.map(call => call.params.requestId)).toEqual(['next']);
  } finally { release.resolve(); await f.client.dispose(); }
});

test('hook handoff keeps caller wait cancellation and backend observation closure independent', async () => {
  const entered = deferred<void>(), allow = deferred<void>(), sent = deferred<void>(), receipt = deferred<void>();
  const f = await fixture(async (_method, params) => {
    sent.resolve();
    await receipt.promise;
    return { submissionId: asSubmitParams(params).submissionId, disposition: 'dispatched' };
  }, { hooks: { inputRevision: 'r1', beforeInput: [async () => { entered.resolve(); await allow.promise; }] } });
  try {
    const params = hookRequest(f.session.id, 'wait', 'x');
    const signal = new AbortController();
    const first = f.session.request('input/submit', params, { signal: signal.signal });
    const follower = f.session.request('input/submit', params);
    await entered.promise;
    const aborted = Promise.allSettled([first]);
    signal.abort();
    expect(await aborted).toMatchObject([{ status: 'rejected', reason: { code: 'REQUEST_ABORTED', outcomeUnknown: true } }]);
    allow.resolve();
    await sent.promise;
    const closed = Promise.allSettled([follower]);
    await f.session.dispose();
    expect(await closed).toMatchObject([{ status: 'rejected', reason: { code: 'OBSERVATION_CLOSED', outcomeUnknown: true } }]);
    expect(f.calls).toHaveLength(1);
  } finally { allow.resolve(); receipt.resolve(); await f.client.dispose(); }
});

test('pending input bytes are bounded across sessions and released by cancellation', async () => {
  const entered = deferred<void>(), release = deferred<void>();
  const f = await fixture(async (_method, params) => ({ submissionId: asSubmitParams(params).submissionId, disposition: 'dispatched' }), {
    runtime: { queue: { maxBytes: 2_048 } },
    hooks: { inputRevision: 'r1', beforeInput: [async event => {
      if (event.requestId === 'hold') { entered.resolve(); await release.promise; }
    }] },
  });
  try {
    const other = await f.client.sessions.create({ cwd: process.cwd() });
    const first = f.session.request('input/submit', hookRequest(f.session.id, 'hold', 'x'.repeat(1_400)));
    await entered.promise;
    await expect(other.request('input/submit', hookRequest(other.id, 'oversubscribed', 'x'.repeat(1_400))))
      .rejects.toMatchObject({ code: 'BACKPRESSURE_EXCEEDED', outcomeUnknown: false });
    // This session can still process an independent small request.
    await other.request('input/submit', hookRequest(other.id, 'small', 'x'));
    const cancelled = Promise.allSettled([first]);
    await f.session.dispose();
    expect(await cancelled).toMatchObject([{ status: 'rejected', reason: { code: 'SESSION_CLOSED', outcomeUnknown: false } }]);
    await other.request('input/submit', hookRequest(other.id, 'large', 'x'.repeat(1_400)));
    expect(f.calls.map(call => call.params.requestId)).toEqual(['small', 'large']);
  } finally { release.resolve(); await f.client.dispose(); }
});

test('submit returns a Turn from binding before a delayed receipt; no public Submission stage', async () => {
  const ack = deferred<void>();
  const f = await fixture(async (_m, p, sink) => {
    const { submissionId } = asSubmitParams(p);
    await startAndBind(sink, { submissionId, turnId: 'actual' });
    await ack.promise;
    return { submissionId, disposition: 'dispatched' };
  });
  try {
    const turn = await f.session.submit({ input: 'x' }, { timeoutMs: 100 });
    expect(turn.id).toBe('actual'); expect('accepted' in turn).toBe(false);
    await completed(f.sink, turn.id); expect((await turn.result()).text).toBe('answer');
  } finally { ack.resolve(); await f.client.dispose(); }
});

/** Publish native completion before association, then bind without an acceptance receipt. The public Turn must expose retained early text; finally dispose the client. */
test('a backend without acceptance receipts binds a previously completed native result', async () => {
  const f = await fixture(async (_m, p, sink) => {
    await started(sink, 'actual'); await completed(sink, 'actual', 'early');
    await sink.bindSubmission(asSubmitParams(p).submissionId, 'actual');
    return { submissionId: asSubmitParams(p).submissionId, disposition: 'dispatched' };
  });
  try { expect(await (await f.session.submit({ input: 'x' })).result()).toMatchObject({ text: 'early', status: 'completed' }); }
  finally { await f.client.dispose(); }
});

/** Bind two inputs to one execution. Caller abort ends one result wait, then disposal cancels that handle's pending observations while its sibling still receives the terminal event and result. */
test('two submissions share one actual result and independent observers', async () => {
  const f = await fixture(async (_m, p, sink) => {
    const { submissionId } = asSubmitParams(p);
    await startAndBind(sink, { submissionId, turnId: 'shared' });
    return { submissionId, accepted: true, disposition: 'joined', turnId: 'shared' };
  });
  try {
    const first = await f.session.submit({ input: 'a' });
    const sibling = await f.session.submit({ input: 'b' });
    expect(first).not.toBe(sibling);
    expect(first.id).toBe(sibling.id);

    const abort = new AbortController();
    const callerWait = first.result({ signal: abort.signal });
    abort.abort();
    await expect(callerWait).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });

    const firstReader = first.events()[Symbol.asyncIterator]();
    const pendingRead = firstReader.next();
    const pendingResult = first.result().catch(cause => cause);
    const siblingEvents = sibling.events();
    try {
      await first.dispose();
      expect(await pendingResult).toMatchObject({ code: 'REQUEST_ABORTED' });
      expect((await pendingRead).done).toBe(true);
      await expect(first.result()).rejects.toMatchObject({ code: 'TURN_DISPOSED' });

      await completed(f.sink, sibling.id, 'shared answer');
      const eventTypes: AhpEvent['type'][] = [];
      for await (const event of siblingEvents) eventTypes.push(event.type);
      expect(eventTypes).toEqual(['item/completed', 'turn/completed']);
      expect((await sibling.result()).text).toBe('shared answer');
      expect(f.calls).toHaveLength(2);
    } finally {
      await firstReader.return?.();
      await sibling.dispose();
    }
  } finally { await f.client.dispose(); }
});

/** Abort only the association observer of gated native dispatch. Later binding/completion must still publish once; finally release the receipt gate, dispose the client and drain the event reader. */
test('cancelled submit waiting retains dispatch and later association without resending', async () => {
  const sent = deferred<void>(), release = deferred<void>(); let submitted = '';
  const f = await fixture(async (_m, p) => { submitted = asSubmitParams(p).submissionId; sent.resolve(); await release.promise; return { submissionId: submitted, disposition: 'dispatched' }; });
  const events: AhpEvent[] = [];
  const reading = (async () => { try { for await (const event of f.session.events()) events.push(event); } catch {} })();
  try {
    const abort = new AbortController(); const waiting = f.session.submit({ input: 'x' }, { signal: abort.signal });
    await sent.promise; abort.abort(); await expect(waiting).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(f.session.snapshot.status).toBe('ready');
    await startAndBind(f.sink, { submissionId: submitted, turnId: 'late' });
    await completed(f.sink, 'late');
    expect(events.some(e => e.type === 'submission/bound' && e.payload.submissionId === submitted)).toBe(true);
    expect(f.calls).toHaveLength(1);
  } finally { release.resolve(); await f.client.dispose(); await reading; }
});

/** Force repeated native completions through one execution slot. New submissions must rotate older snapshots rather than pin results that predate them; finally release the fixture. */
test('completed snapshots rotate while newly pending submissions do not pin older executions', async () => {
  let n = 0;
  const f = await fixture(async (_m, p, sink) => {
    const turnId = `turn-${++n}`;
    const { submissionId } = asSubmitParams(p);
    await startAndBind(sink, { submissionId, turnId });
    await completed(sink, turnId);
    return { submissionId, accepted: true, disposition: 'started', turnId };
  }, { limits: { maxExecutions: 1, maxSubmissions: 2 } });
  try {
    for (let i = 0; i < 6; i++) expect((await (await f.session.submit({ input: 'x' })).result()).status).toBe('completed');
    expect(f.session.snapshot.status).toBe('ready');
  } finally { await f.client.dispose(); }
});

test('a turn publishes and retains items beyond 2,048', async () => {
  const f = await fixture((_method, params, sink) => startWithReceipt(sink, {
    submissionId: asSubmitParams(params).submissionId, turnId: 'long-turn',
  }));
  const observed: AhpEvent[] = [];
  const reading = (async () => {
    for await (const event of f.session.events()) {
      observed.push(event);
      if (event.type === 'turn/completed') break;
    }
  })();
  void reading.catch(() => {});
  try {
    const turn = await f.session.submit({ input: 'work' });
    for (let index = 0; index < 2_048; index++) {
      const item = { id: `reasoning-${index}`, type: 'reasoning' as const };
      await f.sink.emit({ type: 'item/completed', payload: { item } }, { turnId: turn.id });
    }
    const command = { id: 'command', type: 'toolCall', kind: 'command', title: 'Continue' } as const;
    await f.sink.emit({ type: 'item/started', payload: { item: command } }, { turnId: turn.id });
    await f.sink.emit({ type: 'item/completed', payload: { item: command } }, { turnId: turn.id });
    await f.sink.emit({ type: 'turn/completed', payload: { turnId: turn.id, status: 'completed' } });

    await reading;
    expect(observed.slice(-3).map(event => event.type)).toEqual(['item/started', 'item/completed', 'turn/completed']);
    const result = await turn.result();
    expect(result.status).toBe('completed');
    expect(result.items).toHaveLength(2_049);
    expect(result.items.at(-1)).toEqual(command);
  } finally { await f.client.dispose(); await Promise.allSettled([reading]); }
});

test('a turn publishes and preserves more than 16 MiB of result items', async () => {
  const f = await fixture((_method, params, sink) => startWithReceipt(sink, {
    submissionId: asSubmitParams(params).submissionId, turnId: 'large-turn',
  }));
  let publishedBytes = 0;
  const reading = (async () => {
    for await (const event of f.session.events()) {
      if (event.type === 'item/completed' && event.payload.item.type === 'reasoning') {
        publishedBytes += Buffer.byteLength(event.payload.item.text ?? '');
      }
      if (event.type === 'turn/completed') break;
    }
  })();
  void reading.catch(() => {});
  try {
    const turn = await f.session.submit({ input: 'work' });
    const text = 'x'.repeat(6 * 1024 * 1024);
    for (const id of ['first', 'second', 'third']) {
      await f.sink.emit({ type: 'item/completed', payload: { item: { id, type: 'reasoning', text } } }, { turnId: turn.id });
    }
    await f.sink.emit({ type: 'turn/completed', payload: { turnId: turn.id, status: 'completed' } });

    await reading;
    expect(publishedBytes).toBe(18 * 1024 * 1024);
    const result = await turn.result();
    expect(result.status).toBe('completed');
    expect(result.items.map(item => item.type === 'reasoning' ? item.text?.length : undefined))
      .toEqual([text.length, text.length, text.length]);
  } finally { await f.client.dispose(); await Promise.allSettled([reading]); }
}, 15_000);

test('the structured output byte budget does not cap accumulated ordinary turn results', async () => {
  let n = 0;
  const f = await fixture((_m, p, sink) => startWithReceipt(sink, {
    submissionId: asSubmitParams(p).submissionId, turnId: `turn-${++n}`,
  }), { limits: { maxResultBytes: 160 } });
  try {
    const first = await f.session.submit({ input: 'first' });
    const second = await f.session.submit({ input: 'second' });
    const firstText = 'a'.repeat(50);
    const secondText = 'b'.repeat(50);
    await f.sink.emit({ type: 'item/completed', payload: { item: { id: 'answer', type: 'agentMessage', phase: 'final', text: firstText } } }, { turnId: first.id });
    await f.sink.emit({ type: 'item/completed', payload: { item: { id: 'answer', type: 'agentMessage', phase: 'final', text: secondText } } }, { turnId: second.id });
    await f.sink.emit({ type: 'turn/completed', payload: { turnId: first.id, status: 'completed' } });
    await f.sink.emit({ type: 'turn/completed', payload: { turnId: second.id, status: 'completed' } });
    expect(await first.result()).toMatchObject({ text: firstText });
    expect(await second.result()).toMatchObject({ text: secondText });
    expect(f.session.snapshot.status).toBe('ready');
  } finally { await f.client.dispose(); }
});

test('the completed result budget evicts older results while preserving handles and late lifecycle events', async () => {
  const text = 'content'.repeat(40);
  const f = await fixture(async (_method, params, sink) => {
    const { submissionId, input } = asSubmitParams(params);
    const name = (input[0] as { text: string }).text;
    const turnId = name.replace('observe ', '');
    if (name === turnId) await started(sink, turnId);
    return { submissionId, accepted: true, disposition: 'started', turnId };
  }, { limits: { maxRetainedResultBytes: 1800 } });
  try {
    const first = await f.session.submit({ input: 'first' });
    const pendingItem = { id: 'member', type: 'subagent', subagentId: 'child', state: 'running' } as const;
    await f.sink.emit({ type: 'item/started', payload: { item: pendingItem } }, { turnId: first.id });
    await completed(f.sink, first.id, text);
    const second = await f.session.submit({ input: 'second' });
    await completed(f.sink, second.id, text);

    await expect(f.session.submit({ input: 'observe first' })).rejects.toMatchObject({ code: 'TURN_RESULT_EXPIRED' });
    expect(await (await f.session.submit({ input: 'observe second' })).result()).toMatchObject({ text });
    await f.sink.emit({ type: 'item/completed', payload: { item: { ...pendingItem, state: 'completed' } } }, { turnId: first.id });
    expect(await first.result()).toMatchObject({ text, items: [pendingItem, expect.objectContaining({ text })] });
    expect(f.session.snapshot.status).toBe('ready');
  } finally { await f.client.dispose(); }
});

test('the completed result budget keeps an oversized result until its earlier submission binds', async () => {
  const text = 'output bigger than the cache';
  const f = await fixture(async (_method, params, sink) => {
    const { submissionId } = asSubmitParams(params);
    await started(sink, 'late');
    await completed(sink, 'late', text);
    return { submissionId, accepted: true, disposition: 'started', turnId: 'late' };
  }, { limits: { maxRetainedResultBytes: 32 } });
  try {
    const turn = await f.session.submit({ input: 'work' });
    expect(await turn.result()).toMatchObject({ text, status: 'completed' });
    expect(f.session.snapshot.status).toBe('ready');
  } finally { await f.client.dispose(); }
});

/** Leave an older submission unbound after native completion, then exceed execution capacity. Observation must fail instead of losing its possible late result; finally dispose the client. */
test('older unbound input pins its possible late result instead of silently evicting it', async () => {
  let n = 0;
  const f = await fixture(async (_m, p, sink) => {
    if (++n === 1) { await started(sink, 'first'); await completed(sink, 'first'); }
    else await started(sink, 'second');
    return { submissionId: asSubmitParams(p).submissionId, disposition: 'dispatched' };
  }, { limits: { maxExecutions: 1 } });
  try {
    await expect(f.session.submit({ input: 'first' }, { timeoutMs: 5 })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    await expect(f.session.submit({ input: 'second' })).rejects.toMatchObject({ code: 'BACKPRESSURE_EXCEEDED' });
    expect(f.session.snapshot.status).toBe('closed');
  } finally { await f.client.dispose(); }
});

/** Reject a second submission definitively while the first execution remains active. Only the rejected input wait must fail, and the retained Turn must still complete; finally dispose the client. */
test('definite input rejection leaves another execution usable', async () => {
  let n = 0;
  const f = await fixture(async (_m, p, sink) => {
    if (++n === 2) throw new HarnessSdkError('NATIVE_BUSY');
    return startWithReceipt(sink, { submissionId: asSubmitParams(p).submissionId, turnId: 'kept' });
  });
  try {
    const a = await f.session.submit({ input: 'a' }); await expect(f.session.submit({ input: 'b' })).rejects.toMatchObject({ code: 'NATIVE_BUSY' });
    await completed(f.sink, a.id); expect((await a.result()).status).toBe('completed');
  } finally { await f.client.dispose(); }
});

/** Complete two active executions in reverse order with the same native item ID. Public activity and retained text must remain execution-local; finally dispose the fixture. */
test('interleaved executions and reused item IDs remain isolated', async () => {
  let n = 0;
  const f = await fixture((_m, p, sink) =>
    startWithReceipt(sink, { submissionId: asSubmitParams(p).submissionId, turnId: `actual-${++n}` }),
  );
  try {
    const a = await f.session.submit({ input: 'a' }), b = await f.session.submit({ input: 'b' });
    expect(f.session.snapshot.activeTurnIds).toEqual([a.id,b.id]);
    await completed(f.sink,b.id,'b'); await completed(f.sink,a.id,'a');
    expect((await a.result()).text).toBe('a'); expect((await b.result()).text).toBe('b');
  } finally { await f.client.dispose(); }
});

/** Call the returned Turn control and inspect its native atomic target. A successful steer must retain the original execution and terminal result; finally dispose the client. */
test('exact steer uses the actual target and keeps one execution', async () => {
  const f = await fixture(async (m,p,sink) => {
    if (m === 'turn/steer') { const v = p as AhpRequestMap['turn/steer']; return { accepted: true, submissionId: v.submissionId, turnId: v.expectedTurnId }; }
    return startWithReceipt(sink, { submissionId: asSubmitParams(p).submissionId, turnId: 'actual' });
  });
  try {
    const turn = await f.session.submit({ input: 'a' }); await turn.steer({ input: 'change scope' });
    expect(f.calls[1]!.params).toMatchObject({ expectedTurnId: turn.id }); expect(f.session.snapshot.activeTurnIds).toEqual([turn.id]);
    await completed(f.sink,turn.id); expect((await turn.result()).status).toBe('completed');
  } finally { await f.client.dispose(); }
});

/** Return a shape-valid steer receipt naming a different execution. The public control must reject PROTOCOL_ERROR, preserving identity validation before successful receipt handling; finally release the client. */
test('mismatched native steer identity fails closed rather than reporting success', async () => {
  const f = await fixture(async (m,p,sink) => {
    if (m === 'turn/steer') { const v = p as AhpRequestMap['turn/steer']; return { accepted: true, submissionId: v.submissionId, turnId: 'wrong' }; }
    return startWithReceipt(sink, { submissionId: asSubmitParams(p).submissionId, turnId: 'actual' });
  });
  try { const turn=await f.session.submit({input:'a'}); await expect(turn.steer({input:'b'})).rejects.toMatchObject({code:'PROTOCOL_ERROR'}); }
  finally {await f.client.dispose();}
});

/** Apply native metadata omission/null patches and a request-owned revert reference. Public snapshots and resume references must preserve those distinct updates; finally dispose the fixture. */
test('metadata patches and revert refs update snapshots and resume references', async () => {
  const f=await fixture(async (_m,p)=>({appliedScope:'conversation',boundary:(p as AhpRequestMap['session/revert']).boundary,nativeRef:{provider:'fixture',value:'new'}}));
  try {
    await f.sink.emit({type:'session/metadata',payload:{title:'new title'}});
    await f.sink.emit({type:'session/metadata',payload:{}});expect(f.session.snapshot.metadata?.title).toBe('new title');
    await f.session.request('session/revert',{sessionId:f.session.id,requestId:'revert',scope:'conversation',boundary:{turnId:'boundary',relation:'before'}});
    expect(f.session.reference.binding.nativeRef?.value).toBe('new');
    await f.sink.emit({type:'session/metadata',payload:{title:null}});expect(f.session.snapshot.metadata?.title).toBeNull();
  }finally{await f.client.dispose();}
});

/** Gate shared native close while testing business rejection and explicit Turn control admission. After receipt, require one release, preserved completed results and unknown unfinished observation; finally release the gate and client. */
test('active close is shared, preserves retained terminals and leaves unfinished results unknown', async () => {
  const closeRelease = deferred<void>();
  let n = 0;
  const f = await fixture(async (m, p, sink) => {
    if (m === 'session/close') {
      await closeRelease.promise;
      return closeResult;
    }
    if (m === 'turn/interrupt') return { accepted: true, turnId: (p as AhpRequestMap['turn/interrupt']).turnId };
    return startWithReceipt(sink, { submissionId: asSubmitParams(p).submissionId, turnId: `turn-${++n}` });
  });
  try {
    const finished = await f.session.submit({ input: 'first' });
    await completed(f.sink, finished.id);
    const active = await f.session.submit({ input: 'second' });

    const firstClose = f.session.close();
    const secondClose = f.session.close();
    await expect(f.session.submit({ input: 'late' })).rejects.toMatchObject({ code: 'SESSION_CLOSING' });
    await active.interrupt();
    closeRelease.resolve();
    expect(await firstClose).toEqual(closeResult);
    await secondClose;

    await expect(active.result()).rejects.toMatchObject({ code: 'OBSERVATION_CLOSED', outcomeUnknown: true, details: { source: 'sdk' } });
    expect((await finished.result()).status).toBe('completed');
    expect(f.calls.filter(c => c.method === 'session/close')).toHaveLength(1);
    expect(f.disposals).toBe(1);
  } finally {
    closeRelease.resolve();
    await f.client.dispose();
  }
});

/** Reject native close definitively and then complete the active execution. The failed close must restore running status without losing the Turn; finally dispose the client. */
test('definite close rejection restores an active session',async()=>{
  const f = await fixture(async (method, params, sink) => {
    if (method === 'session/close') throw new HarnessSdkError('CLOSE_DENIED');
    return startWithReceipt(sink, { submissionId: asSubmitParams(params).submissionId, turnId: 'active' });
  });
  try{const turn=await f.session.submit({input:'x'});await expect(f.session.close()).rejects.toMatchObject({code:'CLOSE_DENIED'});expect(f.session.snapshot.status).toBe('running');await completed(f.sink,turn.id);expect((await turn.result()).status).toBe('completed');}
  finally{await f.client.dispose();}
});

/** Hold native close beyond the runtime default. A longer or unlimited caller wait receives the late receipt and cleanup. */
test.each([1000, null])('close honors caller timeout %p over the runtime default', async (timeoutMs) => {
  const release = deferred<void>();
  const f = await fixture(async () => { await release.promise; return closeResult; }, { runtime: { requestTimeoutMs: 5 } });
  try {
    let settled = false;
    const closing = f.session.close({ timeoutMs });
    void closing.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release.resolve();
    expect(await closing).toEqual(closeResult);
    expect(f.session.snapshot.status).toBe('closed');
    expect(f.disposals).toBe(1);
  } finally { release.resolve(); await f.client.dispose(); }
});

/** Abort and time out separate observers of one gated native close. A remaining observer must still receive one receipt after resource release; finally release the gate and dispose the client. */
test('timing out or aborting a close observer preserves the shared close and its late cleanup', async () => {
  const release = deferred<void>();
  const f = await fixture(async () => { await release.promise; return closeResult; });
  try {
    const controller = new AbortController();
    const aborted = f.session.close({ signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    await expect(f.session.close({ timeoutMs: 5 })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    expect(f.session.snapshot.status).toBe('closing');
    const closing = f.session.close();
    release.resolve();
    expect(await closing).toEqual(closeResult);
    expect(f.session.snapshot.status).toBe('closed');
    expect(f.calls.filter(call => call.method === 'session/close')).toHaveLength(1);
    expect(f.disposals).toBe(1);
  } finally { release.resolve(); await f.client.dispose(); }
});

/** Reject oversized inputs before native dispatch at a one-submission limit. A later valid input must still complete with exactly one native attempt; finally dispose the client. */
test('inputs rejected before native dispatch do not exhaust submission capacity', async () => {
  const f = await fixture(async (_method, params, sink) => {
    const { submissionId } = asSubmitParams(params);
    await startAndBind(sink, { submissionId, turnId: 'valid' });
    await completed(sink, 'valid');
    return { submissionId, disposition: 'dispatched' };
  }, { limits: { maxSubmissions: 1 }, runtime: { queue: { maxFrameBytes: 2048 } } });
  try {
    for (let i = 0; i < 3; i++) await expect(f.session.submit({ input: 'x'.repeat(3000) })).rejects.toMatchObject({ code: 'FRAME_TOO_LARGE' });
    expect((await (await f.session.submit({ input: 'valid' })).result()).status).toBe('completed');
    expect(f.calls).toHaveLength(1);
  } finally { await f.client.dispose(); }
});

/** Fill the request cache with gated maintenance, reject inputs, then release maintenance. New input must regain submission capacity without hidden dispatches; finally release the gate and client. */
test('request-cache backpressure before dispatch also releases submission capacity', async () => {
  const release = deferred<void>();
  const f = await fixture(async (method, params, sink) => {
    if (method === 'compact/start') { await release.promise; return { maintenanceId: 'compact', status: 'completed' }; }
    const { submissionId } = asSubmitParams(params);
    await startAndBind(sink, { submissionId, turnId: 'valid' });
    await completed(sink, 'valid');
    return { submissionId, disposition: 'dispatched' };
  }, { limits: { maxSubmissions: 1 }, runtime: { requestCacheSize: 1 } });
  try {
    const compact = f.session.request('compact/start', { sessionId: f.session.id, requestId: 'compact' });
    for (let i = 0; i < 3; i++) await expect(f.session.submit({ input: 'blocked' })).rejects.toMatchObject({ code: 'BACKPRESSURE_EXCEEDED' });
    release.resolve(); await compact;
    expect((await (await f.session.submit({ input: 'valid' })).result()).status).toBe('completed');
    expect(f.calls.map(call => call.method)).toEqual(['compact/start', 'input/submit']);
  } finally { release.resolve(); await f.client.dispose(); }
});

/** Supply malformed waits and foreign session identity through public methods. Typed admission errors must precede every native attempt; finally dispose the client. */
test('invalid timeout parameters and mismatched session bindings never dispatch requests',async()=>{
  const f=await fixture(async()=>closeResult);
  try{
    await expect(f.session.submit({input:'x'},{timeoutMs:0})).rejects.toMatchObject({code:'INVALID_PARAMS'});
    await expect(f.session.close({timeoutMs:Infinity})).rejects.toMatchObject({code:'INVALID_PARAMS'});
    await expect(f.session.request('compact/start',{sessionId:'wrong',requestId:'x'})).rejects.toMatchObject({code:'SESSION_BINDING_MISMATCH'});
    expect(f.calls).toHaveLength(0);
  }finally{await f.client.dispose();}
});

test('an invalid default request timeout prevents submit and close dispatch unless overridden', async () => {
  const f = await fixture(async (method, params, sink) => method === 'input/submit'
    ? startWithReceipt(sink, { submissionId: asSubmitParams(params).submissionId, turnId: 'actual' })
    : closeResult, { runtime: { requestTimeoutMs: 0 } }, { timeoutMs: 1000 });
  try {
    await expect(f.session.submit({ input: 'x' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(f.session.close()).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(f.calls).toHaveLength(0);
    expect((await f.session.submit({ input: 'x' }, { timeoutMs: 1000 })).id).toBe('actual');
    expect(await f.session.close({ timeoutMs: 1000 })).toEqual(closeResult);
    expect(f.calls.map(call => call.method)).toEqual(['input/submit', 'session/close']);
  } finally { await f.client.dispose(); }
});

/** Replay the same raw request concurrently, then vary payload and submission reservation independently. Require one native attempt plus distinct request/submission conflict errors; finally dispose the fixture. */
test('raw requests dedupe and reject conflicting submission identity',async()=>{
  const f = await fixture((_m, p, sink) =>
    startWithReceipt(sink, { submissionId: asSubmitParams(p).submissionId, turnId: 'actual' }),
  );
  try{
    const p:AhpRequestMap['input/submit']={sessionId:f.session.id,requestId:'request',submissionId:'input',delivery:'native',input:[{type:'text',text:'a'}]};
    const [a,b]=await Promise.all([f.session.request('input/submit',p),f.session.request('input/submit',p)]);expect(a).toEqual(b);expect(f.calls).toHaveLength(1);
    await expect(f.session.request('input/submit',{...p,input:[{type:'text',text:'b'}]})).rejects.toMatchObject({code:'REQUEST_ID_CONFLICT'});
    await expect(f.session.request('input/submit',{...p,requestId:'other'})).rejects.toMatchObject({code:'SUBMISSION_ID_CONFLICT'});
  }finally{await f.client.dispose();}
});

test('evicting a dispatch receipt does not allow a still-unbound submission to replay natively', async () => {
  const f = await fixture(async (method, params) => method === 'input/submit'
    ? { submissionId: asSubmitParams(params).submissionId, disposition: 'dispatched' }
    : { maintenanceId: 'compact', status: 'completed' }, { runtime: { requestCacheSize: 1 } });
  try {
    const params: AhpRequestMap['input/submit'] = {
      sessionId: f.session.id, requestId: 'request', submissionId: 'input', delivery: 'native', input: [{ type: 'text', text: 'a' }],
    };
    await expect(f.session.request('input/submit', params)).resolves.toMatchObject({ disposition: 'dispatched' });
    await f.session.request('compact/start', { sessionId: f.session.id, requestId: 'other' });
    await expect(f.session.request('input/submit', params)).rejects.toMatchObject({ code: 'SUBMISSION_ID_CONFLICT' });
    expect(f.calls.map(call => call.method)).toEqual(['input/submit', 'compact/start']);
  } finally { await f.client.dispose(); }
});

test('a replay preserves the retained dispatch error after the session requires recovery', async () => {
  const failure = new HarnessSdkError('RESULT_UNKNOWN', 'Review outcome is unknown', false, true);
  const f = await fixture(async () => { throw failure; });
  try {
    const params = { sessionId: f.session.id, requestId: 'review', submissionId: 'submission', target: {} };
    await expect(f.session.request('review/start', params)).rejects.toBe(failure);
    expect(f.session.snapshot.status).toBe('recoveryRequired');
    await expect(f.session.request('review/start', params)).rejects.toBe(failure);
    await expect(f.session.request('review/start', { ...params, requestId: 'other' })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
    expect(f.calls).toHaveLength(1);
  } finally { await f.client.dispose(); }
});

/** Abandon one wait while its native request fills the cache; identical replay must survive pressure, and only a settled outcome may make room for new work. */
test('a full request cache replays abandoned work without evicting its unsettled outcome', async () => {
  const entered = deferred<void>(), release = deferred<void>();
  const result = { maintenanceId: 'compact', status: 'completed' } as const;
  const f = await fixture(async () => { entered.resolve(); await release.promise; return result; }, {
    runtime: { requestCacheSize: 1 },
  });
  try {
    const params: AhpRequestMap['compact/start'] = { sessionId: f.session.id, requestId: 'original' };
    const controller = new AbortController();
    const abandoned = f.session.request('compact/start', params, { signal: controller.signal });
    await entered.promise;
    controller.abort();
    await expect(abandoned).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });

    const replay = f.session.request('compact/start', params);
    await expect(f.session.request('compact/start', { ...params, requestId: 'new' })).rejects.toMatchObject({ code: 'BACKPRESSURE_EXCEEDED' });
    expect(f.calls).toHaveLength(1);
    release.resolve();
    expect(await replay).toEqual(result);

    expect(await f.session.request('compact/start', { ...params, requestId: 'new' })).toEqual(result);
    expect(f.calls.map(call => call.params.requestId)).toEqual(['original', 'new']);
  } finally { release.resolve(); await f.client.dispose(); }
});

/** Abandon a history wait while its host projection is gated. Replay must await one projected, revalidated outcome, preserving privacy and frozen results; finally release the gate and client. */
for (const validProjection of [true, false]) test(`history projection survives caller cancellation and revalidates hook output (valid=${validProjection})`, async () => {
  const entered = deferred<void>(), release = deferred<void>();
  const secret = 'PRIVATE_HISTORY_VALUE';
  const nativePage: AhpResultMap['history/read'] = { items: [{ turnId: 'old', item: { id: 'message', type: 'agentMessage', text: secret } }] };
  let projections = 0;
  const f = await fixture(async () => nativePage, {
    interactions: { userInput: undefined },
    runtime: {
      /** Session.executeRequest calls this after marked-secret projection; gate its result beyond caller abort and optionally return malformed JavaScript data. */
      async redactHistory(binding, page) {
        projections++;
        expect(binding.adapterId).toBe('fixture');
        expect(page.items[0]?.item).toMatchObject({ text: '[redacted]' });
        entered.resolve();
        await release.promise;
        return validProjection ? { ...page, snapshotToken: 'projected' } : { items: null } as unknown as AhpResultMap['history/read'];
      },
    },
  });
  try {
    const interaction = f.sink.requestInteraction({ kind: 'userInput', interactionId: 'secret', questions: [{ id: 'q', prompt: 'Secret', secret: true }] }, async () => {});
    await f.session.request('interaction/respond', { sessionId: f.session.id, requestId: 'answer', interactionId: 'secret', response: { kind: 'userInput', answers: { q: secret } } });
    await interaction;
    const params: AhpRequestMap['history/read'] = { sessionId: f.session.id, requestId: 'history' };
    const controller = new AbortController();
    const abandoned = f.session.request('history/read', params, { signal: controller.signal });
    await entered.promise;
    controller.abort();
    await expect(abandoned).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    const replay = f.session.request('history/read', params);
    release.resolve();
    if (validProjection) {
      const result = await replay;
      expect(result.snapshotToken).toBe('projected');
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.items[0]?.item)).toBe(true);
    } else {
      await expect(replay).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    expect(projections).toBe(1);
    expect(f.calls.map(call => call.method)).toEqual(['history/read']);
    expect(nativePage.items[0]?.item).toMatchObject({ text: secret });
    expect(f.session.snapshot.status).toBe('ready');
  } finally { release.resolve(); await f.client.dispose(); }
});

/** Confirm native stop without a terminal event. Close must release the backend while the unfinished Turn still rejects with unknown result diagnostics; finally dispose the client. */
test('confirmed native close reports stop confirmation without inventing an unfinished Turn result', async () => {
  const receipt = { ...closeResult, executionStopped: 'confirmed' } as const;
  const f = await fixture(async (method, params, sink) => {
    if (method === 'session/close') return receipt;
    return startWithReceipt(sink, { submissionId: asSubmitParams(params).submissionId, turnId: 'active' });
  });
  try {
    const turn = await f.session.submit({ input: 'work' });
    expect(await f.session.close()).toEqual(receipt);
    await expect(turn.result()).rejects.toMatchObject({
      code: 'OBSERVATION_CLOSED', outcomeUnknown: true,
      details: { source: 'sdk', executionStopped: 'confirmed' },
    });
    expect(f.disposals).toBe(1);
  } finally { await f.client.dispose(); }
});

/** Patch a retained tool snapshot before interrupted completion. Turn.result must expose the replacement content under the original item identity; finally dispose the client. */
test('item-shaped patch snapshots update retained results without changing item identity', async () => {
  const f = await fixture(async (_method, params, sink) => {
    const { submissionId } = asSubmitParams(params);
    await startAndBind(sink, { submissionId, turnId: 'actual' });
    return { submissionId, disposition: 'dispatched' };
  });
  try {
    const turn = await f.session.submit({ input: 'work' });
    await f.sink.emit({ type: 'item/started', payload: { item: { id: 'tool', type: 'toolCall', kind: 'command', title: 'Work', input: { command: 'old' } } } }, { turnId: turn.id });
    await f.sink.emit({ type: 'item/delta', payload: { itemId: 'tool', kind: 'patch', value: { id: 'tool', type: 'toolCall', kind: 'command', title: 'Work', input: { command: 'new' } } } }, { turnId: turn.id });
    await f.sink.emit({ type: 'turn/completed', payload: { turnId: turn.id, status: 'interrupted' } });
    expect((await turn.result()).items).toMatchObject([{ id: 'tool', input: { command: 'new' } }]);
  } finally { await f.client.dispose(); }
});

/** Patch an item into a different identity or family in separate fixtures. Both sink publication and public observation must reject typed protocol errors; finally release each client. */
test('a patch cannot move an item into another identity or content family', async () => {
  const patches: import('@anureo/protocol').JsonObject[] = [ { id: 'other', type: 'agentMessage', text: 'bad' }, { id: 'item', type: 'notice', severity: 'info', text: 'bad' } ];
  for (const value of patches) {
    const f = await fixture((_method, params, sink) =>
      startWithReceipt(sink, { submissionId: asSubmitParams(params).submissionId, turnId: 'actual' }),
    );
    try {
      const turn = await f.session.submit({ input: 'work' });
      await f.sink.emit({ type: 'item/started', payload: { item: { id: 'item', type: 'agentMessage', text: '' } } }, { turnId: turn.id });
      await expect(f.sink.emit({ type: 'item/delta', payload: { itemId: 'item', kind: 'patch', value } }, { turnId: turn.id })).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' });
      await expect(turn.result()).rejects.toMatchObject({ code: 'PROTOCOL_ERROR', details: { source: 'sdk' } });
    } finally { await f.client.dispose(); }
  }
});

/** Overflow one Turn reader while draining a sibling. The sibling and retained result must complete without native interruption; return the slow reader and finally dispose the fixture. */
test('one overflowing observer does not interrupt a sibling or discard the retained native result', async () => {
  const f = await fixture((_method, params, sink) =>
    startWithReceipt(sink, { submissionId: asSubmitParams(params).submissionId, turnId: 'actual' }),
  );
  try {
    const turn = await f.session.submit({ input: 'work' });
    const slow = turn.events({ queue: { maxEvents: 1 } })[Symbol.asyncIterator]();
    const sibling = turn.observe();
    const fast = (async () => {
      const events: AhpEvent[] = [];
      for await (const event of sibling.events()) events.push(event);
      return events;
    })();
    await f.sink.emit({ type: 'item/started', payload: { item: { id: 'message', type: 'agentMessage', text: '' } } }, { turnId: turn.id });
    await completed(f.sink, turn.id);
    await slow.next(); await expect(slow.next()).rejects.toMatchObject({ code: 'BACKPRESSURE_EXCEEDED' });
    expect((await fast).at(-1)?.type).toBe('turn/completed');
    expect((await sibling.result()).status).toBe('completed');
    expect(f.calls.every(call => call.method === 'input/submit')).toBe(true);
    await slow.return?.();
  } finally { await f.client.dispose(); }
});

/** Register a marked answer through manual interaction, then reject native input with private diagnostics. Public status must redact content while the input wait retains its error code; release the reader and client. */
test('submission rejection diagnostics redact marked answers and authentication fields', async () => {
  const sent = deferred<void>(); let submissionId = '';
  const f = await fixture(async (_method, params) => {
    submissionId = asSubmitParams(params).submissionId; sent.resolve(); return { submissionId, disposition: 'dispatched' };
  }, { interactions: { userInput: undefined } });
  try {
    const secret = 'PRIVATE_SUBMISSION_VALUE';
    const interaction = f.sink.requestInteraction({ kind: 'userInput', interactionId: 'secret', questions: [{ id: 'q', prompt: 'Secret', secret: true }] }, async () => {});
    await f.session.request('interaction/respond', { sessionId: f.session.id, requestId: 'answer', interactionId: 'secret', response: { kind: 'userInput', answers: { q: secret } } }); await interaction;
    const reader = f.session.events()[Symbol.asyncIterator]();
    const waiting = f.session.submit({ input: 'rejected' }); void waiting.catch(() => {}); await sent.promise;
    await f.sink.emit({ type: 'submission/status', payload: { submissionId, status: 'rejected', error: { code: 'NATIVE_REJECTED', message: secret, retryable: false, outcomeUnknown: false, details: { echoed: secret, authorization: 'Bearer credential' } } } });
    let rejected: AhpEvent | undefined;
    while (!rejected) { const next = await reader.next(); if (next.done) throw new Error('Missing rejection'); if (next.value.type === 'submission/status' && next.value.payload.status === 'rejected') rejected = next.value; }
    expect(JSON.stringify(rejected)).not.toContain(secret); expect(JSON.stringify(rejected)).not.toContain('Bearer credential');
    await expect(waiting).rejects.toMatchObject({ code: 'NATIVE_REJECTED' }); await reader.return?.();
  } finally { await f.client.dispose(); }
});

for (const diagnostics of [false, true]) test(`unknown submission status permits late binding (diagnostics=${diagnostics})`, async () => {
  const sent = deferred<string>();
  const f = await fixture(async (_method, params) => {
    const { submissionId } = asSubmitParams(params);
    sent.resolve(submissionId);
    return { submissionId, disposition: 'dispatched' };
  });
  try {
    const waiting = f.session.submit({ input: 'work' });
    void waiting.catch(() => {});
    const submissionId = await sent.promise;
    const error = { code: 'NATIVE_UNKNOWN', message: 'Unknown outcome', retryable: false, outcomeUnknown: false };
    await f.sink.emit({ type: 'submission/status', payload: { submissionId, status: 'unknown', ...(diagnostics ? { error } : {}) } });
    await expect(waiting).rejects.toMatchObject({ code: diagnostics ? error.code : 'RESULT_UNKNOWN', outcomeUnknown: true });
    await startAndBind(f.sink, { submissionId, turnId: 'late' });
    await completed(f.sink, 'late');
    expect(f.session.snapshot.status).toBe('ready');
  } finally { await f.client.dispose(); }
});

test('a foreign config receipt cannot change the session binding', async () => {
  const f = await fixture(async () => ({
    ...f.session.snapshot, binding: { ...f.session.binding, sessionId: 'foreign' },
  }));
  try {
    const binding = f.session.binding;
    const params = { sessionId: binding.sessionId, requestId: 'config', patch: { model: 'model' } };
    await expect(f.session.request('session/config/set', params)).rejects.toMatchObject({ code: 'PROTOCOL_ERROR', outcomeUnknown: true });
    expect(f.session.binding).toEqual(binding);
  } finally { await f.client.dispose(); }
});

/** Pass malformed JavaScript values through a deliberate type assertion. submit must reject INVALID_PARAMS before the adapter is called; finally dispose the fixture. */
test('malformed JavaScript input fails with typed validation before native dispatch', async () => {
  const f = await fixture(async () => closeResult);
  try {
    for (const value of [undefined, null, 42, { text: 'missing discriminant' }, [() => 'uncloneable']]) {
      await expect(f.session.submit({ input: value as unknown as import('../index').Input })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    expect(f.calls).toHaveLength(0);
  } finally { await f.client.dispose(); }
});

/** Exercise setup failure with successful and failed cleanup. createClient must preserve original failure identity or ordered safe aggregation, releasing the failed adapter exactly once; finally dispose the independent fixture client. */
for (const cleanupFails of [false, true]) test(`failed client initialization preserves setup and cleanup failures (cleanupFails=${cleanupFails})`, async () => {
  const f = await fixture(async () => closeResult);
  const setupFailure = new HarnessSdkError('SETUP_FAILED');
  let releases = 0;
  const adapter: HarnessAdapter = {
    ...f.adapter,
    /** The output wrapper forwards initialization here; reject before opens so createClient must await adapter cleanup. */
    async initialize() { throw setupFailure; },
    /** withStructuredOutput invokes this during failed initialization cleanup; count release and optionally reject so createClient must aggregate both causes. */
    async dispose() { releases++; if (cleanupFails) throw new HarnessSdkError('CLEANUP_FAILED'); },
  };
  try {
    const opening = createClient({ adapter, identity: f.client.identity });
    if (cleanupFails) {
      await expect(opening).rejects.toMatchObject({
        code: 'RESOURCE_RELEASE_FAILED',
        details: { errors: [{ code: 'SETUP_FAILED' }, { code: 'CLEANUP_FAILED' }] },
      });
    } else await expect(opening).rejects.toBe(setupFailure);
    expect(releases).toBe(1);
  } finally { await f.client.dispose(); }
});

test('concurrent initialization shares negotiation across independent waits', async () => {
  const f = await fixture(async () => closeResult);
  const enter = deferred<void>(), release = deferred<void>();
  const initialize = f.adapter.initialize.bind(f.adapter);
  let negotiations = 0;
  const client = new Client({ identity: f.client.identity, adapter: {
    ...f.adapter,
    async initialize(params) {
      enter.resolve();
      expect(params.protocolVersions).toEqual([AHP_PROTOCOL_VERSION]);
      expect(params.clientInfo.version).toBe(sdkPackage.version);
      negotiations++;
      await release.promise;
      return initialize(params);
    },
  } });
  try {
    const controller = new AbortController();
    const abandoned = client.initialize({ signal: controller.signal });
    const remaining = client.initialize();
    await enter.promise;
    controller.abort();
    await expect(abandoned).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(negotiations).toBe(1);
    release.resolve();
    await remaining;
    await client.sessions.create({ cwd: process.cwd() });
  } finally { release.resolve(); await client.dispose(); await f.client.dispose(); }
});

/** Count opens while checking wait, shape, identity and capability precedence. Rejections must acquire no backend, and one valid fork must still open afterward; finally dispose the client. */
test('open admission rejects invalid bindings and fork modes before native dispatch', async () => {
  const f = await fixture(async () => closeResult);
  let opens = 0;
  const nativeOpen = f.adapter.openSession;
  /** OutputSession.open invokes this replacement port; count admission reaching native open and return the original fixture backend or failure. */
  f.adapter.openSession = async (params, sink) => { opens++; return nativeOpen(params, sink); };
  const reference = { ...f.session.reference, binding: { ...f.session.binding, nativeRef: { provider: 'fixture', value: 'native-session' } } };
  const foreign = { ...reference, binding: { ...reference.binding, runtimeConfigId: 'foreign' } };
  try {
    const abort = new AbortController(); abort.abort();
    const malformedForeignFork = { ...foreign, mode: 'fork' as const, requestId: 'malformed-foreign-fork' } as Parameters<typeof f.client.openSession>[0];
    // Each request violates several rules: caller-wait checks must win before shape/binding/capability admission.
    await expect(f.client.openSession(malformedForeignFork, { signal: abort.signal, timeoutMs: 0 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(f.client.openSession(malformedForeignFork, { signal: abort.signal })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    await expect(f.client.openSession(malformedForeignFork)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(f.client.openSession({
      ...foreign, mode: 'fork', requestId: 'foreign-unsupported-fork',
      fork: { sourceSessionId: reference.binding.sessionId, nativeRef: reference.binding.nativeRef, boundary: { turnId: 'turn', relation: 'through' } },
    })).rejects.toMatchObject({ code: 'SESSION_BINDING_MISMATCH' });
    await expect(f.client.sessions.resume(foreign)).rejects.toMatchObject({ code: 'SESSION_BINDING_MISMATCH' });
    await expect(f.client.sessions.fork(foreign, { boundary: { turnId: 'turn', relation: 'before' } })).rejects.toMatchObject({ code: 'SESSION_BINDING_MISMATCH' });
    await expect(f.client.openSession({ ...reference, mode: 'fork', requestId: 'missing-fork' } as Parameters<typeof f.client.openSession>[0])).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(f.client.sessions.fork(reference, { boundary: { turnId: 'turn', relation: 'through' } })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
    expect(opens).toBe(0);
    const fork = await f.client.sessions.fork(reference, { boundary: { turnId: 'turn', relation: 'before' } });
    expect(fork.id).not.toBe(f.session.id);
    expect(opens).toBe(1);
  } finally { await f.client.dispose(); }
});

/** Abort an open observer while native attachment is gated. Its late backend must be released exactly once without reopening observation; finally release the gate and dispose the client. */
test('aborting an open observer still releases a late native backend without reopening', async () => {
  const f = await fixture(async () => closeResult);
  const entered = deferred<void>(), release = deferred<void>(), disposed = deferred<void>();
  const nativeOpen = f.adapter.openSession;
  let opens = 0, releases = 0;
  /** OutputSession.open invokes this replacement port; gate native attachment beyond caller cancellation, then return a backend whose late release is observable. */
  f.adapter.openSession = async (params, sink) => {
    opens++; entered.resolve(); await release.promise;
    const backend = await nativeOpen(params, sink);
    return { ...backend,
      /** OutputSession.open releases this late backend after teardown; resolve disposed only after native cleanup so the test can await it independently of open rejection. */
      async dispose() { releases++; await backend.dispose(); disposed.resolve(); },
    };
  };
  const abort = new AbortController();
  try {
    const opening = f.client.sessions.create({ cwd: process.cwd() }, { signal: abort.signal });
    void opening.catch(() => {});
    await entered.promise; abort.abort();
    await expect(opening).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(releases).toBe(0);
    release.resolve(); await disposed.promise;
    await f.client.dispose();
    expect(opens).toBe(1); expect(releases).toBe(1);
  } finally { release.resolve(); await f.client.dispose(); }
});

test('an active snapshot over the execution limit releases the failed attachment before returning', async () => {
  const f = await fixture(async () => closeResult, { limits: { maxExecutions: 1 } });
  const nativeOpen = f.adapter.openSession;
  f.adapter.openSession = async (params, sink) => ({
    ...await nativeOpen(params, sink),
    state: { binding: params.binding, capabilities, capabilityRevision: 1, config: {}, status: 'running', activeTurnIds: ['one', 'two'] },
  });
  try {
    await expect(f.client.sessions.create({ cwd: process.cwd() })).rejects.toMatchObject({ code: 'BACKPRESSURE_EXCEEDED' });
    expect(f.disposals).toBe(1);
  } finally { await f.client.dispose(); }
  expect(f.disposals).toBe(2);
});

test('closing during local teardown awaits native interaction cancellation before releasing the backend', async () => {
  const f = await fixture(async () => closeResult, { interactions: { userInput: undefined } });
  const entered = deferred<void>(), release = deferred<void>();
  try {
    const interaction = f.sink.requestInteraction({ kind: 'userInput', interactionId: 'pending', questions: [{ id: 'q', prompt: 'Question' }] }, async response => {
      expect(response).toBeNull();
      entered.resolve();
      await release.promise;
    });
    void interaction.catch(() => {});
    const teardown = f.session.dispose();
    await entered.promise;
    await expect(f.session.close({ timeoutMs: 5 })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    expect(f.disposals).toBe(0);
    const closing = f.session.close();
    release.resolve();
    await expect(interaction).rejects.toMatchObject({ code: 'INTERACTION_CANCELLED' });
    await teardown;
    expect(await closing).toEqual(closeResult);
    expect(f.disposals).toBe(1);
  } finally { release.resolve(); await f.client.dispose(); }
});

test('client disposal skips sessions whose backend was already released', async () => {
  const f = await fixture(async () => closeResult);
  try {
    await f.session.close();
    const dispose = f.session.dispose.bind(f.session);
    let revisits = 0;
    f.session.dispose = () => { revisits++; return dispose(); };
    await f.client.dispose();
    expect(revisits).toBe(0);
    expect(f.disposals).toBe(1);
  } finally { await f.client.dispose(); }
});

/** Delay an owned session release and call client disposal twice. Admission must close immediately, both callers must share teardown, and adapter release must follow sessions; finally release the gate and client. */
test('client disposal closes admission and waits for sessions before releasing the adapter', async () => {
  const f = await fixture(async () => closeResult);
  const disposingSession = deferred<void>(), release = deferred<void>();
  const order: string[] = [];
  const nativeOpen = f.adapter.openSession;
  /** OutputSession.open invokes this replacement port for the extra session; return a delayed-release backend so client disposal ordering can be observed. */
  f.adapter.openSession = async (params, sink) => {
    const backend = await nativeOpen(params, sink);
    return { ...backend,
      /** OutputSession.dispose invokes this backend release; publish entry, await the test's gate, then record successful native cleanup before adapter release. */
      async dispose() {
        disposingSession.resolve(); await release.promise; await backend.dispose(); order.push('session');
      },
    };
  };
  /** withStructuredOutput invokes this adapter release after its sessions; record the order Client.dispose must expose after awaiting owned session cleanup. */
  f.adapter.dispose = async () => { order.push('adapter'); };
  try {
    await f.client.sessions.create({ cwd: process.cwd() });
    const disposal = f.client.dispose();
    expect(f.client.dispose()).toBe(disposal);
    await disposingSession.promise;
    await expect(f.client.sessions.create({ cwd: process.cwd() })).rejects.toMatchObject({ code: 'CLIENT_DISPOSED' });
    expect(order).toEqual([]);
    release.resolve(); await disposal;
    expect(order).toEqual(['session', 'adapter']);
    expect(f.disposals).toBe(2);
  } finally { release.resolve(); await f.client.dispose(); }
});

/** Settle a native interaction manually while its automatic host handler is gated. Aborted host work must retain capacity until it settles, suppress its late answer, then admit another handler; finally release the gate and client. */
test('aborted automatic handlers retain capacity until host work settles and suppress late answers', async () => {
  const entered = deferred<void>(), release = deferred<void>();
  let signal: AbortSignal | undefined;
  let handlers = 0;
  const response = { kind: 'userInput', answers: { q: 'answer' } } as const;
  const responses: Array<unknown> = [];
  const f = await fixture(async () => closeResult, {
    runtime: { maxPendingInteractions: 1 },
    interactions: {
      /** Session.startInteractionHandler invokes this host callback after publication; gate its first answer so settlement aborts its signal before the owned work finishes. */
      userInput: async (_request, context) => {
        if (++handlers === 1) {
          signal = context.signal;
          entered.resolve();
          await release.promise;
        }
        return response;
      },
    },
  });
  /** requestInteraction supplies this responder to the registry; record native answers/cancellations so an aborted handler cannot deliver a second reply. */
  const responder = async (value: unknown, reason?: string) => { responses.push({ value, reason }); };
  /** This test allocates distinct interaction identities for each capacity probe while retaining the same answer contract; no registration occurs here. */
  const request = (interactionId: string) => ({ kind: 'userInput' as const, interactionId, questions: [{ id: 'q', prompt: 'Question' }] });
  try {
    const pending = f.sink.requestInteraction(request('first'), responder);
    await entered.promise;
    await f.session.request('interaction/respond', { sessionId: f.session.id, requestId: 'manual', interactionId: 'first', response });
    expect(await pending).toEqual(response);
    expect(signal?.aborted).toBe(true);
    await expect(f.sink.requestInteraction(request('blocked'), responder)).rejects.toMatchObject({ code: 'BACKPRESSURE_EXCEEDED' });
    expect(handlers).toBe(1);

    release.resolve();
    // Let the released handler's response guard and finally run before probing capacity again.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await f.sink.requestInteraction(request('next'), responder)).toEqual(response);
    expect(handlers).toBe(2);
    expect(responses).toEqual([
      { value: response, reason: undefined },
      { value: null, reason: 'capacity' },
      { value: response, reason: undefined },
    ]);
  } finally { release.resolve(); await f.client.dispose(); }
});
