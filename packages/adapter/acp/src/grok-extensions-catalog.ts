import { HarnessSdkError } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_SKILLS_EXTENSION = { name: 'x-anureo/grok-skills', version: '1', method: '_x.ai/skills/list' } as const;
export const GROK_WORKFLOWS_EXTENSION = { name: 'x-anureo/grok-workflows', version: '1', method: '_x.ai/workflows/list' } as const;

export interface GrokSkillDescriptor {
  name: string;
  description: string;
  scope: string;
  argumentHint?: string;
  enabled: boolean;
  userInvocable?: boolean;
  modelInvocable?: boolean;
}

export interface GrokWorkflowDescriptor {
  name: string;
  description: string;
  source: string;
  whenToUse?: string;
}

function value(reply: unknown): Record<string, unknown> {
  const outer = record(reply);
  return Object.hasOwn(outer, 'result') ? record(outer.result) : outer;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function grokSkills(reply: unknown): GrokSkillDescriptor[] {
  const data = value(reply);
  if (!Array.isArray(data.skills)) throw new HarnessSdkError('GROK_SKILL_CATALOG_BAD_RESPONSE');
  return data.skills.flatMap(raw => {
    const info = record(raw);
    const name = text(info.name), scope = text(info.scope);
    if (!name || !scope || typeof info.enabled !== 'boolean') return [];
    const hint = text(info.argument_hint ?? info.argumentHint);
    const userInvocable = info.user_invocable ?? info.userInvocable;
    const disableModelInvocation = info.disable_model_invocation ?? info.disableModelInvocation;
    return [{
      name, scope, description: text(info.description) ?? '', enabled: info.enabled,
      ...(hint ? { argumentHint: hint } : {}),
      ...(typeof userInvocable === 'boolean' ? { userInvocable: info.enabled && userInvocable } : {}),
      ...(typeof disableModelInvocation === 'boolean' ? { modelInvocable: info.enabled && !disableModelInvocation } : {}),
    }];
  });
}

export function grokWorkflows(reply: unknown): GrokWorkflowDescriptor[] {
  const data = value(reply);
  if (!Array.isArray(data.workflows)) throw new HarnessSdkError('GROK_WORKFLOW_CATALOG_BAD_RESPONSE');
  return data.workflows.flatMap(raw => {
    const info = record(raw);
    const name = text(info.name), source = text(info.source), whenToUse = text(info.when_to_use ?? info.whenToUse);
    return name && source ? [{ name, source, description: text(info.description) ?? '', ...(whenToUse ? { whenToUse } : {}) }] : [];
  });
}
