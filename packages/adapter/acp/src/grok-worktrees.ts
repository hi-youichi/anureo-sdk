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

function worktree(raw: unknown, repository: string): GrokNativeWorktree | undefined {
  const row = record(raw), source = label(row.source_repo);
  if (!source || !isAbsolute(source) || relative(repository, resolve(source))) return;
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

export function grokNativeWorktrees(reply: unknown, repository: string): GrokNativeWorktree[] {
  const rows = unwrap(reply);
  if (!Array.isArray(rows)) throw new HarnessSdkError('GROK_WORKTREE_BAD_RESPONSE');
  return rows.flatMap(row => worktree(row, repository) ?? []);
}

export function grokNativeWorktree(reply: unknown, repository: string, expectedId: string): GrokNativeWorktree {
  const item = worktree(unwrap(reply), repository);
  if (!item || item.id !== expectedId) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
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
