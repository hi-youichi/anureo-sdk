import { expect, test } from 'bun:test';
import { createClient } from '@anureo/sdk';
import { createAntigravityAcpAdapter, type AcpChannel } from '../src';
import { configuration } from '../src/mapping';

test('Antigravity uses CLI credentials and preserves the chosen working directory and environment', () => {
  const { options } = createAntigravityAcpAdapter({ cwd: process.cwd(), env: { LANG: 'en' } });
  expect(options).toMatchObject({ command: 'agy', args: ['acp'], cwd: process.cwd(), env: { LANG: 'en' } });
  expect(options.authenticate).toBeUndefined();
  expect(options.autoRespondPermission).toBeUndefined();
  expect(createAntigravityAcpAdapter({ sandbox: true, processPerSession: true }).options.args)
    .toEqual(['acp', '--process-per-session', '--sandbox']);
});

test('mode is a single select even with a legacy mode descriptor', () => {
  const modes = { availableModes: [{ id: 'default' }], currentModeId: 'default' };
  const select = { id: 'mode', type: 'select', currentValue: 'plan', options: [{ value: 'plan' }] };
  const result = configuration({ modes, configOptions: [select] });
  expect(result.options.map(o => o.id)).toEqual(['mode']);
  expect(result.values.mode).toBe('plan');
  expect(result.keys.get('mode')?.type).toBe('select');
  expect(configuration({ modes }).keys.get('mode')?.type).toBe('mode');
});

test('Antigravity config uses one native write and follows current_mode_update', async () => {
  const writes: string[] = [];
  let input!: ReadableStreamDefaultController;
  let closed = false;
  const options = (currentValue: string) => [{ id: 'mode', name: 'Mode', type: 'select', currentValue,
    options: ['default', 'plan'].map(value => ({ name: value, value })) }];
  const channel: AcpChannel = {
    stream: {
      readable: new ReadableStream({ start(controller) { input = controller }, cancel() { closed = true } }),
      writable: new WritableStream({ write(frame) {
        const { method, id, params } = frame as { method: string; id: number; params: { value: string } };
        if (id == null) return;
        let result: object = {};
        if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } };
        if (method === 'session/new') result = { sessionId: 'agy', configOptions: options('default'),
          modes: { currentModeId: 'default', availableModes: ['default', 'plan'].map(id => ({ id, name: id })) } };
        if (method.startsWith('session/set_')) {
          writes.push(method);
          result = { configOptions: options(params.value) };
        }
        if (method === 'session/prompt') {
          input.enqueue({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy',
            update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } } });
          result = { stopReason: 'end_turn' };
        }
        input.enqueue({ jsonrpc: '2.0', id, result });
      } }),
    },
    async dispose() { if (!closed) { closed = true; input.close() } },
  };
  const client = await createClient({ adapter: createAntigravityAcpAdapter({ connect: async () => channel }),
    identity: { adapterId: 'acp', runtimeConfigId: 'antigravity' } });
  try {
    const session = await client.sessions.create({ cwd: process.cwd(), config: { mode: 'plan' } });
    expect(writes).toEqual(['session/set_config_option']);
    expect(session.snapshot.config?.mode).toBe('plan');
    const turn = await session.submit({ input: 'hello' });
    await turn.result();
    expect(session.snapshot.config?.mode).toBe('default');
    await session.close();
  } finally { await client.dispose() }
});
