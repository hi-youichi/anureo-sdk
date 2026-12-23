import { basename, isAbsolute, relative, resolve } from 'node:path';
import { HarnessSdkError } from '@anureo/sdk';
import { record } from './mapping';

export const GROK_WORKTREE_LIST = { name: 'x-anureo/grok-worktree-list', version: '1', method: '_x.ai/git/worktree/list' } as const;
export const GROK_WORKTREE_SHOW = { name: 'x-anureo/grok-worktree-show', version: '1', method: '_x.ai/git/worktree/show' } as const;
export const GROK_WORKTREE_DB_STATS = { name: 'x-anureo/grok-worktree-db-stats', version: '1', method: '_x.ai/git/worktree/db/stats' } as const;
export const GROK_WORKTREE_DB_PATH = { name: 'x-anureo/grok-worktree-db-path', version: '1', method: '_x.ai/git/worktree/db/path' } as const;
export const GROK_WORKTREE_READERS = [GROK_WORKTREE_LIST, GROK_WORKTREE_SHOW, GROK_WORKTREE_DB_STATS, GROK_WORKTREE_DB_PATH] as const;

export interface GrokNativeWorktree {
  id: string;
  name: string;
  path: string;
  kind: string;
  mode: string;
  status: string;
  gitRef?: string;
  headCommit?: string;
  createdAt?: string;
  hasSession: boolean;
}

export interface GrokWorktreeStoreInfo {
  databasePath: string;
  records: number;
  alive: number;
  dead: number;
  bytes: number;
}

function unwrap(reply: unknown): unknown {
  const outer = record(reply);
  if (outer.error != null) throw new HarnessSdkError('GROK_WORKTREE_REQUEST_FAILED');
  return 'result' in outer ? outer.result : reply;
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && !/[\x00-\x1f]/.test(value) ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function grokWorktreeRepository(reply: unknown, checkout: string): string {
  const info = record(unwrap(reply));
  const root = label(info.mainRoot);
  if (!root || !isAbsolute(root) || typeof info.root !== 'string' || relative(checkout, resolve(info.root))) {
    throw new HarnessSdkError('GROK_WORKTREE_BAD_RESPONSE');
  }
  return resolve(root);
}

function worktree(raw: unknown): GrokNativeWorktree {
  const row = record(raw);
  const id = label(row.id), path = label(row.path), kind = label(row.kind), mode = label(row.creation_mode), status = label(row.status);
  if (!id || !path || !isAbsolute(path) || !kind || !mode || !status) throw new HarnessSdkError('GROK_WORKTREE_BAD_RESPONSE');
  const name = label(record(row.metadata).label) ?? basename(path);
  const gitRef = label(row.git_ref), headCommit = label(row.head_commit);
  const seconds = count(row.created_at), date = seconds === undefined ? undefined : new Date(seconds * 1000);
  return {
    id, name, path, kind, mode, status, hasSession: Boolean(label(row.session_id)),
    ...(gitRef ? { gitRef } : {}), ...(headCommit ? { headCommit } : {}),
    ...(date && Number.isFinite(date.getTime()) ? { createdAt: date.toISOString() } : {}),
  };
}

export function grokNativeWorktrees(reply: unknown, repository: string, linkedCheckouts: string[] = []): GrokNativeWorktree[] {
  const rows = unwrap(reply);
  if (!Array.isArray(rows)) throw new HarnessSdkError('GROK_WORKTREE_BAD_RESPONSE');
  const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  const root = pathKey(repository), linked = new Set(linkedCheckouts.map(pathKey));
  const bySource = new Map<string, unknown[]>();
  for (const row of rows) {
    const source = label(record(row).source_repo);
    if (!source || !isAbsolute(source)) continue;
    const data = record(row), checkout = label(data.path);
    // The native registry deletes source records on removal. A surviving Git fork
    // remains owned when Git still lists it as a linked checkout of this repository.
    const isLinkedFork = data.kind === 'fork' && checkout && isAbsolute(checkout) && linked.has(pathKey(checkout));
    const key = isLinkedFork ? root : pathKey(source), bucket = bySource.get(key);
    if (bucket) bucket.push(row);
    else bySource.set(key, [row]);
  }
  // Grok files a fork under its immediate source checkout. Traverse that registry
  // relationship from the project root so unrelated repositories never enter the result.
  const visited = new Set<string>(), selected = new Set<string>();
  const pending = [root], result: GrokNativeWorktree[] = [];
  for (const source of pending) {
    if (visited.has(source)) continue;
    visited.add(source);
    for (const row of bySource.get(source) ?? []) {
      const item = worktree(row);
      const key = pathKey(item.path);
      if (selected.has(item.id) || key === root) continue;
      selected.add(item.id);
      result.push(item);
      pending.push(key);
    }
  }
  return result;
}

export function grokNativeWorktree(reply: unknown, registered: GrokNativeWorktree): GrokNativeWorktree {
  const item = worktree(unwrap(reply));
  if (item.id !== registered.id || relative(registered.path, item.path)) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
  return item;
}

export function grokWorktreeStore(pathReply: unknown, statsReply: unknown): GrokWorktreeStoreInfo {
  const databasePath = label(record(unwrap(pathReply)).path);
  const stats = record(unwrap(statsReply));
  const records = count(stats.total_records), alive = count(stats.alive_count), dead = count(stats.dead_count), bytes = count(stats.db_file_bytes);
  if (!databasePath || !isAbsolute(databasePath) || records === undefined || alive === undefined || dead === undefined || bytes === undefined) {
    throw new HarnessSdkError('GROK_WORKTREE_BAD_RESPONSE');
  }
  return { databasePath, records, alive, dead, bytes };
}

export const GROK_WORKTREE_WRITES = {
  create: { name: 'x-anureo/grok-worktree-create', version: '1', method: '_x.ai/git/worktree/create' },
  fork: { name: 'x-anureo/grok-worktree-fork', version: '1', method: '_x.ai/git/worktree/create_from_worktree' },
  forkSync: { name: 'x-anureo/grok-worktree-fork-sync', version: '1', method: '_x.ai/git/worktree/create_from_worktree_sync' },
  apply: { name: 'x-anureo/grok-worktree-apply', version: '1', method: '_x.ai/git/worktree/apply' },
  remove: { name: 'x-anureo/grok-worktree-remove', version: '1', method: '_x.ai/git/worktree/remove' },
} as const;

export type GrokNativeWorktreeCommand =
  | { type: 'create'; name?: string; baseRef?: string }
  | { type: 'fork'; worktreeId: string; name?: string; copyMode: 'clean' | 'dirty'; baseRef?: string; background?: boolean }
  | { type: 'apply'; worktreeId: string }
  | { type: 'remove'; worktreeId: string; dryRun?: boolean; force?: boolean };

export type GrokNativeWorktreeCommandResult =
  | { type: 'create'; worktree: GrokNativeWorktree }
  | { type: 'fork'; worktree: GrokNativeWorktree }
  | { type: 'apply'; worktreeId: string; files: string[] }
  | { type: 'remove'; worktreeId: string; removed: boolean; wouldKeep?: boolean; pendingWork?: string };

export function grokWorktreeUnconfirmed(): HarnessSdkError {
  return new HarnessSdkError('GROK_WORKTREE_RESULT_UNCONFIRMED', 'Grok could not confirm the worktree operation', false, true);
}

export function assertGrokWorktreeCreation(reply: unknown, repository: string, path: string, session: string): void {
  const result = record(unwrap(reply));
  if (result.status !== 'creating' && result.status !== 'success') throw grokWorktreeUnconfirmed();
  if (result.sessionId !== session || typeof result.worktreePath !== 'string' || relative(resolve(result.worktreePath), path)
      || typeof result.sourceGitRoot !== 'string' || relative(resolve(result.sourceGitRoot), repository)) {
    throw grokWorktreeUnconfirmed();
  }
}

export function grokWorktreeForkPath(reply: unknown, source: string, id: string, background: boolean): string {
  const result = record(unwrap(reply));
  const path = label(result.worktreePath), sourceRoot = label(result.sourceGitRoot);
  const matches = background ? result.status === 'creating' && result.sessionId === id
    : result.status === 'created' && result.newSessionId === id;
  if (!matches || !path || !isAbsolute(path) || !relative(source, path)
      || !sourceRoot || !isAbsolute(sourceRoot) || relative(source, sourceRoot)) {
    if (!background && result.status === 'exists') throw new HarnessSdkError('GROK_WORKTREE_NAME_CONFLICT');
    throw grokWorktreeUnconfirmed();
  }
  return resolve(path);
}

export function grokWorktreeApplyReceipt(reply: unknown, repository: string): string[] {
  const result = record(unwrap(reply));
  if (result.status === 'conflict' || result.status === 'conflicts') throw new HarnessSdkError('GROK_WORKTREE_APPLY_CONFLICT');
  if (result.status !== 'success' || !Array.isArray(result.files)
      || typeof result.gitRoot !== 'string' || relative(resolve(result.gitRoot), repository)) {
    throw grokWorktreeUnconfirmed();
  }
  return result.files.map(value => {
    const path = label(record(value).path);
    const local = path && relative(repository, resolve(repository, path));
    if (!local || isAbsolute(local) || local === '..' || local.startsWith('../') || local.startsWith('..\\')) {
      throw grokWorktreeUnconfirmed();
    }
    return local.replaceAll('\\', '/');
  });
}

export function grokWorktreeRemovalReceipt(reply: unknown, path: string, dryRun: boolean): {
  removed: boolean; wouldKeep?: boolean; pendingWork?: string;
} {
  const result = record(unwrap(reply));
  if (typeof result.resolvedPath !== 'string' || relative(resolve(result.resolvedPath), path)
      || typeof result.removed !== 'boolean' || (dryRun && result.removed)) {
    throw grokWorktreeUnconfirmed();
  }
  const pendingWork = label(record(result.unsavedWork).state);
  return {
    removed: result.removed,
    ...(typeof result.wouldKeep === 'boolean' ? { wouldKeep: result.wouldKeep } : {}),
    ...(pendingWork ? { pendingWork } : {}),
  };
}
