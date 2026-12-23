import { HarnessSdkError } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_USAGE_EXTENSION = { name: 'x-anureo/grok-session-usage', version: '1' } as const;

export interface GrokUsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  modelCalls?: number;
  apiDurationMs?: number;
  /** xAI reports cost in units of 1/10,000,000,000 USD. */
  costUsdTicks?: number;
  costIsPartial: boolean;
}

export interface GrokSessionUsage extends GrokUsageTotals {
  numTurns?: number;
  usageIsIncomplete: boolean;
  models: Array<GrokUsageTotals & { modelId: string }>;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function totals(source: Record<string, unknown>, omitCost: boolean): GrokUsageTotals | undefined {
  const inputTokens = count(source.inputTokens);
  const outputTokens = count(source.outputTokens);
  const totalTokens = count(source.totalTokens);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return undefined;
  const costIsPartial = source.costIsPartial === true;
  const result: GrokUsageTotals = { inputTokens, outputTokens, totalTokens, costIsPartial };
  for (const key of ['cachedReadTokens', 'cacheCreationTokens', 'reasoningTokens', 'modelCalls', 'apiDurationMs'] as const) {
    const value = count(source[key]);
    if (value !== undefined) result[key] = value;
  }
  const ticks = count(source.costUsdTicks);
  if (!omitCost && !costIsPartial && ticks !== undefined) result.costUsdTicks = ticks;
  return result;
}

export function grokSessionUsage(response: unknown): GrokSessionUsage {
  const root = record(response);
  const usage = record(root.usage ?? record(root.result).usage);
  const usageIsIncomplete = usage.usageIsIncomplete === true;
  const result = totals(usage, usageIsIncomplete);
  if (!result) throw new HarnessSdkError('GROK_USAGE_BAD_RESPONSE');
  const models = Object.entries(record(usage.modelUsage)).flatMap(([modelId, raw]) => {
    const model = totals(record(raw), usageIsIncomplete || result.costIsPartial);
    return model && modelId ? [{ modelId, ...model }] : [];
  });
  const numTurns = count(usage.numTurns);
  return { ...result, usageIsIncomplete, models, ...(numTurns !== undefined ? { numTurns } : {}) };
}
