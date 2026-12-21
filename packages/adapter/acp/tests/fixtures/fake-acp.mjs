// Vanilla ACP JSON-RPC wire fixture. No Anureo runtime, SDK patches or credentials.
import { createInterface } from 'node:readline';
import { createRequester } from './jsonrpc.mjs';
import { submitOutput } from './mcp-output-client.mjs';
const mcpBySession = new Map();
const extensions = process.argv.includes('--extensions');
const nativeLifecycle = process.argv.includes('--native-lifecycle');
const nativeHeld = new Map();
const badVersion = process.argv.includes('--bad-version');
const noResume = process.argv.includes('--load-only');
const missingHistory = process.argv.includes('--missing-history');
const invalidExtension = process.argv.includes('--bad-extension');
// Provider-neutral goal control (`_meta.goal` + `_session/goal`); `--neutral-goal-missing` advertises it without serving it.
const neutralGoal = process.argv.includes('--neutral-goal') || process.argv.includes('--neutral-goal-missing');
const neutralGoalServed = process.argv.includes('--neutral-goal');
const neutralGoalCapability = { version: 1, controlMethod: '_session/goal', actions: ['set', 'pause', 'resume', 'clear'] };
const authRequired = process.argv.includes('--auth-required');
const scenarioIndex = process.argv.indexOf('--scenario');
const scenario = scenarioIndex >= 0 ? process.argv[scenarioIndex + 1] || undefined : undefined;
// Outbound client request ID -> { resolve, reject } callbacks.
const pendingClientRequests = new Map();
// Session ID -> inbound session/prompt request ID held by the 'wait' command.
const waitingPromptIdsBySession = new Map();
// Session ID -> ordered history entries shaped as { turnId, item }.
const historyBySession = new Map();
// Session ID -> mutable configuration shaped as { modes, configOptions }.
const configsBySession = new Map();
// Shared sequence for outbound requests, new/forked sessions, and fallback turn IDs.
let nextId = 0;
let clientCapabilities = {};
const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
const request = createRequester(send, pendingClientRequests, () => ++nextId);
const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });
const config = () => ({ modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan' }] }, configOptions: [{ id: 'model-id', category: 'model', name: 'Model', type: 'select', currentValue: 'fake-model', options: [{ value: 'fake-model', name: 'Fake' }, { value: 'second-model', name: 'Second' }] }, { id: 'enabled', name: 'Enabled', type: 'boolean', currentValue: false }] });
/** Retain per-session configuration so native changes remain observable across requests. */
const configFor = (id) => { if (!configsBySession.has(id)) configsBySession.set(id, config()); return configsBySession.get(id); };
/** Settle client replies or dispatch stdin requests; the line listener reports rejected handlers and exits. */
async function handle(frame) {
  if (!frame.method && pendingClientRequests.has(frame.id)) { const wait = pendingClientRequests.get(frame.id); pendingClientRequests.delete(frame.id); frame.error ? wait.reject(frame.error) : wait.resolve(frame.result); return; }
  const p = frame.params ?? {}; const respond = (result) => { if ('id' in frame) send({ id: frame.id, result }); };
  if (frame.method === 'initialize') { respondInitialization(p, respond); return; }
  if (frame.method === 'session/new') { respondNewSession({ frame, p, respond }); return; }
  if (frame.method === 'session/resume' || frame.method === 'session/load') {
    respondRestoredSession({ method: frame.method, p, respond });
    return;
  }
  if (frame.method === 'session/close') {
    if (scenario === 'observe-close') send({ method: '_test/closed', params: { closedId: p.sessionId } });
    respond({}); return;
  }
  if (frame.method === 'session/set_mode') { configFor(p.sessionId).modes.currentModeId = p.modeId; update(p.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: p.modeId }); respond({}); return; }
  if (frame.method === 'session/set_config_option') {
    const data = configFor(p.sessionId);
    const option = data.configOptions.find((option) => option.id === p.configId);
    if (option) option.currentValue = scenario === 'canonical-config' && p.configId === 'model-id' ? 'fake-model' : p.value;
    if (scenario === 'canonical-config') data.configOptions = data.configOptions.filter(option => option.id !== 'enabled');
    respond({ configOptions: data.configOptions }); return;
  }
  if (frame.method === '_test/late-traffic') {
    update(p.sessionId, { sessionUpdate: 'session_info_update', title: 'Late title' });
    send({ method: '_test/scoped', params: { sessionId: p.sessionId } });
    send({ method: '_test/broadcast', params: {} });
    send({ method: 'elicitation/complete', params: { elicitationId: 'authorization-id' } });
    try {
      await request('terminal/create', { sessionId: p.sessionId, command: 'late-terminal' });
      respond({ terminalRejected: false });
    } catch (error) {
      respond({ terminalRejected: error.code === -32602 });
    }
    return;
  }
  if (frame.method === 'session/cancel') { const promptId = waitingPromptIdsBySession.get(p.sessionId); if (promptId !== undefined) { send({ id: promptId, result: { stopReason: 'cancelled' } }); waitingPromptIdsBySession.delete(p.sessionId); } return; }
  if (frame.method === 'session/prompt') return handlePrompt({ frame, p, respond });
  if (extensions && frame.method.startsWith('_ahp/')) { handleExtension({ frame, p, respond }); return; }
  if (neutralGoalServed && frame.method === '_session/goal') {
    const snapshot = p.action === 'clear' ? null : {
      objective: p.objective ?? 'existing', status: p.action === 'pause' ? 'paused' : 'active',
      createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_001, controlMethod: '_session/goal', ...(p.tokenBudget ? { tokenBudget: p.tokenBudget } : {}),
    };
    // Like the real peer, publish the snapshot as session_info_update before the request settles.
    update(p.sessionId, { sessionUpdate: 'session_info_update', _meta: { goal: snapshot } });
    respond({ goal: snapshot });
    return;
  }
  if ('id' in frame) send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
}

/** Allocate native state before replying, except in the authentication-required scenario. */
function respondNewSession({ frame, p, respond }) {
  if (authRequired) {
    send({ id: frame.id, error: { code: -32000, message: 'Authentication required' } });
    return;
  }
  const id = `native-${++nextId}`;
  historyBySession.set(id, []);
  mcpBySession.set(id, p.mcpServers);
  const reply = () => respond({ sessionId: id, ...configFor(id) });
  if (scenario === 'slow-first-open' && id === 'native-1') {
    setTimeout(() => {
      update(id, { sessionUpdate: 'session_info_update', title: 'First open' });
      reply();
    }, 150);
  } else {
    reply();
  }
}

/** Send restore notifications before the reply so the adapter exercises its snapshot capture path. */
function respondRestoredSession({ method, p, respond }) {
  mcpBySession.set(p.sessionId, p.mcpServers);
  if (scenario === 'titles') {
    update(p.sessionId, { sessionUpdate: 'session_info_update', title: `Restored via ${method}` });
    update(p.sessionId, { sessionUpdate: 'session_info_update', updatedAt: '2026-10-28T00:00:00Z' });
  }
  if (method === 'session/load') {
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'history-message', content: { type: 'text', text: 'loaded snapshot' } });
  }
  respond(configFor(p.sessionId));
}

/** Answer initialize from the selected fixture mode without starting session work. */
function respondInitialization(p, respond) {
  if (nativeLifecycle) {
    respond({
      protocolVersion: 1,
      agentInfo: { name: 'correlated-agent', version: '1' },
      agentCapabilities: {
        promptCapabilities: {},
        sessionCapabilities: { close: {} },
      },
      _meta: { ahp: { version: 2, turnCorrelation: true, methods: { review: '_ahp/review/start' } } },
    });
    return;
  }
  clientCapabilities = p.clientCapabilities ?? {};
  let extensionMetadata;
  if (extensions) {
    const extensionMethods = {
      fork: '_ahp/session/fork',
      revert: '_ahp/session/revert',
      steer: '_ahp/turn/steer',
      history: missingHistory ? '_ahp/missing/history' : '_ahp/history/read',
      goalSet: '_ahp/goal/set',
      goalClear: '_ahp/goal/clear',
      compact: '_ahp/compact/start',
      review: '_ahp/review/start',
    };
    extensionMetadata = {
      ahp: {
        version: invalidExtension ? 2 : 1,
        methods: extensionMethods,
        fork: ['before', 'through'],
        revert: ['conversation', 'files', 'both'],
        subagents: true,
        clientRequests: {
          userInput: '_ahp/user_input',
          dynamicTool: '_ahp/dynamic_tool',
        },
      },
    };
  }
  if (process.argv.includes('--instructions')) {
    extensionMetadata = { ahp: { version: 1, ...extensionMetadata?.ahp, instructions: true } };
  }
  respond({
    protocolVersion: badVersion ? 99 : 1,
    agentInfo: { name: 'vanilla-fake-acp', version: '1.0.0' },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, embeddedContext: true },
      mcpCapabilities: { http: scenario !== 'mcp-stdio-output' },
      sessionCapabilities: {
        ...(noResume ? {} : { resume: {} }),
        ...(scenario === 'no-close' ? {} : { close: {} }),
      },
    },
    ...(extensionMetadata || neutralGoal ? { _meta: { ...extensionMetadata, ...(neutralGoal ? { goal: neutralGoalCapability } : {}) } } : {}),
  });
  return;
}

/** Run one scripted prompt; held prompts settle later through cancel or a joining submission. */
async function handlePrompt({ frame, p, respond }) {
  if (scenario === 'mcp-output' || scenario === 'mcp-stdio-output') {
    await submitOutput(mcpBySession.get(p.sessionId).find(server => server.name === 'anureo_output'), p.prompt);
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Submitted through MCP' } });
    respond({ stopReason: 'end_turn' }); return;
  }
  if (nativeLifecycle) { respondCorrelatedPrompt({ frame, p, respond }); return; }
  let command = p.prompt.filter((block) => block.type === 'text').map((block) => block.text).join('');
  if (scenario) command = { approval: 'permission', userInput: 'userInput', dynamicTool: 'dynamicTool', elicitation: 'elicitation', interrupt: 'wait', steer: 'wait', disconnect: 'disconnect' }[scenario] ?? command;
  if (scenario === 'backpressure') { update(p.sessionId, { sessionUpdate: 'future_update', content: 'x'.repeat(4096) }); respond({ stopReason: 'end_turn' }); return; }
  if (command === 'disconnect') { process.exit(1); }
  if (command === 'wait') {
    waitingPromptIdsBySession.set(p.sessionId, frame.id);
    if (scenario === 'interrupt') {
      update(p.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Waiting for cancellation' } });
    }
    return;
  }
  if (command === 'capabilities') {
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(clientCapabilities) } });
  } else if (command === 'permission' || command === 'permission-id-collision') {
    const options = command === 'permission'
      ? [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
      : [{ optionId: 'allow-once', name: 'Allow always', kind: 'allow_always' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
    const response = await request('session/request_permission', { sessionId: p.sessionId, toolCall: { toolCallId: 'tool', title: 'Execute' }, options });
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: response.outcome.outcome } });
  } else if (command === 'elicitation' || command === 'elicitation-url') {
    const response = await request('elicitation/create', command === 'elicitation' ? { sessionId: p.sessionId, mode: 'form', message: 'Name', requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } : { sessionId: p.sessionId, mode: 'url', message: 'Authorize', url: 'https://auth.example.test/login?token=private-token', elicitationId: 'authorization-id' });
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: response.action } });
    if (command === 'elicitation-url') send({ method: 'elicitation/complete', params: { elicitationId: 'authorization-id' } });
  } else if (command === 'userInput' || command === 'dynamicTool') {
    await request(command === 'userInput' ? '_ahp/user_input' : '_ahp/dynamic_tool', { sessionId: p.sessionId, request: command === 'userInput' ? { questions: [{ id: 'q', prompt: 'Answer' }] } : { toolName: 'external', arguments: {} } });
  } else if (command === 'fs') {
    await request('fs/read_text_file', { sessionId: p.sessionId, path: '/injected-file' });
    await request('fs/write_text_file', { sessionId: p.sessionId, path: '/injected-file', content: 'write' });
  } else if (command === 'terminal' || command === 'terminal-create-only') {
    const terminal = await request('terminal/create', { sessionId: p.sessionId, command: 'injected-command', args: [] });
    if (command === 'terminal') {
      for (const method of ['terminal/output', 'terminal/wait_for_exit', 'terminal/kill', 'terminal/release']) await request(method, { sessionId: p.sessionId, terminalId: terminal.terminalId });
    }
  } else if (command === 'fail-started') {
    update(p.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Starting' } });
    send({ id: frame.id, error: { code: -32602, message: 'Prompt failed' } });
    return;
  } else if (command === 'unknown-request') {
    try { await request('_future/unknown', { sessionId: p.sessionId }); throw Error('Unexpected approval'); } catch (error) { if (error.code !== -32601) throw error; }
  } else {
    publishOrdinaryPrompt(p, command);
  }
  respond({ stopReason: 'end_turn' });
}

/** Publish an ordered mix of standard and optional updates, then record the final message for
 * extension history calls. Reuse message IDs across prompts to exercise turn-local projection. */
function publishOrdinaryPrompt(p, command) {
  update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'reused', content: { type: 'text', text: 'Hello ' } });
  update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'reused', content: { type: 'text', text: command } });
  update(p.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'summary' } });
  update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'input' } });
  update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Display only', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls', token: 'redact-me' } });
  update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed', rawOutput: 'done' });
  update(p.sessionId, { sessionUpdate: 'plan', entries: [{ content: 'one', priority: 'high', status: 'in_progress' }] });
  update(p.sessionId, { sessionUpdate: 'usage_update', used: 5, size: 100 });
  update(p.sessionId, { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'in_progress' });
  update(p.sessionId, { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c', content: { type: 'text', text: 'summary' } });
  update(p.sessionId, { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'completed', summary: [{ type: 'text', text: 'full summary' }] });
  update(p.sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [] });
  update(p.sessionId, { sessionUpdate: 'session_info_update', title: 'Title' });
  update(p.sessionId, { sessionUpdate: 'plan_update', plan: { planId: 'p', type: 'content', content: 'native plan' } });
  update(p.sessionId, { sessionUpdate: 'plan_removed', planId: 'p' });
  update(p.sessionId, { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child', name: 'Child', task: 'Task' });
  update(p.sessionId, { sessionUpdate: 'subagent_state_update', subagentSessionId: 'child', state: 'completed' });
  update(p.sessionId, { sessionUpdate: 'future_update', safe: 'retained', token: 'redact-me' });
  if (scenario === 'unknown-item') update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'future-tool', title: 'Future', kind: 'future_kind', status: 'completed', rawInput: { safe: true } });
  const nativeTurnId = p._meta?.ahp?.turnId ?? `native-turn-${++nextId}`;
  historyBySession.get(p.sessionId)?.push({ turnId: nativeTurnId, item: { id: 'agent_message_chunk:reused', type: 'agentMessage', text: `Hello ${command}`, phase: 'final' } });
}

/** Join two prompt receipts to one execution, publishing its terminal event before either receipt. */
function respondCorrelatedPrompt({ frame, p, respond }) {
  const submissionId = p._meta?.ahp?.submissionId, joined = nativeHeld.has(p.sessionId);
  const event = (type, payload) => send({ method: '_ahp/event', params: { sessionId: p.sessionId, turnId: 'actual-acp', event: { type, payload } } });
  if (!joined) event('turn/started', { turnId: 'actual-acp' });
  event('submission/bound', { submissionId, turnId: 'actual-acp' });
  if (!joined) { nativeHeld.set(p.sessionId, { id: frame.id, submissionId }); return; }
  update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'correlated ACP result' }, _meta: { ahp: { turnId: 'actual-acp' } } });
  event('turn/completed', { turnId: 'actual-acp', status: 'completed' });
  const first = nativeHeld.get(p.sessionId); nativeHeld.delete(p.sessionId);
  send({ id: first.id, result: correlatedReceipt(first.submissionId, 'started') });
  respond(correlatedReceipt(submissionId, 'joined'));
}

/** Both receipts carry the same native execution identity after its terminal event. */
function correlatedReceipt(submissionId, disposition) {
  return { stopReason: 'end_turn', _meta: { ahp: { acceptance: { accepted: true, submissionId, disposition, turnId: 'actual-acp' } } } };
}

/** Dispatch negotiated legacy methods; unknown methods still receive JSON-RPC method-not-found. */
function handleExtension({ frame, p, respond }) {
  if (frame.method === '_ahp/session/fork') {
    const sessionId = `fork-${++nextId}`;
    const source = historyBySession.get(p.sessionId) ?? [];
    const boundaryIndex = source.findIndex((item) => item.turnId === p.boundary.turnId);
    const historyEndIndex = boundaryIndex < 0 ? 0 : endOfHistory(boundaryIndex, p.boundary.relation);
    historyBySession.set(sessionId, source.slice(0, historyEndIndex));
    respond({ sessionId, ...config() });
    return;
  }
  if (frame.method === '_ahp/turn/steer') { respond({ turnId: p.expectedTurnId, accepted: true }); return; }
  if (frame.method === '_ahp/session/revert') {
    const source = historyBySession.get(p.sessionId) ?? [];
    const boundaryIndex = source.findIndex((item) => item.turnId === p.boundary.turnId);
    if (boundaryIndex >= 0 && p.scope !== 'files') {
      source.splice(endOfHistory(boundaryIndex, p.boundary.relation));
    }
    respond({ appliedScope: p.scope, boundary: p.boundary });
    return;
  }
  if (frame.method === '_ahp/history/read') { respond({ items: historyBySession.get(p.sessionId) ?? [], snapshotToken: 'native-snapshot', source: { provider: 'acp', value: p.sessionId } }); return; }
  if (frame.method === '_ahp/goal/set') { respond(scenario === 'malformed-goal' ? {} : { goal: p.goal, status: 'active' }); return; }
  if (frame.method === '_ahp/goal/clear') { respond({ goal: null, status: 'cleared' }); return; }
  if (frame.method === '_ahp/compact/start') { respond({ maintenanceId: 'compact', status: 'completed' }); return; }
  if (frame.method === '_ahp/review/start') { send({ method: '_ahp/event', params: { sessionId: p.sessionId, event: { type: 'turn/started', payload: { turnId: p.turnId } } } }); send({ method: '_ahp/event', params: { sessionId: p.sessionId, event: { type: 'turn/completed', payload: { turnId: p.turnId, status: 'completed' } } } }); respond({ turnId: p.turnId, accepted: true }); return; }
  if ('id' in frame) send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
}
/** Return the exclusive end of retained history for a matched fork or revert boundary. */
function endOfHistory(boundaryIndex, relation) {
  return relation === 'before' ? boundaryIndex : boundaryIndex + 1;
}

const input = createInterface({ input: process.stdin });
input.on('line', (line) => { if (!line.trim()) return; void handle(JSON.parse(line)).catch((error) => { process.stderr.write(`fake ACP failed: ${error.code ?? 'local'}\n`); process.exit(2); }); });
input.on('close', () => process.exit(0));
