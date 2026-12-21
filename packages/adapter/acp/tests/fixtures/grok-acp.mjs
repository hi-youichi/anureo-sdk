// Grok Build-shaped ACP fixture: authMethods + authenticate gate, vendor `_meta`, `x.ai/*` noise and a private request.
// Mirrors the documented `grok agent stdio` surface so the preset's auth, metadata and unknown-traffic handling
// can be tested without an xAI account. It is a scripted double, not a capture of the real agent.
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { createRequester } from './jsonrpc.mjs';

const flag = (name) => process.argv.includes(name);
const rejectAuth = flag('--reject-auth');
const noAuthMethods = flag('--no-auth-methods');
const vendorRequest = flag('--vendor-request');
const lateChunk = flag('--late-chunk');
const modelConfig = flag('--model-config');
const outputVersion = process.argv.find(arg => arg.startsWith('--output-version='))?.split('=')[1];
// Replay the initialize result captured from a real `grok agent stdio` (2.0.15, no credentials, paths scrubbed).
const realInitialize = flag('--real-initialize')
  ? JSON.parse(readFileSync(new URL('./grok-initialize.json', import.meta.url), 'utf8')) : undefined;

const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
let nextId = 0;
const pendingAgentRequests = new Map();
const request = createRequester(send, pendingAgentRequests, () => ++nextId);

let authenticated = noAuthMethods || !!realInitialize;
let authParams;
let sessionMeta;
let hasOutputBridge;
let currentModel = 'adjustable';

function configOptions() {
  const choices = (id, name, currentValue, values) => ({ id, name, type: 'select', currentValue, options: values.map(value => ({ value, name: value })) });
  return [choices('model', 'Model', currentModel, ['adjustable', 'fixed']),
    ...(currentModel === 'adjustable' ? [choices('reasoning_effort', 'Effort', 'high', ['medium', 'high'])] : [])];
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => { void handle(JSON.parse(line)); });

async function handle(frame) {
  if (!frame.method) {
    const wait = pendingAgentRequests.get(frame.id);
    if (wait) {
      pendingAgentRequests.delete(frame.id);
      if (frame.error) wait.reject(frame.error); else wait.resolve(frame.result);
    }
    return;
  }
  const params = frame.params ?? {};
  switch (frame.method) {
    case 'initialize':
      if (realInitialize) { respond(frame, realInitialize); return; }
      respond(frame, {
        protocolVersion: 1,
        agentInfo: { name: 'grok-build', version: '1.0.0-fixture' },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
        ...(outputVersion !== undefined ? { _meta: { agentVersion: outputVersion } } : {}),
        authMethods: noAuthMethods ? [] : [
          { id: 'browser_login', name: 'Browser login' },
          { id: 'xai.api_key', name: 'xAI API key' },
          { id: 'cached_token', name: 'Cached token' },
        ],
      });
      return;
    case 'authenticate':
      authParams = params;
      if (rejectAuth) { send({ id: frame.id, error: { code: -32000, message: 'invalid credentials xai-secretvalue12345' } }); return; }
      authenticated = true;
      respond(frame, {});
      return;
    case 'session/new':
    case 'session/load':
      if (!authenticated) { send({ id: frame.id, error: { code: -32000, message: 'Authentication required' } }); return; }
      sessionMeta = params._meta;
      hasOutputBridge = params.mcpServers.length > 0;
      respond(frame, { sessionId: params.sessionId ?? `grok-${++nextId}`, ...(modelConfig ? { configOptions: configOptions() } : {}) });
      return;
    case 'session/set_config_option':
      if (modelConfig && params.configId === 'model') {
        currentModel = params.value;
        respond(frame, { configOptions: configOptions() });
      } else send({ id: frame.id, error: { code: -32602, message: 'Invalid configuration option' } });
      return;
    case 'session/cancel':
      return;
    case 'session/prompt':
      await prompt(frame, params);
      return;
    default:
      send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
  }
}

function respond(frame, result) {
  if ('id' in frame) send({ id: frame.id, result });
}

function chunk(sessionId, text) {
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text } } } });
}

async function prompt(frame, params) {
  if (outputVersion !== undefined) return structuredPrompt(frame, params);
  // Vendor notifications are noise the adapter must tolerate.
  send({ method: 'x.ai/fs_notify', params: { path: '/tmp/x' } });
  send({ method: 'x.ai/session_notification', params: { sessionId: params.sessionId, kind: 'retry' } });
  chunk(params.sessionId, `auth:${JSON.stringify(authParams ?? null)} meta:${JSON.stringify(sessionMeta ?? null)}`);
  if (vendorRequest) {
    try {
      await request('x.ai/ask_user_question', { sessionId: params.sessionId, question: 'Proceed?' });
      chunk(params.sessionId, ' ask:answered');
    } catch (error) {
      chunk(params.sessionId, ` ask:rejected:${error.code}`);
    }
  }
  if (lateChunk) setTimeout(() => chunk(params.sessionId, ' late'), 20);
  respond(frame, { stopReason: 'end_turn' });
}

function structuredPrompt(frame, params) {
  const scenario = params.prompt[0]?.text;
  const schema = params._meta?.outputSchema;
  if (scenario === 'plain' && schema === undefined) {
    chunk(params.sessionId, 'Plain reply');
    return respond(frame, { stopReason: 'end_turn' });
  }
  if (schema === undefined || hasOutputBridge) {
    return send({ id: frame.id, error: { code: -32602, message: 'Expected schema metadata and a session without an output bridge' } });
  }
  if (scenario === 'hosted') {
    return send({ id: frame.id, error: { code: -32602, message: 'Invalid params', data: { failure: 'hosted_json_schema' } } });
  }
  chunk(params.sessionId, 'Streamed commentary');
  if (scenario === 'cancelled') return respond(frame, { stopReason: 'cancelled' });
  if (scenario === 'missing') return respond(frame, { stopReason: 'end_turn' });
  const result = schema.type === 'null' ? null : schema.properties?.label ? { label: 'resumed' } : { sum: 42 };
  const meta = {
    structuredOutput: scenario === 'schema-mismatch' ? { sum: '42' } : result,
    ...(scenario === 'native-error' ? { structuredOutputError: 'Grok could not produce a valid result' } : {}),
  };
  return respond(frame, { stopReason: 'end_turn', _meta: meta });
}
