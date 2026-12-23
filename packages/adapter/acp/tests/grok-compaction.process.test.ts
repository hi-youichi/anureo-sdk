import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createClient } from '@anureo/sdk';
import { createGrokBuildAcpAdapter } from '../src/index';
import { rejectionOf } from './test-helpers';

const fixture = resolve(import.meta.dirname, 'fixtures/grok-acp.mjs');

test.each([true, false])('Grok native compaction is reflected in session capabilities (%s)', async supported => {
  const adapter = createGrokBuildAcpAdapter({ command: process.execPath, requestTimeoutMs: 3_000 });
  adapter.options.args = [fixture, ...(supported ? ['--vendor-compaction'] : [])];
  const client = await createClient({ adapter, identity: { adapterId: 'grok-build', runtimeConfigId: 'compaction-fixture' } });
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    expect(session.capabilities.compact).toBe(true);
    const operation = session.request('compact/start', { sessionId: session.id, requestId: 'compact' });
    if (supported) {
      expect(await operation).toEqual({ status: 'completed', maintenanceId: 'compact' });
      expect(session.capabilities.compact).toBe(true);
    } else {
      expect(await rejectionOf(operation)).toMatchObject({ code: 'CAPABILITY_UNSUPPORTED', outcomeUnknown: false });
      expect(session.capabilities.compact).toBe(false);
    }
  } finally { await client.dispose(); }
});
