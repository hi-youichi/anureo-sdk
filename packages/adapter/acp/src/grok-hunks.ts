import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { HarnessSdkError } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_HUNK_FILES = { name: 'x-anureo/grok-hunk-files', version: '1', method: '_x.ai/hunk-tracker/get-files' } as const;
export const GROK_HUNKS = { name: 'x-anureo/grok-hunks', version: '1', method: '_x.ai/hunk-tracker/get-hunks' } as const;
export const GROK_HUNK_ACTION = { name: 'x-anureo/grok-hunk-action', version: '1', method: '_x.ai/hunk-tracker/hunk-action' } as const;

export type GrokHunkTrackingMode = 'agent_only' | 'all_dirty';

export interface GrokTrackedFile {
  path: string;
  agent: boolean;
  staged: boolean;
  hunks: number;
  additions: number;
  deletions: number;
}

export interface GrokTrackedHunk {
  id: string;
  path: string;
  patch: string;
}

export function grokTrackedPath(cwd: string, candidate: string): string | undefined {
  if (!candidate.trim() || /[\x00-\x1f]/.test(candidate)) return;
  const local = relative(cwd, resolve(cwd, candidate));
  if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return;
  return local.split(sep).join('/');
}

export async function isLocalGrokTrackedPath(cwd: string, path: string): Promise<boolean> {
  const root = await realpath(cwd);
  let target = resolve(cwd, path);
  // Deleted files can still have pending hunks. Validate the nearest existing parent.
  while (target !== cwd) {
    try {
      const actual = await realpath(target);
      return Boolean(grokTrackedPath(root, actual));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const entry = await lstat(target).catch(cause => {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      });
      if (entry?.isSymbolicLink()) return false;
      target = dirname(target);
    }
  }
  return true;
}

function payload(reply: unknown): Record<string, unknown> {
  const outer = record(reply);
  return record(outer.result ?? outer);
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function grokTrackedFiles(reply: unknown, cwd: string): GrokTrackedFile[] {
  const { files } = payload(reply);
  if (!Array.isArray(files)) throw new HarnessSdkError('GROK_HUNK_CATALOG_BAD_RESPONSE');
  return files.flatMap(raw => {
    const item = record(raw);
    const path = typeof item.path === 'string' ? grokTrackedPath(cwd, item.path) : undefined;
    const hunks = count(item.hunkCount), additions = count(item.additions), deletions = count(item.deletions);
    if (!path) return [];
    if (hunks === undefined || additions === undefined || deletions === undefined
        || typeof item.isAgentFile !== 'boolean' || typeof item.staged !== 'boolean') {
      throw new HarnessSdkError('GROK_HUNK_CATALOG_BAD_RESPONSE');
    }
    return [{ path, hunks, additions, deletions, agent: item.isAgentFile, staged: item.staged }];
  });
}

export function grokTrackedHunks(reply: unknown, cwd: string, expectedPath: string): GrokTrackedHunk[] {
  const { hunks } = payload(reply);
  if (!Array.isArray(hunks)) throw new HarnessSdkError('GROK_HUNK_CATALOG_BAD_RESPONSE');
  return hunks.flatMap(raw => {
    const item = record(raw);
    const path = typeof item.path === 'string' ? grokTrackedPath(cwd, item.path) : undefined;
    if (path !== expectedPath) return [];
    if (typeof item.id !== 'string' || !item.id || typeof item.patch !== 'string') {
      throw new HarnessSdkError('GROK_HUNK_CATALOG_BAD_RESPONSE');
    }
    return [{ id: item.id, path, patch: item.patch }];
  });
}

export function grokHunkActionReceipt(reply: unknown): void {
  const result = payload(reply);
  if (result.success === false) throw new HarnessSdkError('GROK_HUNK_ACTION_REFUSED');
  if (result.success !== true || result.affectedCount !== 1) {
    throw new HarnessSdkError('GROK_HUNK_ACTION_UNCONFIRMED', 'Grok did not confirm the requested change review', false, true);
  }
}
