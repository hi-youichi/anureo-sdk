import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createClient } from '@anureo/sdk';
import { createGrokBuildAcpAdapter } from '../src/index';

const fixture = resolve(import.meta.dirname, 'fixtures/grok-acp.mjs');

test.each(['answer', 'chat_about_this', 'skip_interview'])('Grok round-trips questions and plan approval (%s)', async action => {
  const feedback = 'Include the recovery case.\nVerify the output.';
  const adapter = createGrokBuildAcpAdapter({ command: process.execPath, requestTimeoutMs: 3_000 });
  adapter.options.args = [fixture, '--vendor-interactions'];
  const client = await createClient({
    adapter, identity: { adapterId: 'grok-build', runtimeConfigId: 'interaction-fixture' },
    interactions: {
      userInput(request) {
        expect(request.itemId).toBe('ask');
        expect(request.questions[1]).toMatchObject({ id: 'question-0', prompt: 'Which targets?', multiple: true, allowsNotes: true, required: false });
        expect(request.questions[2]?.options?.[0]).toMatchObject({ description: 'Compact layout', preview: 'Three items per row' });
        if (action === 'skip_interview') return { kind: 'userInput', answers: { action } };
        return {
          kind: 'userInput',
          answers: { action, 'question-0': ['option-0', 'option-1'], 'question-1': 'option-0' },
          notes: { 'question-0': 'Add a smoke test', 'question-1': 'Use small cards', 'question-2': 'Mobile' },
        };
      },
      approval(request) {
        expect(request.itemId).toBe('plan');
        expect(request.input).toEqual({ plan: '# Run the selected tests' });
        expect(request.presentation).toBe('planReview');
        expect(request.options.map(option => option.id)).toEqual(['approved', 'cancelled', 'abandoned']);
        expect(request.options.find(option => option.id === 'cancelled')?.allowsFeedback).toBe(true);
        if (action === 'skip_interview') return { kind: 'approval', optionId: 'cancelled', feedback };
        return { kind: 'approval', optionId: 'approved' };
      },
    },
  });
  try {
    const session = await client.sessions.create({ cwd: process.cwd() });
    expect(session.capabilities.interactions).toContain('userInput');
    const turn = await session.submit({ input: 'start' });
    const result = await turn.result({ timeoutMs: 5_000 });
    expect(result.status).toBe('completed');
    expect(result.text).toContain(`interactions:${JSON.stringify({
      asked: action === 'answer'
        ? {
          outcome: 'accepted',
          answers: { 'Which targets?': ['Unit', 'Integration'], 'Which layout?': ['Grid'], 'Which platform?': ['Other'] },
          annotations: {
            'Which targets?': { notes: 'Add a smoke test' },
            'Which layout?': { preview: 'Three items per row', notes: 'Use small cards' },
            'Which platform?': { notes: 'Mobile' },
          },
        }
        : { outcome: action, partial_answers: action === 'chat_about_this'
          ? { 'Which targets?': 'Unit, Integration', 'Which layout?': 'Grid', 'Which platform?': 'Other' }
          : {} },
      review: action === 'skip_interview' ? { outcome: 'cancelled', feedback } : { outcome: 'approved' },
    })}`);
  } finally { await client.dispose(); }
});
