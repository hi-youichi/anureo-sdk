import { expect, test } from 'bun:test';
import { GrokMcpRegistry, parseGrokMcpCatalog } from '../src/grok-mcp';
import { OUTPUT_SERVER_NAME } from '@anureo/sdk';

const rawCatalog = { sessionMcpResolved: true, servers: [{
  name: 'probe', source: 'local', type: 'stdio', command: 'private command', args: ['private argument'],
  env: [{ name: 'TOKEN', value: 'secret environment value' }], setupValues: { password: 'secret setup value' },
  setup: { fields: [{ id: 'password', label: 'Password', type: 'secret', required: true, default: 'secret default' }] },
  session: { enabled: true, status: 'ready', tools: [{ name: 'echo', enabled: true, _meta: { token: 'private tool metadata' } }] },
}, {
  name: OUTPUT_SERVER_NAME, type: 'http', url: 'private output bridge endpoint', session: { enabled: true, status: 'ready' },
}, {
  name: 'waiting', type: 'stdio', command: '', session: { enabled: false },
}] };

test('the MCP catalog retains display metadata and strips native connection and setup values', () => {
  expect(parseGrokMcpCatalog({ result: rawCatalog })).toEqual({ resolved: true, servers: [{
    name: 'probe', source: 'local', transport: 'stdio', enabled: true, status: 'ready',
    setup: [{ id: 'password', label: 'Password', type: 'secret', required: true }], tools: [{ name: 'echo', enabled: true }],
  }, { name: 'waiting', enabled: false, tools: [] }] });
});

test('MCP controls resolve their server in the attached session and do not echo setup secrets', async () => {
  const requests: { method: string; params: unknown }[] = [];
  const registry = new GrokMcpRegistry(async (method, params) => {
    requests.push({ method, params });
    if (method.endsWith('/list')) return { result: rawCatalog };
    if (method.endsWith('/auth_trigger')) return { result: { status: 'setup_required', setup: rawCatalog.servers[0]?.setup } };
    return { result: { ok: true, list: rawCatalog } };
  }, () => ({ nativeId: 'native', acceptsPeerTraffic: true, initialMcpServers: [] }), async () => {});
  await expect(registry.command('local', { action: 'toggle', server: 'unknown', enabled: false })).rejects.toMatchObject({ code: 'GROK_MCP_UNAVAILABLE' });
  const setup = await registry.command('local', { action: 'authorize', server: 'probe' });
  expect(setup).toEqual({ status: 'setup-required', setup: [{ id: 'password', label: 'Password', type: 'secret', required: true }] });
  const result = await registry.command('local', { action: 'setup', server: 'probe', values: { password: 'new private value', dropped: 'unknown key' } });
  expect(result.status).toBe('applied');
  expect(JSON.stringify(result)).not.toContain('secret setup value');
  expect(JSON.stringify(result)).not.toContain('new private value');
  expect(requests.at(-1)).toEqual({ method: '_x.ai/mcp/setup', params: {
    session_id: 'native', server_name: 'probe', sessionId: 'native', serverName: 'probe', values: { password: 'new private value' },
  } });
});

test('replacing session MCP servers preserves the private structured-output connection', async () => {
  const requests: unknown[] = [];
  const registry = new GrokMcpRegistry(async (_method, params) => {
    requests.push(params);
    return { result: { ok: true } };
  }, () => ({
    nativeId: 'native', acceptsPeerTraffic: true,
    initialMcpServers: [{ type: 'http', name: OUTPUT_SERVER_NAME, url: 'http://127.0.0.1/output', headers: { Authorization: 'private lease' } }],
  }), async () => {});
  expect(await registry.replaceSessionServers('local', [{ type: 'http', name: 'probe', url: 'https://example.test/mcp' }])).toEqual({ status: 'applied' });
  expect(requests).toEqual([{ sessionId: 'native', mcpServers: [
    { type: 'http', name: 'probe', url: 'https://example.test/mcp', headers: [] },
    { type: 'http', name: OUTPUT_SERVER_NAME, url: 'http://127.0.0.1/output', headers: [{ name: 'Authorization', value: 'private lease' }] },
  ] }]);
});

test('direct calls are forwarded to enabled catalog tools with the native session identity', async () => {
  const requests: { method: string; params: unknown }[] = [];
  const registry = new GrokMcpRegistry(async (method, params) => {
    requests.push({ method, params });
    return method.endsWith('/list') ? { result: rawCatalog }
      : { result: { content: [{ type: 'text', text: 'echo result' }], isError: false } };
  }, () => ({ nativeId: 'native', acceptsPeerTraffic: true, initialMcpServers: [] }), async () => {});
  await expect(registry.callTool('local', 'probe', 'unknown-tool', {})).rejects.toMatchObject({ code: 'GROK_MCP_UNAVAILABLE' });
  expect(requests.every(request => request.method !== '_x.ai/mcp/call')).toBe(true);
  expect(await registry.callTool('local', 'probe', 'echo', { value: 'test' })).toEqual({
    content: [{ type: 'text', text: 'echo result' }], isError: false,
  });
  expect(requests.at(-1)).toEqual({ method: '_x.ai/mcp/call', params: {
    sessionId: 'native', server: 'probe', tool: 'echo', arguments: { value: 'test' },
  } });
});
