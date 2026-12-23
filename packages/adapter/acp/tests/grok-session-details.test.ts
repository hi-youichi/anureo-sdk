import { expect, test } from 'bun:test';
import { grokCommandCatalog, grokSessionInfo } from '../src/grok-session-details';

test('the Grok command catalog preserves hints and scope while omitting paths and duplicate names', () => {
  expect(grokCommandCatalog({ commands: [
    { name: 'context', description: 'Show context', input: null },
    {
      name: 'Review:diff', description: 'Review changes', input: { hint: 'revision' },
      _meta: { scope: 'user', displayName: 'Review a diff', path: '/private/SKILL.md' },
    },
    { name: 'review:DIFF', description: 'Duplicate' },
    { name: 'bad/name', description: 'Bad token' },
  ], tools: ['read_file', 'read_file'] })).toEqual({
    commands: [
      { name: 'context', description: 'Show context', kind: 'command' },
      { name: 'Review:diff', description: 'Review changes', argumentHint: 'revision', displayName: 'Review a diff', kind: 'skill', source: 'user' },
    ],
    tools: ['read_file'],
  });
});

test('Grok session info requires the bound native identity and exposes held input counts', () => {
  const response = { result: {
    sessionId: 'native', cwd: '/private', model: 'fixture', modelFingerprint: 'hidden', showModelFingerprint: false,
    heldPrompts: { state: 'reported', queued: [{ prompt: 'private' }], received: [] },
    context: { used: 136, total: 128_000, usageCategories: [{ label: 'Skills', tokens: 18, detail: '19 skills' }] },
  } };
  expect(grokSessionInfo(response, 'native')).toEqual({
    model: 'fixture', heldPrompts: { queued: 1, received: 0 },
    context: { used: 136, total: 128_000, usageCategories: [{ label: 'Skills', tokens: 18, detail: '19 skills' }] },
  });
  expect(() => grokSessionInfo(response, 'another')).toThrow(expect.objectContaining({ code: 'GROK_SESSION_INFO_BAD_RESPONSE' }));
});
