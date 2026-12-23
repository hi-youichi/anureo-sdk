import type { JsonObject, McpServer } from '@anureo/protocol';
import { HarnessSdkError, OUTPUT_SERVER_NAME } from '@anureo/sdk';
import { mcp, record } from './mapping';

export const GROK_MCP_EXTENSION = { name: 'x-anureo/grok-mcp', version: '1' } as const;

const notifications = new Set([
  '_x.ai/mcp/servers_updated', '_x.ai/mcp/server_status', '_x.ai/mcp/tools_changed', '_x.ai/mcp/init_progress',
]);
export function isGrokMcpNotification(method: string): boolean {
  return notifications.has(method.startsWith('x.ai/') ? `_${method}` : method);
}

export type GrokMcpSetupField = {
  id: string; label: string; type: 'text' | 'secret' | 'select'; required: boolean;
  options?: { label: string; value: string }[];
};
export type GrokMcpServer = {
  name: string;
  label?: string;
  source?: 'local' | 'managed';
  transport?: 'stdio' | 'http' | 'managedGateway';
  enabled?: boolean;
  status?: 'ready' | 'initializing' | 'setup-required' | 'unavailable' | 'blocked';
  authRequired?: boolean;
  tools: { name: string; label?: string; enabled: boolean }[];
  setup?: GrokMcpSetupField[];
};
export type GrokMcpCatalog = { servers: GrokMcpServer[]; resolved?: boolean };
export type GrokMcpAuthStatus = { servers: { name: string; status: string }[] };
export type GrokMcpResource = { contents: { uri: string; mimeType?: string; text?: string; blob?: string }[] };
export type GrokMcpToolResult = { content: { type: string; text: string }[]; isError?: boolean };
export type GrokMcpCommand =
  | { action: 'toggle'; server: string; enabled: boolean }
  | { action: 'toggle-tool'; server: string; tool: string; enabled: boolean }
  | { action: 'authorize'; server: string }
  | { action: 'setup'; server: string; values: Record<string, string> }
  | { action: 'upsert'; server: McpServer }
  | { action: 'delete'; server: string };
export type GrokMcpReceipt = {
  status: 'applied' | 'authenticated' | 'setup-required';
  catalog?: GrokMcpCatalog;
  setup?: GrokMcpSetupField[];
};

function nonempty(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length) return value;
}

function optionalString(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }

function nativeResult(response: unknown, write = false): Record<string, unknown> {
  const value = record(response);
  if (typeof value.error === 'string') throw new HarnessSdkError('GROK_MCP_REFUSED');
  const body = value.result ?? response;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidResponse(write);
  return record(body);
}

function invalidResponse(write = false): HarnessSdkError {
  return new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok MCP response', false, write);
}

function setupFields(value: unknown): GrokMcpSetupField[] | undefined {
  const { fields } = record(value);
  if (!Array.isArray(fields)) return;
  return fields.flatMap(value => {
    const data = record(value);
    const id = nonempty(data.id);
    if (!id) return [];
    const type = data.type === 'select' ? 'select' : data.type === 'text' ? 'text' : 'secret';
    const options = type === 'select' && Array.isArray(data.options) ? data.options.flatMap(value => {
      const choice = record(value);
      return typeof choice.value === 'string' && typeof choice.label === 'string' ? [{ value: choice.value, label: choice.label }] : [];
    }) : undefined;
    return [{ id, label: nonempty(data.label) ?? id, type, required: data.required === true, ...(options ? { options } : {}) }];
  });
}

export function parseGrokMcpCatalog(value: unknown): GrokMcpCatalog {
  const result = nativeResult(value);
  if (!Array.isArray(result.servers)) throw invalidResponse();
  const servers: GrokMcpServer[] = result.servers.flatMap(value => {
    const row = record(value);
    const name = nonempty(row.name);
    if (!name || name === OUTPUT_SERVER_NAME) return [];
    const session = record(row.session);
    const label = nonempty(row.displayName);
    const source = row.source === 'local' || row.source === 'managed' ? row.source : undefined;
    // Grok uses a transport-less stdio placeholder for disabled and session-supplied servers.
    const transport = row.type === 'http' || row.type === 'managedGateway' || (row.type === 'stdio' && nonempty(row.command)) ? row.type : undefined;
    const rawStatus = typeof session.status === 'string' ? session.status.replace(/[-_]/g, '').toLowerCase() : '';
    const status = session.blockedReason ? 'blocked' : session.setupRequired || rawStatus === 'setuprequired' ? 'setup-required'
      : rawStatus === 'ready' || rawStatus === 'initializing' || rawStatus === 'unavailable' ? rawStatus : undefined;
    const tools = Array.isArray(session.tools) ? session.tools.flatMap(value => {
      const data = record(value);
      const name = nonempty(data.name), label = nonempty(data.displayName);
      return name ? [{ name, ...(label ? { label } : {}), enabled: data.enabled !== false }] : [];
    }) : [];
    const setup = setupFields(row.setup);
    return [{
      name, ...(label ? { label } : {}), ...(source ? { source } : {}), ...(transport ? { transport } : {}),
      ...(typeof session.enabled === 'boolean' ? { enabled: session.enabled } : {}), ...(status ? { status } : {}),
      ...(session.authRequired === true ? { authRequired: true } : {}), tools, ...(setup ? { setup } : {}),
    }];
  });
  return { servers, ...(typeof result.sessionMcpResolved === 'boolean' ? { resolved: result.sessionMcpResolved } : {}) };
}

type Call = (method: string, params: unknown) => Promise<unknown>;
type SessionHandle = { nativeId: string; acceptsPeerTraffic: boolean; initialMcpServers: readonly McpServer[] };

/** Grok MCP operations use only attached SDK session identities. Raw configuration is never returned. */
export class GrokMcpRegistry {
  constructor(private readonly call: Call, private readonly session: (sessionId: string) => SessionHandle, private readonly withdraw: () => Promise<void>) {}

  async list(sessionId: string, refresh = false): Promise<GrokMcpCatalog> {
    const { nativeId } = this.session(sessionId);
    try {
      return parseGrokMcpCatalog(await this.call('_x.ai/mcp/list', { sessionId: nativeId, cache: !refresh }));
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) await this.withdraw();
      throw error;
    }
  }

  async authStatus(sessionId: string): Promise<GrokMcpAuthStatus> {
    const { nativeId } = this.session(sessionId);
    const { servers } = nativeResult(await this.call('_x.ai/mcp/auth_status', { session_id: nativeId }));
    if (!Array.isArray(servers)) throw invalidResponse();
    return { servers: servers.flatMap(value => {
      const data = record(value);
      const name = nonempty(data.server_name ?? data.serverName);
      const status = nonempty(data.status);
      return name && name !== OUTPUT_SERVER_NAME && status && /^[a-z][a-z0-9_-]{0,63}$/i.test(status) ? [{ name, status }] : [];
    }) };
  }

  async readResource(sessionId: string, server: string, uri: string): Promise<GrokMcpResource> {
    const { nativeId } = this.session(sessionId);
    const entry = await this.target(sessionId, server);
    if (entry.enabled !== true) throw new HarnessSdkError('GROK_MCP_UNAVAILABLE');
    this.session(sessionId);
    const { contents } = nativeResult(await this.call('_x.ai/mcp/read_resource', { sessionId: nativeId, server, uri }));
    if (!Array.isArray(contents)) throw invalidResponse();
    return { contents: contents.map(value => {
      const data = record(value);
      const uri = nonempty(data.uri), mimeType = nonempty(data.mimeType), text = optionalString(data.text), blob = optionalString(data.blob);
      if (!uri || (text === undefined && blob === undefined)) throw invalidResponse();
      return { uri, ...(mimeType ? { mimeType } : {}), ...(text !== undefined ? { text } : {}), ...(blob !== undefined ? { blob } : {}) };
    }) };
  }

  async callTool(sessionId: string, server: string, tool: string, args: JsonObject): Promise<GrokMcpToolResult> {
    const { nativeId } = this.session(sessionId);
    const entry = await this.target(sessionId, server);
    if (entry.enabled !== true || !entry.tools.some(value => value.name === tool && value.enabled)) throw new HarnessSdkError('GROK_MCP_UNAVAILABLE');
    this.session(sessionId);
    const { content, isError, is_error } = nativeResult(await this.call('_x.ai/mcp/call', { sessionId: nativeId, server, tool, arguments: args }), true);
    if (!Array.isArray(content)) throw invalidResponse(true);
    return { content: content.map(value => {
      const data = record(value);
      if (typeof data.type !== 'string' || typeof data.text !== 'string') throw invalidResponse(true);
      return { type: data.type, text: data.text };
    }), ...(typeof (isError ?? is_error) === 'boolean' ? { isError: Boolean(isError ?? is_error) } : {}) };
  }

  async replaceSessionServers(sessionId: string, servers: McpServer[]): Promise<GrokMcpReceipt> {
    const { nativeId, initialMcpServers } = this.session(sessionId);
    if (servers.some(server => server.name === OUTPUT_SERVER_NAME)) throw new HarnessSdkError('INVALID_PARAMS');
    const bridge = initialMcpServers.filter(server => server.name === OUTPUT_SERVER_NAME);
    const result = nativeResult(await this.call('_x.ai/session/update_mcp_servers', { sessionId: nativeId, mcpServers: mcp([...servers, ...bridge]) }), true);
    if (result.ok !== true) throw invalidResponse(true);
    return { status: 'applied' };
  }

  async command(sessionId: string, command: GrokMcpCommand): Promise<GrokMcpReceipt> {
    const name = command.action === 'upsert' ? command.server.name : command.server;
    if (name === OUTPUT_SERVER_NAME) throw new HarnessSdkError('GROK_MCP_UNAVAILABLE');
    const session = this.session(sessionId);
    const base = { session_id: session.nativeId, server_name: name };
    const target = await this.target(sessionId, name, command.action === 'upsert');
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    let method: string;
    let params: unknown;
    switch (command.action) {
      case 'toggle': method = 'toggle'; params = { ...base, enabled: command.enabled }; break;
      case 'toggle-tool':
        if (!target?.tools.some(tool => tool.name === command.tool)) throw new HarnessSdkError('GROK_MCP_UNAVAILABLE');
        method = 'toggle_tool'; params = { ...base, tool_name: command.tool, enabled: command.enabled }; break;
      case 'authorize':
        method = 'auth_trigger'; params = base; break;
      case 'setup': {
        const fields = target?.setup;
        // The older catalog only reports setupRequired. Grok validates configured IDs on submission.
        const values = fields ? Object.fromEntries(fields.filter(field => Object.hasOwn(command.values, field.id)).map(({ id }) => [id, command.values[id]])) : command.values;
        if (fields?.some(field => field.required && !values[field.id])) throw new HarnessSdkError('INVALID_PARAMS');
        // Unified 2.0.15 reads camelCase while the public agent source uses snake_case.
        method = 'setup'; params = { ...base, sessionId: session.nativeId, serverName: name, values }; break;
      }
      case 'upsert': {
        if (target?.source === 'managed') throw new HarnessSdkError('GROK_MCP_UNAVAILABLE');
        const server = command.server;
        method = 'upsert';
        params = { ...base, enabled: true, ...(server.type === 'http'
          ? { url: server.url, ...(server.headers ? { headers: server.headers } : {}) }
          : { command: server.command, args: server.args ?? [], env: server.env ?? {} }) };
        break;
      }
      case 'delete':
        if (target?.source !== 'local') throw new HarnessSdkError('GROK_MCP_UNAVAILABLE');
        method = 'delete'; params = base; break;
    }
    const result = nativeResult(await this.call(`_x.ai/mcp/${method}`, params), true);
    if (command.action === 'authorize') {
      if (result.status === 'authenticated') return { status: 'authenticated' };
      if (result.status === 'setup_required') {
        const setup = setupFields(result.setup);
        return { status: 'setup-required', ...(setup ? { setup } : {}) };
      }
      if (result.status === 'failed') throw new HarnessSdkError('GROK_MCP_AUTH_FAILED');
      throw invalidResponse(true);
    }
    if (result.ok !== true) throw invalidResponse(true);
    let catalog: GrokMcpCatalog | undefined;
    if (result.list !== undefined) {
      try { catalog = parseGrokMcpCatalog(result.list); }
      catch { /* The positive receipt remains valid if the optional snapshot is unavailable. */ }
    }
    return { status: 'applied', ...(catalog ? { catalog } : {}) };
  }

  private async target(sessionId: string, name: string): Promise<GrokMcpServer>;
  private async target(sessionId: string, name: string, allowMissing: boolean): Promise<GrokMcpServer | undefined>;
  private async target(sessionId: string, name: string, allowMissing = false): Promise<GrokMcpServer | undefined> {
    const catalog = await this.list(sessionId);
    if (catalog.resolved === undefined) throw new HarnessSdkError('GROK_MCP_UNAVAILABLE');
    const matches = catalog.servers.filter(server => server.name === name);
    if (matches.length === 1 || (matches.length === 0 && allowMissing)) return matches[0];
    throw new HarnessSdkError('GROK_MCP_UNAVAILABLE');
  }
}
