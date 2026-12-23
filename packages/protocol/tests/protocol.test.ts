import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  AHP_PROTOCOL_CONTRACT, AHP_METHODS, AHP_METHOD_DEFINITIONS, assertInteractionResponse, assertRequest, assertResult, itemIdentity,
  negotiateVersion, publicEvent, publicInteraction, publicValue, supportsCapability, supportsExtension,
  validateDefinition, validateEvent, validateInteractionResponse, validateJsonSchema, validateRequest, validateResult,
  type AhpEvent, type AhpRequestMap, type AhpResultMap, type InteractionRequested, type Item,
} from '../src'

const binding = { sessionId: 's', adapterId: 'fake', runtimeConfigId: 'fake-1' }

test('structured image outputs validate blob identity and distinguish generated images from views', () => {
  const item = { id: 'image', type: 'toolCall', kind: 'image', title: 'Image', image: { kind: 'generated', blob: { sha256: 'a'.repeat(64), mimeType: 'image/png', bytes: 42 } } }
  expect(validateDefinition('Item', item)).toBe(true)
  expect(validateDefinition('Item', { ...item, image: { kind: 'view', path: '/tmp/input.png' } })).toBe(true)
  expect(validateDefinition('Item', { ...item, image: { ...item.image, blob: { ...item.image.blob, sha256: '../../bad' } } })).toBe(false)
  expect(validateDefinition('Item', { ...item, image: { ...item.image, blob: { ...item.image.blob, mimeType: 'text/html' } } })).toBe(false)
})
const state = { binding, status: 'ready' as const, activeTurnIds: [], config: {}, capabilities: {}, capabilityRevision: 0 }
const base = { sessionId: 's', requestId: 'r' }
const boundary = { turnId: 't', relation: 'before' as const }
const requests: AhpRequestMap = {
  initialize: { protocolVersions: [1], protocolContract: AHP_PROTOCOL_CONTRACT, clientInfo: { name: 'test', version: '1' }, clientCapabilities: {} },
  'session/open': { requestId: 'r', mode: 'new', binding, cwd: '/workspace' },
  'session/close': base,
  'session/config/set': { ...base, patch: { model: 'fake' } },
  'session/revert': { ...base, boundary, scope: 'conversation' },
  'history/read': { ...base, limit: 25 },
  'input/submit': { ...base, submissionId: 'input', delivery: 'native', input: [{ type: 'text', text: 'hello' }] },
  'turn/steer': { ...base, submissionId: 'guide', expectedTurnId: 't', input: [{ type: 'text', text: 'adjust' }] },
  'turn/interrupt': { ...base, turnId: 't' },
  'session/interrupt': { ...base },
  'interaction/respond': { ...base, interactionId: 'i', response: { kind: 'approval', optionId: 'deny' } },
  'interaction/cancel': { ...base, interactionId: 'i' },
  'goal/set': { ...base, goal: { text: 'goal' } }, 'goal/clear': base, 'goal/pause': base, 'goal/resume': base,
  'compact/start': base, 'review/start': { ...base, submissionId: 'review', target: { type: 'uncommitted' } },
}
const results: AhpResultMap = {
  initialize: { protocolVersion: 1, protocolContract: AHP_PROTOCOL_CONTRACT, runtime: { name: 'fake', version: '1', adapter: 'fake/1' }, capabilities: {} },
  'session/open': { binding, streamId: 'stream', state, capabilities: {} }, 'session/close': { closed: true, observationClosed: true, executionStopped: 'unconfirmed' },
  'session/config/set': state, 'session/revert': { appliedScope: 'conversation', boundary },
  'history/read': { items: [], snapshotToken: 'snapshot', nextCursor: null },
  'input/submit': { submissionId: 'input', disposition: 'dispatched' }, 'turn/steer': { submissionId: 'guide', turnId: 't', accepted: true },
  'turn/interrupt': { accepted: true }, 'session/interrupt': { accepted: true, stillQueued: [] }, 'interaction/respond': { interactionId: 'i', outcome: 'responded' },
  'interaction/cancel': { interactionId: 'i', outcome: 'cancelled' }, 'goal/set': { goal: { text: 'goal' }, status: 'active' },
  'goal/clear': { goal: null, status: 'cleared' }, 'goal/pause': { goal: { status: 'paused' }, status: 'cleared' },
  'goal/resume': { goal: { status: 'active' }, status: 'active' }, 'compact/start': { maintenanceId: 'm', status: 'completed' },
  'review/start': { submissionId: 'review', turnId: 't-review', accepted: true, disposition: 'started' },
}
const envelope = { sessionId: 's', streamId: 'stream', seq: 1, timestamp: '2026-10-26T00:00:00.000Z', turnId: 't' }

describe('schema and generation', () => {
  test('every method has a validating request and result', () => {
    expect(Object.keys(requests).sort()).toEqual([...AHP_METHODS].sort())
    expect(Object.keys(results).sort()).toEqual([...AHP_METHODS].sort())
    for (const method of AHP_METHODS) {
      expect(validateRequest(method, requests[method])).toBe(true)
      expect(validateResult(method, results[method])).toBe(true)
      expect(AHP_METHOD_DEFINITIONS[method]).toHaveLength(2)
    }
  })
  test('generated types are deterministic and checked from the schema', () => {
    const generated = new URL('../src/generated/types.ts', import.meta.url)
    const before = readFileSync(generated, 'utf8')
    const check = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/generate.ts', import.meta.url)), '--check'])
    const checkDiagnostics = [
      `error: ${check.error ?? 'none'}`,
      `signal: ${check.signal ?? 'none'}`,
      `stdout:\n${check.stdout?.toString() ?? ''}`,
      `stderr:\n${check.stderr?.toString() ?? ''}`,
    ].join('\n')
    expect(check.status, checkDiagnostics).toBe(0)
    expect(readFileSync(generated, 'utf8')).toBe(before)
  })
  test('rejects missing target, empty identifiers, invalid scope and implicit resume', () => {
    expect(validateRequest('turn/steer', { ...base, input: [{ type: 'text', text: 'x' }] })).toBe(false)
    expect(validateRequest('input/submit', { ...requests['input/submit'], turnId: '' })).toBe(false)
    expect(validateRequest('session/revert', { ...requests['session/revert'], scope: 'everything' })).toBe(false)
    expect(validateRequest('session/open', { ...requests['session/open'], mode: 'resume' })).toBe(false)
    expect(validateRequest('session/open', { ...requests['session/open'], mode: 'fork' })).toBe(false)
    expect(() => assertRequest('input/submit', { secret: 'do-not-copy' })).toThrow('Invalid AHP InputSubmitParams')
  })
  test('session-open optional extensions survive validation without becoming required', () => {
    const params = { ...requests['session/open'], futureOptional: { x: true } }
    expect(validateRequest('session/open', params)).toBe(true)
    expect(params.futureOptional).toEqual({ x: true })
  })
})

describe('version and capability compatibility', () => {
  test('negotiates only shared versions and fails before work', () => {
    expect(negotiateVersion([2, 1])).toBe(1)
    expect(() => negotiateVersion([2])).toThrow('No mutually supported')
    try { negotiateVersion([2]) } catch (error) { expect((error as { code: string }).code).toBe('PROTOCOL_VERSION_UNSUPPORTED') }
  })
  test('missing and empty capabilities are unsupported; extensions are explicit', () => {
    expect(supportsCapability({}, 'session.resume')).toBe(false)
    expect(supportsCapability({ session: { fork: [] } }, 'session.fork')).toBe(false)
    expect(supportsCapability({ session: { fork: ['before'] } }, 'session.fork', 'before')).toBe(true)
    expect(supportsCapability({ session: { fork: ['before'] } }, 'session.fork', 'through')).toBe(false)
    const caps = { extensions: [{ name: 'x-example/replay', version: '1' }] }
    expect(supportsExtension(caps, 'x-example/replay', '1')).toBe(true)
    expect(supportsExtension(caps, 'x-example/replay', '2')).toBe(false)
    expect(supportsExtension({}, 'x-example/replay')).toBe(false)
    expect(validateDefinition('Capabilities', { extensions: [{ name: 'unsafe', version: '1' }] })).toBe(false)
  })
})

describe('items and ordered source envelopes', () => {
  const items: Item[] = [
    { id: 'same', type: 'userMessage', content: [{ type: 'text', text: 'input' }, { type: 'file', uri: 'file:///a' }, { type: 'image', url: 'https://example.test/i' }] },
    { id: 'same', type: 'agentMessage', text: 'authoritative', phase: 'final' },
    { id: 'same', type: 'reasoning', summary: 'allowed summary' },
    { id: 'same', type: 'plan', steps: [{ id: 'p', text: 'work', status: 'pending' }] },
    { id: 'same', type: 'toolCall', kind: 'other', title: 'display only', nativeType: 'future', raw: { safe: true } },
    { id: 'same', type: 'subagent', subagentId: 'child', state: 'running' },
    { id: 'same', type: 'review', state: 'entered' }, { id: 'same', type: 'compaction', summary: 'small' },
    { id: 'same', type: 'hook', name: 'pre-tool' }, { id: 'same', type: 'notice', severity: 'warning', text: 'notice' },
  ]
  test('all item variants have validating complete snapshots', () => {
    for (const item of items) expect(validateEvent({ ...envelope, type: 'item/completed', payload: { item } })).toBe(true)
    expect(items).toHaveLength(10)
  })
  test('sequence must be positive and stream identity is explicit', () => {
    expect(validateEvent({ ...envelope, type: 'turn/started', payload: { turnId: 't' } })).toBe(true)
    expect(validateEvent({ ...envelope, seq: 0, type: 'turn/started', payload: { turnId: 't' } })).toBe(false)
    expect(validateEvent({ ...envelope, streamId: '', type: 'turn/started', payload: { turnId: 't' } })).toBe(false)
    expect(itemIdentity('s', 't1', 'same')).not.toBe(itemIdentity('s', 't2', 'same'))
    expect(itemIdentity('s/a', 'b', 'c')).not.toBe(itemIdentity('s', 'a/b', 'c'))
  })
  test('usage never requires fields not supplied by a provider', () => {
    expect(validateDefinition('Usage', { provider: 'fake', scope: 'turn', source: 'native', output: 3 })).toBe(true)
    expect(validateDefinition('Usage', { provider: 'fake', scope: 'turn', source: 'estimated', total: 3 })).toBe(false)
    expect(validateDefinition('Usage', { provider: 'fake', scope: 'turn', source: 'native', input: -1 })).toBe(false)
  })
})

describe('interactions and private payload projection', () => {
  const approval: InteractionRequested = { interactionId: 'i', kind: 'approval', options: [{ id: 'yes', label: 'Allow once' }, { id: 'no', label: 'Deny' }] }
  test('only offered approval option IDs can be selected', () => {
    expect(validateInteractionResponse(approval, { kind: 'approval', optionId: 'yes' })).toBe(true)
    expect(validateInteractionResponse(approval, { kind: 'approval', optionId: 'allowSession' })).toBe(false)
    expect(() => assertInteractionResponse(approval, { kind: 'approval', optionId: 'bad' })).toThrow('Invalid interaction response')
  })
  test('only options that offer feedback accept nonblank approval notes', () => {
    const request: InteractionRequested = {
      ...approval, presentation: 'planReview', options: [approval.options[0]!, { id: 'no', label: 'Keep planning', allowsFeedback: true }],
    }
    expect(validateInteractionResponse(request, { kind: 'approval', optionId: 'no', feedback: 'Revise the tests\nAdd one case.' })).toBe(true)
    expect(validateInteractionResponse(request, { kind: 'approval', optionId: 'no' })).toBe(true)
    expect(validateInteractionResponse(request, { kind: 'approval', optionId: 'no', feedback: '  \n' })).toBe(false)
    expect(validateInteractionResponse(request, { kind: 'approval', optionId: 'yes', feedback: 'Revise the tests' })).toBe(false)
  })
  test('user questions, elicitation schemas and tool responses validate', () => {
    const question: InteractionRequested = { interactionId: 'q', kind: 'userInput', questions: [{ id: 'choice', prompt: 'Choose', options: [{ id: 'a', label: 'A' }] }], schema: { type: 'object', properties: { choice: { type: 'string' } }, required: ['choice'] } }
    expect(validateInteractionResponse(question, { kind: 'userInput', answers: {} })).toBe(false)
    expect(validateInteractionResponse(question, { kind: 'userInput', answers: { choice: 'b' } })).toBe(false)
    expect(validateInteractionResponse(question, { kind: 'userInput', answers: { choice: 'a' } })).toBe(true)
    const form: InteractionRequested = { interactionId: 'f', kind: 'elicitation', mode: 'form', schema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] } }
    expect(validateInteractionResponse(form, { kind: 'elicitation', action: 'accept', content: { count: 'oops' } })).toBe(false)
    expect(validateInteractionResponse(form, { kind: 'elicitation', action: 'decline' })).toBe(true)
    expect(validateInteractionResponse({ ...form, schema: false }, { kind: 'elicitation', action: 'accept', content: { count: 1 } })).toBe(false)
    expect(validateInteractionResponse({ interactionId: 'd', kind: 'dynamicTool', toolName: 'example', arguments: {} }, { kind: 'dynamicTool', content: [{ type: 'text', text: 'result' }] })).toBe(true)
  })
  test('question presence is independent of truthiness and empty option lists allow free answers', () => {
    const request: InteractionRequested = {
      interactionId: 'questions', kind: 'userInput', questions: [
        { id: 'required', prompt: 'Answer', options: [] },
        { id: 'optional', prompt: 'Optional', required: false, options: [{ id: 'a', label: 'A' }] },
      ],
    }
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: {} })).toBe(false)
    for (const answer of [null, false, 0, '', [], {}]) {
      expect(validateInteractionResponse(request, { kind: 'userInput', answers: { required: answer } })).toBe(true)
    }
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { required: 'free', optional: 'other' } })).toBe(false)
  })
  test('user-input notes are checked against the offered question IDs and can satisfy a required question', () => {
    const request: InteractionRequested = {
      kind: 'userInput', interactionId: 'notes', questions: [
        { id: 'q', prompt: 'Choose targets', multiple: true, allowsNotes: true, options: [{ id: 'unit', label: 'Unit' }, { id: 'integration', label: 'Integration' }] },
        { id: 'action', prompt: 'Action', options: [{ id: 'answer', label: 'Answer' }] },
      ],
    }
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { action: 'answer', q: ['unit', 'integration'] }, notes: { q: 'Add a smoke test' } })).toBe(true)
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { action: 'answer' }, notes: { q: 'Mobile' } })).toBe(true)
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { action: 'answer', q: 'unit' }, notes: { action: 'Unexpected note' } })).toBe(false)
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { action: 'answer', q: 'unit' }, notes: { q: ' \n' } })).toBe(false)
  })
  test('offered question IDs constrain every selection while permitting empty selections', () => {
    const request: InteractionRequested = {
      interactionId: 'choices', kind: 'userInput',
      questions: [{ id: 'choice', prompt: 'Choose', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
    }
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { choice: ['a', 'b'] } })).toBe(true)
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { choice: [] } })).toBe(true)
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { choice: ['a', 'other'] } })).toBe(false)
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { choice: ['a', 1] } })).toBe(false)
  })
  test('allowOther accepts non-empty free text alongside offered IDs; multiple:false rejects arrays', () => {
    const options = [{ id: 'o0', label: 'A', description: 'First' }, { id: 'o1', label: 'B' }]
    const single: InteractionRequested = {
      interactionId: 'single', kind: 'userInput',
      questions: [{ id: 'q0', prompt: 'Choose', header: 'Pick', multiple: false, allowOther: true, options }],
    }
    expect(validateInteractionResponse(single, { kind: 'userInput', answers: { q0: 'o1' } })).toBe(true)
    expect(validateInteractionResponse(single, { kind: 'userInput', answers: { q0: 'something else' } })).toBe(true)
    expect(validateInteractionResponse(single, { kind: 'userInput', answers: { q0: '   ' } })).toBe(false)
    expect(validateInteractionResponse(single, { kind: 'userInput', answers: { q0: ['o0'] } })).toBe(false)
    const multi: InteractionRequested = {
      interactionId: 'multi', kind: 'userInput',
      questions: [{ id: 'q0', prompt: 'Choose', multiple: true, allowOther: true, options }],
    }
    expect(validateInteractionResponse(multi, { kind: 'userInput', answers: { q0: ['o0', 'custom'] } })).toBe(true)
    expect(validateInteractionResponse(multi, { kind: 'userInput', answers: { q0: ['o0', ''] } })).toBe(false)
    expect(validateInteractionResponse(multi, { kind: 'userInput', answers: { q0: [1] } })).toBe(false)
    const closed: InteractionRequested = {
      interactionId: 'closed', kind: 'userInput', questions: [{ id: 'q0', prompt: 'Choose', options }],
    }
    expect(validateInteractionResponse(closed, { kind: 'userInput', answers: { q0: 'custom' } })).toBe(false)
  })
  test('required question answers must be own properties', () => {
    const request: InteractionRequested = {
      interactionId: 'questions', kind: 'userInput', questions: [{ id: 'constructor', prompt: 'Answer' }],
    }
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: {} })).toBe(false)
    expect(validateInteractionResponse(request, { kind: 'userInput', answers: { constructor: 'supplied' } })).toBe(true)
  })
  test('question diagnostics include all failing answer paths without submitted values', () => {
    const request: InteractionRequested = {
      interactionId: 'questions', kind: 'userInput', questions: [
        { id: 'missing/~answer', prompt: 'Answer' },
        { id: 'choice', prompt: 'Choose', options: [{ id: 'a', label: 'A' }] },
      ],
      schema: { required: ['missing/~answer'] },
    }
    const response = { kind: 'userInput', answers: { choice: 'private-value' } }
    expect(() => assertInteractionResponse(request, response)).toThrow(expect.objectContaining({
      code: 'INVALID_PARAMS', outcomeUnknown: false,
      issues: [
        { instancePath: '/answers/missing~1~0answer', keyword: 'required', message: 'Supply an answer to this question' },
        { instancePath: '/answers/choice', keyword: 'optionId', message: 'Select only offered option IDs' },
      ],
    }))
  })
  test('resolved unknown is explicit and schema-valid', () => {
    expect(validateEvent({ ...envelope, type: 'interaction/resolved', payload: { interactionId: 'i', outcome: 'unknown' } })).toBe(true)
    expect(validateEvent({ ...envelope, type: 'interaction/resolved', payload: { interactionId: 'i', outcome: 'approvedProbably' } })).toBe(false)
  })
  test('public projection removes private URL and secrets without mutating in-memory original', () => {
    const event: AhpEvent = { ...envelope, type: 'interaction/requested', payload: { interactionId: 'url', kind: 'elicitation', mode: 'url', privatePayload: { url: 'https://auth.test/login?secret=token#fragment', token: 'credential' }, message: 'Open https://auth.test/login?credential=secret#fragment' } }
    const safe = publicEvent(event)
    const wire = JSON.stringify(safe)
    expect(wire).not.toContain('credential')
    expect(wire).not.toContain('?')
    expect(wire).not.toContain('privatePayload"')
    expect(wire).toContain('privatePayloadAvailable')
    expect(event.payload.privatePayload?.token).toBe('credential')
    expect(validateEvent(safe)).toBe(true)
    expect(publicInteraction({ ...approval, privatePayload: { password: 'secret' } }).privatePayload).toBeUndefined()
  })
  test('public interaction schemas preserve constraints and redact annotations', () => {
    const request = {
      interactionId: 'form', kind: 'elicitation', mode: 'form',
      schema: {
        type: 'object',
        properties: {
          password: { $ref: '#/$defs/credentials' },
          link: { const: 'https://example.test/?part=constraint', description: 'See https://example.test/?part=annotation' },
          privatePayload: false,
        },
        required: ['password', 'link'],
        $defs: { credentials: {
          type: 'string', writeOnly: true, default: 'private-default', examples: ['private-example'],
          privatePayload: { token: 'private-schema-token' },
        } },
      },
      privatePayload: { token: 'private-token' },
    } as const satisfies InteractionRequested
    const safe: InteractionRequested = publicEvent({ ...envelope, type: 'interaction/requested', payload: request }).payload
    expect(safe).toEqual(publicInteraction(request))
    expect(safe.schema).toEqual({
      ...request.schema,
      properties: { ...request.schema.properties, link: { ...request.schema.properties.link, description: 'See https://example.test/' } },
      $defs: { credentials: {
        type: 'string', writeOnly: true, default: '[redacted]', examples: ['[redacted]'], privatePayloadAvailable: true,
      } },
    })
    expect(safe.privatePayload).toBeUndefined()
    expect(validateInteractionResponse(safe, { kind: 'elicitation', action: 'accept',
      content: { password: 'answer', link: request.schema.properties.link.const },
    })).toBe(true)
  })
})

describe('JSON-RPC wire', () => {
  test('wire notification method must match full event payload type', () => {
    const message = { jsonrpc: '2.0', method: 'turn/started', params: { ...envelope, type: 'turn/started', payload: { turnId: 't' } } }
    expect(validateDefinition('AhpRpcMessage', message)).toBe(true)
    expect(validateDefinition('AhpRpcMessage', { ...message, method: 'turn/completed' })).toBe(false)
    expect(validateDefinition('AhpRpcMessage', { ...message, id: 1 })).toBe(false)
    expect(validateDefinition('AhpRpcMessage', { ...message, jsonrpc: undefined })).toBe(false)
  })
  test('every JSONL wire fixture message is schema-valid', () => {
    const fixture = readFileSync(new URL('./fixtures/native-lifecycle.jsonl', import.meta.url), 'utf8')
    const lines = fixture.trim().split('\n')
    expect(lines).toHaveLength(11)
    for (const [index, line] of lines.entries()) {
      expect(validateDefinition('AhpRpcMessage', JSON.parse(line)), `fixture line ${index + 1}`).toBe(true)
    }
  })
})


test('public interaction preserves secret classification booleans without exposing secret values', () => {
  const request = {
    interactionId: 'secret-question',
    kind: 'userInput' as const,
    questions: [{ id: 'q', prompt: 'Credential', secret: true, default: 'private-default' }],
    privatePayload: { secret: 'actual-credential' },
  }
  const safe = publicInteraction(request)
  expect(safe.kind === 'userInput' && safe.questions[0]?.secret).toBe(true)
  expect(safe.kind === 'userInput' && safe.questions[0]?.default).toBe('[redacted]')
  expect(validateDefinition('InteractionRequested', safe)).toBe(true)
  expect(JSON.stringify(safe)).not.toContain('actual-credential')
})

test('result assertions, public values and broken schemas fail closed', () => {
  expect(() => assertResult('input/submit', { bad: true })).toThrow('Invalid AHP InputSubmitResult')
  expect(validateJsonSchema({ $ref: '#/definitions/nonexistent' }, {})).toBe(false)
  expect(publicValue({
    token: 'credential',
    nested: [{ apiKey: 'k', url: 'https://x.test/a?token=SECRET', plainUrl: 'https://x.test/b', redirect: 'Open https://x.test/c#private now' }],
  })).toEqual({
    token: '[redacted]',
    nested: [{ apiKey: '[redacted]', url: 'https://x.test/a', plainUrl: 'https://x.test/b', redirect: 'Open https://x.test/c now' }],
  })
})

test('caller schemas compile independently and only synchronous validation is supported', () => {
  const form = { $id: 'https://example.test/form', type: 'object', required: ['count'] }
  expect(validateJsonSchema(form, { count: 1 })).toBe(true)
  expect(validateJsonSchema({ ...form }, { count: 2 })).toBe(true)
  expect(validateJsonSchema({ ...form }, {})).toBe(false)
  const request: InteractionRequested = {
    interactionId: 'async-form', kind: 'elicitation', mode: 'form',
    schema: { ...form, $id: 'https://example.test/async-form', $async: true },
  }
  expect(validateInteractionResponse(request, { kind: 'elicitation', action: 'accept', content: {} })).toBe(false)
  expect(validateInteractionResponse(request, { kind: 'elicitation', action: 'accept', content: { count: 1 } })).toBe(false)
})

test('file-change source material is optional and validates every discriminated variant', () => {
  const item = { id: 'edit', type: 'toolCall', kind: 'fileChange', title: 'File changes' }
  expect(validateDefinition('Item', item)).toBe(true)
  const validTextMaterial = {
    format: 'text',
    scope: 'fragment',
    oldText: '',
    newText: 'new',
    oldStartLine: 1,
  }
  const validFileChange = {
    path: 'index.ts',
    operation: 'modify',
    completeness: 'complete',
    materials: [
      { format: 'unified', patch: '@@ -57 +57 @@\n-old\n+new\n' },
      validTextMaterial,
      { format: 'unavailable', reason: 'binary' },
    ],
  }
  const valid = { ...item, fileChanges: [validFileChange] }
  expect(validateDefinition('Item', valid)).toBe(true)
  // Preserve the compound case: only oldStartLine violates the text material schema.
  const textMaterialWithZeroOldStartLine = {
    ...validTextMaterial,
    oldText: null,
    newText: '',
    oldStartLine: 0,
  }
  const itemWithZeroOldStartLine = {
    ...valid,
    fileChanges: [{ ...validFileChange, materials: [textMaterialWithZeroOldStartLine] }],
  }
  expect(validateDefinition('Item', itemWithZeroOldStartLine)).toBe(false)
  expect(validateDefinition('Item', { ...valid, fileChanges: [{ ...valid.fileChanges[0], materials: [{ format: 'unified', oldText: 'wrong' }] }] })).toBe(false)

  expect(validateDefinition('FileChangeMaterial', { ...validTextMaterial, oldText: null })).toBe(true)
  expect(validateDefinition('FileChangeMaterial', { ...validTextMaterial, newText: '' })).toBe(true)
  expect(validateDefinition('FileChangeMaterial', { ...validTextMaterial, oldStartLine: 0 })).toBe(false)
})


test('session metadata distinguishes absent, changed and cleared titles without requiring a turn', () => {
  const envelope = { sessionId: 's', streamId: 'stream', seq: 1, timestamp: new Date().toISOString() }
  for (const payload of [{}, { title: 'Title' }, { title: null }]) {
    expect(validateEvent({ ...envelope, type: 'session/metadata', payload })).toBe(true)
  }
  expect(validateEvent({ ...envelope, type: 'session/metadata', payload: { title: 123 } })).toBe(false)
})
