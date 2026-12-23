import { expect, test } from 'bun:test';
import { grokSessionUsage } from '../src/grok-usage';

const tokenCounts = { inputTokens: 125, outputTokens: 11, totalTokens: 136, cachedReadTokens: 23 };

test('Grok usage preserves complete costs and removes partial costs from totals and model rows', () => {
  const input = {
    ...tokenCounts, costUsdTicks: 2_500_000, numTurns: 1,
    modelUsage: { build: { ...tokenCounts, costUsdTicks: 2_500_000 } },
  };
  const complete = grokSessionUsage({ usage: input });
  expect(complete).toMatchObject({ ...tokenCounts, costUsdTicks: 2_500_000, numTurns: 1 });
  expect(complete.models).toEqual([{ modelId: 'build', ...tokenCounts, costUsdTicks: 2_500_000, costIsPartial: false }]);

  for (const flag of ['costIsPartial', 'usageIsIncomplete']) {
    const partial = grokSessionUsage({ usage: { ...input, [flag]: true } });
    expect(partial).toHaveProperty(flag, true);
    expect(partial).not.toHaveProperty('costUsdTicks');
    expect(partial.models[0]).not.toHaveProperty('costUsdTicks');
  }
});

test('Grok usage rejects a missing native result without producing zero totals', () => {
  expect(() => grokSessionUsage({})).toThrow(expect.objectContaining({ code: 'GROK_USAGE_BAD_RESPONSE' }));
});
