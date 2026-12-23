import { isAbsolute, relative } from 'node:path';
import { HarnessSdkError } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_COMMANDS_EXTENSION = { name: 'x-anureo/grok-commands', version: '1', method: '_x.ai/commands/list' } as const;
export const GROK_SESSION_INFO_EXTENSION = { name: 'x-anureo/grok-session-info', version: '1', method: '_x.ai/session/info' } as const;
export const GROK_WORKSPACE_SESSIONS = { name: 'x-anureo/grok-workspace-sessions', version: '1', method: '_x.ai/session/list' } as const;
export const GROK_WORKSPACE_SESSION_SEARCH = { name: 'x-anureo/grok-workspace-session-search', version: '1', method: '_x.ai/session/search' } as const;
export const GROK_WORKSPACE_SESSION_FIND = { name: 'x-anureo/grok-workspace-session-find', version: '1', method: '_x.ai/session/find' } as const;
export const GROK_SESSION_READERS = [GROK_COMMANDS_EXTENSION, GROK_SESSION_INFO_EXTENSION, GROK_WORKSPACE_SESSIONS, GROK_WORKSPACE_SESSION_SEARCH, GROK_WORKSPACE_SESSION_FIND] as const;

export interface GrokWorkspaceSession {
  nativeSessionId: string;
  title?: string;
  updatedAt?: string;
  model?: string;
}

export interface GrokWorkspaceSessionPage {
  sessions: GrokWorkspaceSession[];
  nextCursor?: string;
}

export interface GrokWorkspaceSessionSearchPage {
  sessions: GrokWorkspaceSession[];
  nextOffset?: number;
  bootstrapping: boolean;
}

export interface GrokCommand {
  name: string;
  description: string;
  argumentHint?: string;
  displayName?: string;
  kind: 'command' | 'skill' | 'workflow';
  source?: string;
}

export interface GrokCommandCatalog {
  commands: GrokCommand[];
  tools?: string[];
}

export interface GrokSessionInfo {
  agentName?: string;
  model?: string;
  modelDisplayName?: string;
  resolvedModelId?: string;
  modelFingerprint?: string;
  apiBackend?: string;
  turns?: number;
  turnIndex?: number;
  heldPrompts?: { queued: number; received: number };
  context?: GrokSessionContext;
}

export interface GrokSessionContext {
  used: number;
  total: number;
  freeTokens?: number;
  systemPromptTokens?: number;
  toolDefinitionsCount?: number;
  toolDefinitionsTokens?: number;
  compactionCount?: number;
  turnCount?: number;
  toolCallCount?: number;
  messageCount?: number;
  messageTokens?: number;
  usagePct?: number;
  autoCompactThresholdPercent?: number;
  usageCategories?: Array<{ label: string; tokens: number; detail?: string }>;
}

function payload(reply: unknown): Record<string, unknown> {
  const outer = record(reply);
  return Object.hasOwn(outer, 'result') ? record(outer.result) : outer;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function workspaceSessions(entries: unknown, cwd: string): GrokWorkspaceSession[] {
  if (!Array.isArray(entries)) throw new HarnessSdkError('GROK_SESSION_CATALOG_BAD_RESPONSE');
  const sessions = new Map<string, GrokWorkspaceSession>();
  for (const raw of entries) {
    const entry = record(raw);
    const nativeSessionId = text(entry.sessionId), sessionCwd = text(entry.cwd);
    if (!nativeSessionId || !sessionCwd || !isAbsolute(sessionCwd) || relative(cwd, sessionCwd) !== '' || sessions.has(nativeSessionId)) continue;
    const title = text(entry.title) ?? text(entry.summary);
    const updatedAt = text(entry.updatedAt), model = text(entry.modelId);
    sessions.set(nativeSessionId, {
      nativeSessionId, ...(title ? { title: Array.from(title).slice(0, 300).join('') } : {}),
      ...(updatedAt ? { updatedAt } : {}), ...(model ? { model } : {}),
    });
  }
  return [...sessions.values()];
}

export function grokWorkspaceSessionPage(reply: unknown, cwd: string): GrokWorkspaceSessionPage {
  const data = payload(reply);
  const nextCursor = text(data.nextCursor);
  return { sessions: workspaceSessions(data.sessions, cwd), ...(nextCursor ? { nextCursor } : {}) };
}

export function grokWorkspaceSessionSearchPage(reply: unknown, cwd: string, offset: number): GrokWorkspaceSessionSearchPage {
  const data = payload(reply);
  const next = count(data.nextOffset);
  const nextOffset = next !== undefined && next > offset && next <= 1_000 ? next : undefined;
  return { sessions: workspaceSessions(data.results, cwd), ...(nextOffset === undefined ? {} : { nextOffset }), bootstrapping: data.bootstrapping === true };
}

export function grokWorkspaceSessionMatch(reply: unknown, cwd: string, nativeId: string): GrokWorkspaceSession {
  const [session] = workspaceSessions([payload(reply).session], cwd);
  if (!session || session.nativeSessionId !== nativeId) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
  return session;
}

export function grokCommandCatalog(reply: unknown): GrokCommandCatalog {
  const data = payload(reply);
  if (!Array.isArray(data.commands)) throw new HarnessSdkError('GROK_COMMAND_CATALOG_BAD_RESPONSE');
  const seen = new Set<string>();
  const commands: GrokCommand[] = [];
  for (const raw of data.commands) {
    const entry = record(raw);
    const name = text(entry.name);
    if (!name || /[\s/\\\p{C}]/u.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const metadata = record(entry._meta);
    const workflow = text(metadata.workflowSource);
    const skill = text(metadata.scope);
    const source = workflow ?? skill;
    const argumentHint = text(record(entry.input).hint);
    const displayName = text(metadata.displayName);
    commands.push({
      name, description: text(entry.description) ?? '',
      kind: workflow ? 'workflow' : skill ? 'skill' : 'command',
      ...(source ? { source } : {}), ...(argumentHint ? { argumentHint } : {}), ...(displayName ? { displayName } : {}),
    });
  }
  const tools = Array.isArray(data.tools) ? [...new Set(data.tools.flatMap(value => text(value) ?? []))] : undefined;
  return { commands, ...(tools ? { tools } : {}) };
}

function grokContext(raw: unknown): GrokSessionContext | undefined {
  const value = record(raw);
  const used = count(value.used), total = count(value.total);
  if (used === undefined || total === undefined) return undefined;
  const context: GrokSessionContext = { used, total };
  for (const key of ['freeTokens', 'systemPromptTokens', 'toolDefinitionsCount', 'toolDefinitionsTokens', 'compactionCount',
    'turnCount', 'toolCallCount', 'messageCount', 'messageTokens'] as const) {
    const amount = count(value[key]);
    if (amount !== undefined) context[key] = amount;
  }
  for (const key of ['usagePct', 'autoCompactThresholdPercent'] as const) {
    const amount = value[key];
    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) context[key] = amount;
  }
  if (Array.isArray(value.usageCategories)) context.usageCategories = value.usageCategories.flatMap(rawCategory => {
    const category = record(rawCategory);
    const label = text(category.label), tokens = count(category.tokens), detail = text(category.detail);
    return label && tokens !== undefined ? [{ label, tokens, ...(detail ? { detail } : {}) }] : [];
  });
  return context;
}

export function grokSessionInfo(reply: unknown, nativeSessionId: string): GrokSessionInfo {
  const data = payload(reply);
  if (data.sessionId !== nativeSessionId) throw new HarnessSdkError('GROK_SESSION_INFO_BAD_RESPONSE');
  const info: GrokSessionInfo = {};
  for (const key of ['agentName', 'model', 'modelDisplayName', 'resolvedModelId', 'apiBackend'] as const) {
    const value = text(data[key]);
    if (value) info[key] = value;
  }
  const fingerprint = data.showModelFingerprint === true ? text(data.modelFingerprint) : undefined;
  if (fingerprint) info.modelFingerprint = fingerprint;
  for (const key of ['turns', 'turnIndex'] as const) {
    const value = count(data[key]);
    if (value !== undefined) info[key] = value;
  }
  const held = record(data.heldPrompts);
  if (held.state === 'reported' && Array.isArray(held.queued) && Array.isArray(held.received)) {
    info.heldPrompts = { queued: held.queued.length, received: held.received.length };
  }
  const context = grokContext(data.context);
  if (context) info.context = context;
  return info;
}
