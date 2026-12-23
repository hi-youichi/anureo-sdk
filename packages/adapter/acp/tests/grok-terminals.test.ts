import { expect, test } from 'bun:test';
import { GrokTerminals } from '../src/grok-terminals';

function fixture() {
  const owner = { nativeId: 'native-owner', cwd: '/bound', acceptsPeerTraffic: true };
  const other = { nativeId: 'foreign-owner', cwd: '/other', acceptsPeerTraffic: true };
  const calls: Array<{ method: string; params: unknown }> = [];
  let exited = false;
  const registry = new GrokTerminals(async (method, params) => {
    calls.push({ method, params });
    switch (method) {
      case '_x.ai/terminal/list':
        return { result: { terminals: [{ terminalId: 'native-id', status: exited ? 'exited' : 'connected', exitCode: exited ? 7 : null, outputOffset: 10 }, { terminalId: 'other-id', cwd: '/private' }] } };
      case '_x.ai/terminal/output':
        return { result: { output: 'bounded output', truncated: true, ...(exited ? { exitStatus: { exitCode: 7 } } : {}) } };
      case '_x.ai/terminal/wait_for_exit':
        exited = true;
        return { result: { exitCode: 7 } };
      case '_x.ai/terminal/kill': return { result: { outcome: exited ? 'already_exited' : 'killed' } };
      default: return { result: {} };
    }
  }, async params => {
    calls.push({ method: '_x.ai/terminal/create', params });
    return { result: { terminalId: 'native-id' } };
  }, id => id === 'owner' ? owner : other, async () => {});
  return { registry, owner, calls, finish: () => { exited = true; } };
}

test('terminal handles use the session work directory and scope the native global list', async () => {
  const { registry, calls } = fixture();
  const terminal = await registry.start('owner', { command: '/bin/demo', args: ['arg'], outputByteLimit: 64 });
  expect(calls[0]?.params).toEqual({ sessionId: 'native-owner', cwd: '/bound', command: '/bin/demo', args: ['arg'], outputByteLimit: 64 });
  expect(terminal.label).toBe('demo');
  expect(terminal.id).not.toBe('native-id');
  expect(await registry.list('foreign')).toEqual([]);
  expect(await registry.list('owner')).toEqual([{ ...terminal, outputOffset: 10 }]);
  await expect(registry.output('foreign', terminal.id)).rejects.toMatchObject({ code: 'GROK_TERMINAL_NOT_FOUND' });
  expect((await registry.wait('owner', terminal.id)).exit).toEqual({ exitCode: 7 });
  expect(await registry.output('owner', terminal.id)).toMatchObject({ output: 'bounded output', truncated: true, terminal: { status: 'exited' } });
  expect(await registry.command('owner', terminal.id, 'release')).toEqual({ status: 'released' });
  expect(await registry.list('owner')).toEqual([]);
});

test('backgrounded terminals confirm the exit via output without using the detached foreground waiter', async () => {
  const { registry, calls, finish } = fixture();
  const terminal = await registry.start('owner', { command: 'demo' });
  expect(await registry.command('owner', terminal.id, 'background')).toEqual({ status: 'backgrounded' });
  finish();
  expect(await registry.wait('owner', terminal.id)).toMatchObject({ backgrounded: true, status: 'exited', exit: { exitCode: 7 } });
  expect(calls.some(call => call.method === '_x.ai/terminal/wait_for_exit')).toBe(false);
});

test('releasing an attached session stops its running terminals before dropping their handles', async () => {
  const { registry, calls, owner } = fixture();
  await registry.start('owner', { command: 'long-running' });
  await registry.close(owner);
  expect(calls.slice(-2)).toEqual([
    { method: '_x.ai/terminal/kill', params: { sessionId: 'native-owner', terminalId: 'native-id' } },
    { method: '_x.ai/terminal/release', params: { sessionId: 'native-owner', terminalId: 'native-id' } },
  ]);
  expect(await registry.list('owner')).toEqual([]);
});

test('foreground backgrounding matches a Shell call in the active turn and confirms the associated task', async () => {
  const owner = { nativeId: 'native', cwd: '/bound', acceptsPeerTraffic: true };
  const other = { nativeId: 'other', cwd: '/other', acceptsPeerTraffic: true };
  const registry = new GrokTerminals(async (method, params) => {
    expect(method).toBe('_x.ai/terminal/background');
    expect(params).toEqual({ sessionId: 'native', terminalId: 'shell-call' });
    registry.observeShell(owner, 'turn', { sessionUpdate: 'tool_call_update', toolCallId: 'shell-call', status: 'completed' });
    registry.observeBackgroundedShell(owner, { sessionUpdate: 'task_backgrounded', tool_call_id: 'shell-call', task_id: 'job' });
    return { result: {} };
  }, async () => undefined, id => id === 'owner' ? owner : other, async () => {});
  registry.observeShell(owner, 'turn', {
    sessionUpdate: 'tool_call_update', toolCallId: 'shell-call',
    _meta: { 'x.ai/tool': { namespace: 'grok_build', name: 'run_terminal_command', input: { description: 'Build project', command: 'private arguments' } } },
  });
  expect(registry.listForegroundShells('owner', 'turn')).toEqual([{ toolCallId: 'shell-call', label: 'Build project' }]);
  expect(registry.listForegroundShells('owner', 'other-turn')).toEqual([]);
  await expect(registry.backgroundForegroundShell('other', 'turn', 'shell-call')).rejects.toMatchObject({ code: 'GROK_TERMINAL_NOT_FOUND' });
  expect(await registry.backgroundForegroundShell('owner', 'turn', 'shell-call')).toEqual({ status: 'backgrounded', taskId: 'job' });
  expect(registry.listForegroundShells('owner', 'turn')).toEqual([]);
});
