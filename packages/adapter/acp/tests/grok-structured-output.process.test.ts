import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createClient } from '@anureo/sdk';
import { createGrokBuildAcpAdapter } from '../src/index';
import { rejectionOf } from './test-helpers';

const fixture = resolve(import.meta.dirname, 'fixtures/grok-acp.mjs');
const sumSchema = { type: 'object', properties: { sum: { type: 'integer' } }, required: ['sum'], additionalProperties: false } as const;
const labelSchema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false } as const;

async function open({ nativeStructuredOutput = true, version = '2.0.15' } = {}) {
  const adapter = createGrokBuildAcpAdapter({ command: process.execPath, nativeStructuredOutput });
  adapter.options.args = [fixture, `--output-version=${version}`];
  const client = await createClient({ adapter, identity: { adapterId: 'grok-build', runtimeConfigId: 'output-fixture' } });
  return { adapter, client };
}

test('Grok uses turn-local native schema metadata for new and resumed sessions', async () => {
  const { adapter, client } = await open();
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    expect(adapter.capabilities.turn?.outputSchema).toBe(true);
    expect(session.capabilities.turn?.outputSchema).toBe(true);
    expect(await (await session.submit({ input: 'sum', outputSchema: sumSchema })).result()).toMatchObject({ status: 'completed', text: '{"sum":42}' });
    expect(await (await session.submit({ input: 'plain' })).result()).toMatchObject({ status: 'completed', text: 'Plain reply' });
    const reference = session.reference;
    await session.close();

    const resumed = await client.sessions.resume(reference);
    expect(await (await resumed.submit({ input: 'label', outputSchema: labelSchema })).result()).toMatchObject({ status: 'completed', text: '{"label":"resumed"}' });
    expect(await (await resumed.submit({ input: 'null', outputSchema: { type: 'null' } })).result()).toMatchObject({ status: 'completed', text: 'null' });
  } finally { await client.dispose(); }
});

test.each([
  { scenario: 'native-error', code: 'STRUCTURED_OUTPUT_INVALID' },
  { scenario: 'schema-mismatch', code: 'STRUCTURED_OUTPUT_INVALID' },
  { scenario: 'missing', code: 'STRUCTURED_OUTPUT_MISSING' },
])('Grok completes $scenario as $code', async ({ scenario, code }) => {
  const { client } = await open();
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    const turn = await session.submit({ input: scenario, outputSchema: sumSchema });
    expect(await turn.result()).toMatchObject({ status: 'failed', error: { code, outcomeUnknown: false } });
  } finally { await client.dispose(); }
});

test('Grok preserves cancellation and reports a hosted provider rejection without consuming the session', async () => {
  const { client } = await open();
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    const turn = await session.submit({ input: 'cancelled', outputSchema: sumSchema });
    expect(await turn.result()).toMatchObject({ status: 'interrupted' });
    const hostedError = await rejectionOf(session.submit({ input: 'hosted', outputSchema: sumSchema }));
    expect(hostedError).toMatchObject({ code: 'CAPABILITY_UNSUPPORTED', outcomeUnknown: false });
    const schemaError = await rejectionOf(session.submit({ input: 'sum', outputSchema: true }));
    expect(schemaError).toMatchObject({ code: 'INVALID_PARAMS' });
    expect(await (await session.submit({ input: 'plain' })).result()).toMatchObject({ status: 'completed', text: 'Plain reply' });
  } finally { await client.dispose(); }
});

test('Grok reports unsupported session instructions so Swarm can retry with prompt instructions', async () => {
  const { client } = await open({ nativeStructuredOutput: false });
  try {
    await expect(client.sessions.create({ cwd: process.cwd(), instructions: 'Be concise.' })).rejects.toMatchObject({
      code: 'CAPABILITY_UNSUPPORTED', outcomeUnknown: false, details: { capability: 'session.instructions' },
    });
    const session = await client.sessions.create({ cwd: process.cwd() });
    expect(session.capabilities.extensions).toContainEqual({ name: 'x-anureo/structured-output-mcp', version: '1' });
  } finally { await client.dispose(); }
});

test.each([
  { nativeStructuredOutput: false, version: '2.0.15' },
  { nativeStructuredOutput: true, version: '2.0.14' },
  { nativeStructuredOutput: true, version: '' },
])('Grok keeps the MCP output bridge when native output is unavailable ($version, opt-in $nativeStructuredOutput)', async options => {
  const { adapter, client } = await open(options);
  try {
    expect(adapter.capabilities.turn?.outputSchema).toBeUndefined();
    const session = await client.sessions.create({ cwd: process.cwd() });
    expect(session.capabilities.extensions).toContainEqual({ name: 'x-anureo/structured-output-mcp', version: '1' });
  } finally { await client.dispose(); }
});
