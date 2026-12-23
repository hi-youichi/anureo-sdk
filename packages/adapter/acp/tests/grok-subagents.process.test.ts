import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createClient } from '@anureo/sdk';
import { createGrokBuildAcpAdapter } from '../src/index';
import { rejectionOf } from './test-helpers';

for (const mode of ['live', 'unavailable'] as const) {
  test(`Grok subagent operations use only a child owned by the attached parent (${mode})`, async () => {
    const adapter = createGrokBuildAcpAdapter({ command: process.execPath, requestTimeoutMs: 5_000 });
    adapter.options.args = [resolve(import.meta.dirname, 'fixtures/grok-acp.mjs'), `--subagents=${mode}`];
    const client = await createClient({ adapter, identity: { adapterId: 'acp', runtimeConfigId: 'grok-subagents-fixture' } });
    try {
      const parent = await client.sessions.create({ cwd: process.cwd() });
      const other = await client.sessions.create({ cwd: process.cwd() });
      await (await parent.submit({ input: 'Start the fixture child' })).result();
      expect(await adapter.listSubagents(other.id)).toEqual([]);
      expect(await rejectionOf(adapter.cancelSubagent(other.id, 'child-session'))).toMatchObject({ code: 'SUBAGENT_UNAVAILABLE' });
      const [child] = await adapter.listSubagents(parent.id);
      expect(child).toMatchObject({ childSessionId: 'child-session', status: 'running', canMessage: true });
      expect(JSON.stringify(child)).not.toContain('live-address');
      if (mode === 'live') {
        expect(await adapter.messageSubagent(parent.id, 'child-session', 'first', true)).toEqual({ status: 'accepted', messageId: 'message-queued' });
        expect(await adapter.messageSubagent(parent.id, 'child-session', 'second', false)).toEqual({ status: 'accepted', messageId: 'message-steered' });
      } else {
        expect(await rejectionOf(adapter.messageSubagent(parent.id, 'child-session', 'first', true))).toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
        expect((await adapter.getSubagent(parent.id, 'child-session')).canMessage).toBe(false);
      }
      expect(await adapter.cancelSubagent(parent.id, 'child-session')).toEqual({ status: 'cancel-requested' });
      expect((await adapter.getSubagent(parent.id, 'child-session')).status).toBe('interrupted');
      expect(await adapter.cancelSubagent(parent.id, 'child-session')).toEqual({ status: 'already-finished' });
    } finally { await client.dispose(); }
  }, 15_000);
}
