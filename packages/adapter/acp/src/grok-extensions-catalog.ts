import { HarnessSdkError } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_SKILLS_EXTENSION = { name: 'x-anureo/grok-skills', version: '1', method: '_x.ai/skills/list' } as const;
export const GROK_WORKFLOWS_EXTENSION = { name: 'x-anureo/grok-workflows', version: '1', method: '_x.ai/workflows/list' } as const;

export const GROK_HOOKS_EXTENSION = { name: 'x-anureo/grok-hooks', version: '1', method: '_x.ai/hooks/list' } as const;
export const GROK_PLUGIN_CATALOG_EXTENSION = { name: 'x-anureo/grok-plugins', version: '1', method: '_x.ai/plugins/list' } as const;
export const GROK_HOOKS_CONTROL_EXTENSION = { name: 'x-anureo/grok-hooks-control', version: '1', method: '_x.ai/hooks/action' } as const;
export const GROK_PLUGIN_CONTROL_EXTENSION = { name: 'x-anureo/grok-plugins-control', version: '1', method: '_x.ai/plugins/action' } as const;

export interface GrokHookDescriptor {
  name: string;
  event: string;
  handlerType: string;
  matcher?: string;
  enabled: boolean;
  pinned: boolean;
}

export interface GrokHooksCatalog {
  hooks: GrokHookDescriptor[];
  projectTrusted: boolean;
}

export interface GrokPluginDescriptor {
  id: string;
  name: string;
  scope: string;
  enabled: boolean;
  trusted: boolean;
  version?: string;
  description?: string;
  skillNames: string[];
  agentNames: string[];
}

export interface GrokExtensionActionReceipt {
  requiresReload: boolean;
  requiresRestart: boolean;
}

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

export function grokHookCatalog(reply: unknown): GrokHooksCatalog {
  const data = value(reply);
  if (!Array.isArray(data.hooks) || typeof data.projectTrusted !== 'boolean') {
    throw new HarnessSdkError('GROK_HOOK_CATALOG_BAD_RESPONSE');
  }
  return {
    projectTrusted: data.projectTrusted,
    hooks: data.hooks.flatMap(raw => {
      const hook = record(raw);
      const name = text(hook.name), event = text(hook.event), handlerType = text(hook.handlerType);
      if (!name || !event || !handlerType || typeof hook.disabled !== 'boolean' || typeof hook.pinned !== 'boolean') return [];
      const matcher = text(hook.matcher);
      return [{ name, event, handlerType, enabled: !hook.disabled, pinned: hook.pinned, ...(matcher ? { matcher } : {}) }];
    }),
  };
}

export function grokPluginCatalog(reply: unknown): GrokPluginDescriptor[] {
  const data = value(reply);
  if (!Array.isArray(data.plugins)) throw new HarnessSdkError('GROK_PLUGIN_CATALOG_BAD_RESPONSE');
  return data.plugins.flatMap(raw => {
    const plugin = record(raw);
    const id = text(plugin.id), name = text(plugin.name), scope = text(plugin.scope);
    if (!id || !name || !scope || typeof plugin.enabled !== 'boolean' || typeof plugin.trusted !== 'boolean') return [];
    const version = text(plugin.version), description = text(plugin.description);
    return [{
      id, name, scope, enabled: plugin.enabled, trusted: plugin.trusted,
      ...(version ? { version } : {}), ...(description ? { description } : {}),
      skillNames: catalogNames(plugin.skillNames),
      agentNames: catalogNames(plugin.agentNames),
    }];
  });
}

function catalogNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
}

export function grokExtensionActionReceipt(reply: unknown): GrokExtensionActionReceipt {
  const data = value(reply);
  if (data.status === 'error') throw new HarnessSdkError('GROK_EXTENSION_ACTION_REFUSED');
  if (data.status !== 'success' || typeof data.requiresReload !== 'boolean' || typeof data.requiresRestart !== 'boolean') {
    throw new HarnessSdkError('GROK_EXTENSION_ACTION_UNCONFIRMED', 'Grok did not confirm the configuration action', false, true);
  }
  return { requiresReload: data.requiresReload, requiresRestart: data.requiresRestart };
}
