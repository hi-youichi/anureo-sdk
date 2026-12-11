// Live checks against a real `grok` binary. Skipped unless ANUREO_GROK_LIVE=1; the turn test also needs credentials.
// ANUREO_GROK_BIN overrides the executable. Each test uses an empty GROK_HOME so no saved login or config leaks in.
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@anureo/sdk';
import { createGrokBuildAcpAdapter } from '../src/index';
import { rejectionOf } from './test-helpers';

const live = process.env.ANUREO_GROK_LIVE === '1';
const command = process.env.ANUREO_GROK_BIN ?? 'grok';
const hasKey = !!(process.env.XAI_API_KEY ?? process.env.CURSOR_API_KEY);

test.skipIf(!live)('a real grok with no credentials fails client initialization with AUTH_REQUIRED instead of hanging', async () => {
  const home = mkdtempSync(join(tmpdir(), 'grok-live-'));
  try {
    const adapter = createGrokBuildAcpAdapter({
      command, grokHome: home, cwd: home, requestTimeoutMs: 20_000,
      env: { XAI_API_KEY: undefined, CURSOR_API_KEY: undefined },
    });
    const error = await rejectionOf(createClient({ adapter, identity: { adapterId: 'grok-build', runtimeConfigId: 'live' } }, { timeoutMs: 60_000 }));
    expect((error as { code?: string }).code).toBe('AUTH_REQUIRED');
    expect((error as Error).message).toContain('advertised:');
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 90_000);

test.skipIf(!live || !hasKey)('a real grok completes one turn through the Grok preset', async () => {
  const home = mkdtempSync(join(tmpdir(), 'grok-live-'));
  const client = await createClient({
    adapter: createGrokBuildAcpAdapter({ command, cwd: home }),
    identity: { adapterId: 'grok-build', runtimeConfigId: 'live' },
  }, { timeoutMs: 60_000 });
  try {
    const session = await client.sessions.create({ cwd: home });
    const turn = await session.submit({ input: 'Reply with exactly: pong' });
    const result = await turn.result();
    expect(result.status).toBe('completed');
    expect(result.text.toLowerCase()).toContain('pong');
    await session.close();
  } finally {
    await client.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}, 180_000);
