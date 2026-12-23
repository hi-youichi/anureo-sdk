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

export async function isLocalGrokTrackedPath(cwd: string, path: string, permitted?: (path: string) => boolean): Promise<boolean> {
  const root = await realpath(cwd);
  let target = resolve(cwd, path);
  // Deleted files can still have pending hunks. Validate the nearest existing parent.
  while (target !== cwd) {
    try {
      const actual = await realpath(target);
      const local = grokTrackedPath(root, actual);
      return local !== undefined && (permitted?.(local) ?? true);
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

export function grokHunkActionReceipt(reply: unknown, expectedCount = 1): void {
  const result = payload(reply);
  if (result.success === false) throw new HarnessSdkError('GROK_HUNK_ACTION_REFUSED');
  if (result.success !== true || result.affectedCount !== expectedCount) {
    throw new HarnessSdkError('GROK_HUNK_ACTION_UNCONFIRMED', 'Grok did not confirm the requested change review', false, true);
  }
}

export const GROK_HUNK_SUMMARY = { name: 'x-anureo/grok-hunk-summary', version: '1', method: '_x.ai/hunk-tracker/get-summary' } as const;
export const GROK_HUNK_CONTENTS = { name: 'x-anureo/grok-hunk-contents', version: '1', method: '_x.ai/hunk-tracker/get-all-file-contents' } as const;
export const GROK_HUNK_BULK_ACTIONS = {
  file: { name: 'x-anureo/grok-hunk-file-action', version: '1', method: '_x.ai/hunk-tracker/file-action' },
  turn: { name: 'x-anureo/grok-hunk-turn-action', version: '1', method: '_x.ai/hunk-tracker/turn-action' },
  all: { name: 'x-anureo/grok-hunk-all-action', version: '1', method: '_x.ai/hunk-tracker/all-action' },
} as const;

export type GrokHunkSelection = { type: 'file'; file: string } | { type: 'turn'; promptIndex: number } | { type: 'all' };

export interface GrokTrackedSummary {
  pendingHunks: number;
  filesModified: number;
  acceptedHunks: number;
  rejectedHunks: number;
  turns: { promptIndex: number; hunkIds: string[]; files: string[] }[];
  allHunkIds?: string[];
}

const contentStatuses = ['full', 'missing', 'binary', 'tooLarge', 'lfsPointer', 'symlink'] as const;

export interface GrokTrackedContent {
  status: typeof contentStatuses[number] | 'unavailable';
  byteLength?: number;
  content?: string;
}

export interface GrokTrackedFileContents {
  path: string;
  baseline: GrokTrackedContent;
  current: GrokTrackedContent;
}

export function grokHunkSelection(reply: unknown, cwd: string, selection: GrokHunkSelection) {
  const { hunks } = payload(reply);
  if (!Array.isArray(hunks)) throw new HarnessSdkError('GROK_HUNK_CATALOG_BAD_RESPONSE');
  return hunks.map(raw => {
    const hunk = record(raw);
    if (typeof hunk.id !== 'string' || !hunk.id || typeof hunk.path !== 'string') {
      throw new HarnessSdkError('GROK_HUNK_CATALOG_BAD_RESPONSE');
    }
    const source = record(hunk.source);
    const promptIndex = source.type === 'agentEdit' ? count(source.prompt_index) : undefined;
    return { id: hunk.id, path: grokTrackedPath(cwd, hunk.path), promptIndex };
  }).filter(hunk => selection.type === 'all'
    || (selection.type === 'turn' ? hunk.promptIndex === selection.promptIndex : hunk.path === selection.file));
}

export function grokTrackedSummary(reply: unknown, cwd: string): GrokTrackedSummary {
  const result = payload(reply);
  const stats = record(result.stats);
  const pendingHunks = count(result.pendingHunks), filesModified = count(result.filesModified);
  const acceptedHunks = count(stats.acceptedHunks), rejectedHunks = count(stats.rejectedHunks);
  if (pendingHunks === undefined || filesModified === undefined || acceptedHunks === undefined
      || rejectedHunks === undefined || !Array.isArray(result.turns)) {
    throw new HarnessSdkError('GROK_HUNK_CATALOG_BAD_RESPONSE');
  }
  const turns = result.turns.flatMap(raw => {
    const turn = record(raw), promptIndex = count(turn.promptIndex);
    const hunks = grokHunkSelection({ hunks: turn.pendingHunks }, cwd, { type: 'all' });
    if (promptIndex === undefined || !hunks.length || hunks.some(hunk => !hunk.path || hunk.promptIndex !== promptIndex)) return [];
    return [{ promptIndex, hunkIds: hunks.map(hunk => hunk.id), files: [...new Set(hunks.flatMap(hunk => hunk.path ?? []))] }];
  });
  return { pendingHunks, filesModified, acceptedHunks, rejectedHunks, turns };
}

function grokTrackedContent(raw: unknown): GrokTrackedContent {
  const row = record(raw);
  const byteLength = count(row.byteLen);
  const nativeStatus = contentStatuses.find(status => status === row.status);
  const status = nativeStatus === 'full' && typeof row.content !== 'string' ? 'unavailable' : nativeStatus ?? 'unavailable';
  return { status, ...(byteLength === undefined ? {} : { byteLength }), ...(status === 'full' ? { content: row.content as string } : {}) };
}

export function grokTrackedContents(reply: unknown, cwd: string, files: ReadonlySet<string>): GrokTrackedFileContents[] {
  const result = payload(reply);
  if (!Array.isArray(result.files)) throw new HarnessSdkError('GROK_HUNK_CATALOG_BAD_RESPONSE');
  return result.files.flatMap(raw => {
    const entry = record(raw);
    const path = typeof entry.path === 'string' ? grokTrackedPath(cwd, entry.path) : undefined;
    return path && files.has(path) ? [{ path, baseline: grokTrackedContent(entry.baseline), current: grokTrackedContent(entry.current) }] : [];
  });
}
