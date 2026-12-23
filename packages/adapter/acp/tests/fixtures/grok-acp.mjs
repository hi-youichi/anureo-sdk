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
const vendorInteractions = flag('--vendor-interactions');
const nativeBoundaries = flag('--native-boundaries');
const replaySessions = new Map();
const lateChunk = flag('--late-chunk');
const modelConfig = flag('--model-config');
const outputVersion = process.argv.find(arg => arg.startsWith('--output-version='))?.split('=')[1];
const interjectMode = process.argv.find(arg => arg.startsWith('--interject='))?.split('=')[1];
const pendingPrompts = new Map();
const subagentMode = process.argv.find(arg => arg.startsWith('--subagents='))?.split('=')[1];
let child;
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
    case 'session/load': {
      if (!authenticated) { send({ id: frame.id, error: { code: -32000, message: 'Authentication required' } }); return; }
      sessionMeta = params._meta;
      hasOutputBridge = params.mcpServers.length > 0;
      const sessionId = params.sessionId ?? `grok-${++nextId}`;
      if (nativeBoundaries && !replaySessions.has(sessionId)) replaySessions.set(sessionId, { cwd: params.cwd, revision: 0, turns: [] });
      respond(frame, { sessionId, ...(modelConfig ? { configOptions: configOptions() } : {}) });
      return;
    }
    case 'session/set_config_option':
      if (modelConfig && params.configId === 'model') {
        currentModel = params.value;
        respond(frame, { configOptions: configOptions() });
      } else send({ id: frame.id, error: { code: -32602, message: 'Invalid configuration option' } });
      return;
    case 'session/cancel': {
      const prompt = pendingPrompts.get(params.sessionId);
      if (prompt) {
        pendingPrompts.delete(params.sessionId);
        respond(prompt, { stopReason: 'cancelled' });
      }
      return;
    }
    case 'session/prompt':
      if (subagentMode) {
        child = { subagentId: 'task-handle', childSessionId: 'child-session', parentSessionId: params.sessionId, description: 'Child', subagentType: 'explore', status: 'running', startedAtEpochMs: 1 };
        send({ method: '_x.ai/session_notification', params: { sessionId: params.sessionId, update: {
          sessionUpdate: 'subagent_spawned', subagent_id: child.subagentId, child_session_id: child.childSessionId,
          parent_session_id: child.parentSessionId, agent_address: 'live-address', description: child.description,
        } } });
        chunk(child.childSessionId, 'Child stream belongs in its own transcript.');
        respond(frame, { stopReason: 'end_turn' });
        return;
      }
      if (nativeBoundaries) { promptForReplay(frame, params); return; }
      if (interjectMode) {
        pendingPrompts.set(params.sessionId, frame);
        chunk(params.sessionId, 'Running. ');
        return;
      }
      await prompt(frame, params);
      return;
    case '_x.ai/interject':
      interject(frame, params);
      return;
    case '_x.ai/subagent/list_running':
      respond(frame, { result: { subagents: child?.status === 'running' && child.parentSessionId === params.sessionId ? [child] : [] } });
      return;
    case '_x.ai/subagent/get':
      respond(frame, { result: { snapshot: child?.subagentId === params.subagentId ? child : null } });
      return;
    case '_x.ai/subagent/message':
      if (subagentMode === 'unavailable') send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
      else if (!child || params.sessionId !== child.parentSessionId || params.agentAddress !== 'live-address') respond(frame, { result: { kind: 'rejected' } });
      else respond(frame, { result: { kind: 'accepted', messageId: params.queue ? 'message-queued' : 'message-steered' } });
      return;
    case '_x.ai/subagent/cancel': {
      if (params.subagentId !== child?.subagentId) {
        respond(frame, { result: { subagentId: params.subagentId, cancelled: false, outcome: { kind: 'not_found' } } });
        return;
      }
      child.status = 'cancelled';
      respond(frame, { result: { subagentId: child.subagentId, cancelled: true, outcome: { kind: 'cancelled' } } });
      send({ method: '_x.ai/session_notification', params: { sessionId: child.parentSessionId, update: {
        sessionUpdate: 'subagent_finished', subagent_id: child.subagentId, child_session_id: child.childSessionId, status: 'cancelled',
      } } });
      return;
    }
    case '_x.ai/compact_conversation':
      if (!flag('--vendor-compaction')) send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
      else if (!/^grok-\d+$/.test(params.sessionId)) send({ id: frame.id, error: { code: -32602, message: 'Unknown native session' } });
      else respond(frame, {});
      return;
    case '_x.ai/session/updates':
    case '_x.ai/session/fork':
    case '_x.ai/rewind/execute':
      if (nativeBoundaries) { replayRequest(frame, params); return; }
      send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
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

function promptForReplay(frame, params) {
  const session = replaySessions.get(params.sessionId);
  const text = params.prompt[0]?.text;
  const promptId = params._meta?.promptId;
  const user = { sessionUpdate: 'user_message_chunk', content: { type: 'text', text }, _meta: {
    messageId: `message-${++nextId}`, promptIndex: session.turns.length,
  } };
  const agent = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Answer: ${text}` } };
  session.turns.push([user, agent]);
  session.revision++;
  if (sessionMeta?.clientUserMessageEcho && promptId) {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: user, _meta: { promptId } } });
  }
  send({ method: 'session/update', params: { sessionId: params.sessionId, update: agent } });
  respond(frame, { stopReason: 'end_turn' });
}

function replayRequest(frame, params) {
  const sessionId = params.sessionId ?? params.sourceSessionId;
  const session = replaySessions.get(sessionId);
  const target = params.targetPromptIndex;
  const cwd = params.cwd ?? params.sourceCwd;
  if (!session || (cwd !== undefined && cwd !== session.cwd)) {
    send({ id: frame.id, error: { code: -32602, message: 'Wrong session working directory' } });
    return;
  }
  switch (frame.method) {
    case '_x.ai/session/updates': {
      const rows = session.turns.flat().map(update => ({ method: 'session/update', params: { sessionId, update } }));
      const updates = rows.slice(params.offset, params.offset + Math.min(2, params.limit));
      respond(frame, { updates, totalCount: rows.length, hasMore: params.offset + updates.length < rows.length, lastEventId: `${sessionId}:${session.revision}` });
      return;
    }
    case '_x.ai/session/fork': {
      if (params.newSessionId !== undefined) {
        send({ id: frame.id, error: { code: -32602, message: 'The server chooses the native fork ID' } });
        return;
      }
      const newSessionId = `grok-fork-${++nextId}`;
      replaySessions.set(newSessionId, { cwd: params.newCwd, revision: 0, turns: session.turns.slice(0, target + 1) });
      respond(frame, { parentSessionId: sessionId, newSessionId, newCwd: params.newCwd });
      return;
    }
    case '_x.ai/rewind/execute': {
      const success = params.mode === 'conversation_only' && params.force === true && target >= 0 && target < session.turns.length;
      if (success) { session.turns.splice(target); session.revision++; }
      respond(frame, { success, mode: params.mode, target_prompt_index: target });
    }
  }
}

function interject(frame, { sessionId, text, interjectionId }) {
  if (!interjectMode || interjectMode === 'unsupported') {
    send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  const original = pendingPrompts.get(sessionId);
  if (!original || typeof text !== 'string') {
    send({ id: frame.id, error: { code: -32602, message: 'Expected the native session ID and text' } });
    return;
  }
  pendingPrompts.delete(sessionId);
  if (interjectMode === 'native-followup') {
    const promptId = 'remote-turn-1';
    const nativeUpdate = update => send({ method: 'session/update', params: { sessionId, _meta: { promptId }, update } });
    const queueChanged = (runningPromptId) => send({ method: '_x.ai/queue/changed', params: { sessionId, entries: [], runningPromptId } });
    respond(original, { stopReason: 'end_turn' });
    send({ method: '_x.ai/session/interjection', params: { sessionId, text, interjectionId } });
    queueChanged(promptId);
    respond(frame, { result: { status: 'queued' } });
    nativeUpdate({ sessionUpdate: 'user_message_chunk', _meta: { messageId: interjectionId, promptIndex: 1, hideFromScrollback: true }, content: { type: 'text', text } });
    nativeUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Follow-up response.' } });
    queueChanged();
    send({ method: '_x.ai/session_notification', params: { sessionId, update: { sessionUpdate: 'turn_completed', prompt_id: promptId, stop_reason: 'end_turn' } } });
    send({ method: '_x.ai/session/prompt_complete', params: { sessionId, promptId, stopReason: 'end_turn' } });
    send({ method: '_x.ai/fixture/done', params: { sessionId } });
    return;
  }
  if (interjectMode === 'late') {
    respond(original, { stopReason: 'end_turn' });
    respond(frame, { status: 'queued' });
    return;
  }
  respond(frame, { result: { status: interjectMode === 'invalid-receipt' ? 'unexpected' : 'queued' } });
  chunk(sessionId, text);
  respond(original, { stopReason: 'end_turn' });
}

async function prompt(frame, params) {
  if (outputVersion !== undefined) return structuredPrompt(frame, params);
  // Vendor notifications are noise the adapter must tolerate.
  send({ method: 'x.ai/fs_notify', params: { path: '/tmp/x' } });
  send({ method: 'x.ai/session_notification', params: { sessionId: params.sessionId, kind: 'retry' } });
  chunk(params.sessionId, `auth:${JSON.stringify(authParams ?? null)} meta:${JSON.stringify(sessionMeta ?? null)}`);
  if (vendorInteractions) {
    const asked = await request('_x.ai/ask_user_question', {
      sessionId: params.sessionId, toolCallId: 'ask', mode: 'plan',
      questions: [
        { question: 'Which targets?', multiSelect: true, options: [{ label: 'Unit', description: 'Unit tests' }, { label: 'Integration', description: 'Integration tests' }] },
        { question: 'Which layout?', options: [{ label: 'Grid', description: 'Compact layout', preview: 'Three items per row' }, { label: 'List' }] },
        { question: 'Which platform?', options: [{ label: 'Web' }, { label: 'Desktop' }] },
        { question: 'Any optional choice?', options: [{ label: 'A' }, { label: 'B' }] },
      ],
    });
    const review = await request('_x.ai/exit_plan_mode', {
      sessionId: params.sessionId, toolCallId: 'plan', planContent: '# Run the selected tests',
    });
    chunk(params.sessionId, ` interactions:${JSON.stringify({ asked, review })}`);
  }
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
