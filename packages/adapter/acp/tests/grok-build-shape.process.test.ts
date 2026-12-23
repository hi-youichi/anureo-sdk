import { test, expect } from 'bun:test';
import { resolve } from 'node:path';
import { createClient } from '@anureo/sdk';
import type { AhpEvent } from '@anureo/protocol';
import { createAcpAdapter, createGrokBuildAcpAdapter, type AcpAdapterOptions } from '../src/index';
import { redactLine } from '../src/diagnostics';
import { rejectionOf } from './test-helpers';

const executable = resolve(import.meta.dirname, './fixtures/grok-acp.mjs');
const hint = 'Run `grok login` once, or set XAI_API_KEY (Cursor-based builds: CURSOR_API_KEY). Interactive sign-in methods such as grok.com are never used.';

/** Open a client against the scripted Grok double using the same authenticate policy as the preset. */
async function open(args: string[] = [], options: AcpAdapterOptions = {}) {
  const adapter = createAcpAdapter({
    command: process.execPath,
    args: [executable, ...args],
    authenticate: { methods: ['xai.api_key', 'cached_token'], meta: { headless: true }, hint },
    requestTimeoutMs: 1_500,
    ...options,
  });
  return createClient({ adapter, identity: { adapterId: 'grok-build', runtimeConfigId: 'fixture' } });
}

/** Submit one prompt and return the concatenated assistant text of that turn. */
async function ask(runtime: Awaited<ReturnType<typeof open>>): Promise<string> {
  const session = await runtime.sessions.create({ cwd: process.cwd() });
  const events: AhpEvent[] = [];
  const pump = (async () => { try { for await (const event of session.events()) events.push(event); } catch { /* disposal ends the stream */ } })();
  const turn = await session.submit({ input: 'hi' });
  await turn.result();
  await new Promise((done) => setTimeout(done, 60));
  const text = JSON.stringify(events.filter((event) => event.type.startsWith('item') || event.type.includes('message')));
  await runtime.dispose();
  await pump;
  return text;
}

test('authenticates once with the first allowed advertised method and sends _meta.headless', async () => {
  const text = await ask(await open());
  // browser_login is advertised first but is not on the non-interactive allowlist.
  expect(text).toContain('xai.api_key');
  expect(text).toContain('headless');
  expect(text).not.toContain('browser_login');
});

test('a pinned method id is used verbatim', async () => {
  const text = await ask(await open([], { authenticate: { methodId: 'cached_token', meta: { headless: true } } }));
  expect(text).toContain('cached_token');
});

test('a pinned method the agent does not advertise fails client initialization with AUTH_REQUIRED', async () => {
  const error = await rejectionOf(open([], { authenticate: { methodId: 'nope', hint } }));
  expect((error as { code?: string }).code).toBe('AUTH_REQUIRED');
  expect((error as Error).message).toContain(hint);
});

test('a rejected authenticate fails with AUTH_REQUIRED, tries no other method and leaks no native text', async () => {
  const error = await rejectionOf(open(['--reject-auth']));
  expect((error as { code?: string }).code).toBe('AUTH_REQUIRED');
  expect((error as Error).message).toContain('xai.api_key');
  expect((error as Error).message).not.toContain('xai-secretvalue');
});

test('without the authenticate option the adapter never authenticates, so a gated agent fails closed', async () => {
  const runtime = await createClient({
    adapter: createAcpAdapter({ command: process.execPath, args: [executable], requestTimeoutMs: 1_500 }),
    identity: { adapterId: 'grok-build', runtimeConfigId: 'no-auth' },
  });
  const error = await rejectionOf(runtime.sessions.create({ cwd: process.cwd() }));
  expect((error as { code?: string }).code).toBe('AUTH_REQUIRED');
  await runtime.dispose();
});

test('an agent that advertises no auth methods is never sent authenticate', async () => {
  const text = await ask(await open(['--no-auth-methods']));
  expect(text).toContain('auth:null');
});

test('sessionMeta reaches session/new and unknown x.ai notifications do not disturb the turn', async () => {
  const text = await ask(await open([], { sessionMeta: { rules: 'be brief', pluginDirs: ['/p'] } }));
  expect(text).toContain('be brief');
  expect(text).toContain('/p');
});

test('an unknown agent-to-client request is rejected so the agent cannot hang', async () => {
  const text = await ask(await open(['--vendor-request']));
  expect(text).toContain('ask:rejected:-32601');
});

test('changing models clears a configuration value the peer withdrew', async () => {
  const client = await open(['--model-config']);
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    expect(session.snapshot.config).toEqual({ model: 'adjustable', reasoning_effort: 'high' });
    const state = await session.request('session/config/set', {
      requestId: 'change-model', sessionId: session.id, patch: { model: 'fixed' },
    });
    expect(state.config).toEqual({ model: 'fixed' });
    expect(session.snapshot.config).toEqual({ model: 'fixed' });
  } finally { await client.dispose(); }
});

test('the real initialize payload maps to resume support and only interactive auth, which the preset refuses to use', async () => {
  // Without the authenticate option the handshake succeeds and capabilities come from the captured payload.
  const adapter = createAcpAdapter({ command: process.execPath, args: [executable, '--real-initialize'], requestTimeoutMs: 1_500 });
  const plain = await createClient({ adapter, identity: { adapterId: 'grok-build', runtimeConfigId: 'real-init' } });
  expect(adapter.capabilities.session?.resume).toBe(true);
  expect(adapter.capabilities.session?.fork).toEqual([]);
  expect(adapter.capabilities.mcp).toMatchObject({ stdio: true, http: true });
  expect(adapter.capabilities.turn?.inputModalities).toContain('image');
  await plain.dispose();
  // With the preset policy the only advertised method is the interactive grok.com one, so initialization fails fast.
  const error = await rejectionOf(open(['--real-initialize']));
  expect((error as { code?: string }).code).toBe('AUTH_REQUIRED');
  expect((error as Error).message).toContain('advertised: grok.com');
});

test('the Grok preset pins the command line, auth policy, metadata and unattended policy', () => {
  const adapter = createGrokBuildAcpAdapter({
    command: 'grok-next', grokHome: '/tmp/grok-home', autoApprove: true, rules: 'r', pluginDirs: ['/p'],
    agentProfile: 'review', agentArgs: ['--model', 'grok-4.6'], env: { EXTRA: '1' },
  });
  expect(adapter.options.command).toBe('grok-next');
  expect(adapter.options.args).toEqual(['--no-auto-update', 'agent', '--no-leader', '--model', 'grok-4.6', 'stdio']);
  expect(adapter.options.env?.GROK_HOME).toBe('/tmp/grok-home');
  expect(adapter.options.env?.EXTRA).toBe('1');
  expect(adapter.options.requestTimeoutMs).toBe(120_000);
  expect(adapter.options.stderrTailLines).toBe(200);
  expect(adapter.options.autoRespondPermission).toBe('allow-once');
  expect(adapter.options.authenticate).toEqual({ methods: ['xai.api_key', 'cached_token'], meta: { headless: true }, hint });
  expect(adapter.options.sessionMeta).toEqual({ clientUserMessageEcho: true, rules: 'r', agentProfile: 'review', pluginDirs: ['/p'] });
});

test('the Grok preset defaults are conservative', () => {
  const adapter = createGrokBuildAcpAdapter();
  expect(adapter.options.command).toBe('grok');
  expect(adapter.options.args).toEqual(['--no-auto-update', 'agent', '--no-leader', 'stdio']);
  expect(adapter.options.autoRespondPermission).toBeUndefined();
  expect(adapter.options.sessionMeta).toEqual({ clientUserMessageEcho: true });
  expect(adapter.options.env?.RUST_LOG).toBeDefined();
});

test('alwaysApprove is an explicit agent flag and a pinned auth method replaces the allowlist', () => {
  const adapter = createGrokBuildAcpAdapter({ alwaysApprove: true, authMethodId: 'xai.api_key' });
  expect(adapter.options.args).toEqual(['--no-auto-update', 'agent', '--always-approve', '--no-leader', 'stdio']);
  expect(adapter.options.autoRespondPermission).toBeUndefined();
  expect(adapter.options.authenticate?.methodId).toBe('xai.api_key');
  expect(adapter.options.authenticate?.methods).toBeUndefined();
});

test('xAI keys are redacted from diagnostics', () => {
  expect(redactLine('using key xai-abcdefghijklmnop1234')).toBe('using key xai-[redacted]');
});
