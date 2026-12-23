import { isAbsolute, relative, resolve, sep } from 'node:path';
import { HarnessSdkError } from '@anureo/sdk';
import { grokTrackedPath } from './grok-hunks';
import { record } from './mapping';

export const GROK_GIT_ROOT = { name: 'x-anureo/grok-git-root', version: '1', method: '_x.ai/git/git_repo_root' } as const;
export const GROK_GIT_STATUS = { name: 'x-anureo/grok-git-status', version: '1', method: '_x.ai/git/status' } as const;
export const GROK_GIT_FILE = { name: 'x-anureo/grok-git-file', version: '1', method: '_x.ai/git/files' } as const;
export const GROK_GIT_DIFF = { name: 'x-anureo/grok-git-diff', version: '1', method: '_x.ai/git/diffs' } as const;
export const GROK_GIT_INFO = { name: 'x-anureo/grok-git-info', version: '1', method: '_x.ai/git/info' } as const;
export const GROK_GIT_BRANCHES = { name: 'x-anureo/grok-git-branches', version: '1', method: '_x.ai/git/branches' } as const;
export const GROK_GIT_HEAD = { name: 'x-anureo/grok-git-head', version: '1', method: '_x.ai/git/current_commit' } as const;

export type GrokGitFileVersion = 'HEAD' | 'working' | 'staged';
export type GrokGitDiffTarget = Extract<GrokGitFileVersion, 'working' | 'staged'>;

export interface GrokGitChange {
  path: string;
  type: string;
  previousPath?: string;
  additions?: number;
  deletions?: number;
}

export interface GrokGitStatus {
  branch?: string;
  commit?: string;
  isWorktree: boolean;
  isRepositoryRoot: boolean;
  staged: GrokGitChange[];
  unstaged: GrokGitChange[];
}

export interface GrokGitBranch {
  name: string;
  current: boolean;
  remote: boolean;
}

export interface GrokGitInfo {
  vcsKind?: string;
  currentBranch?: string;
  defaultBranch?: string;
  commit?: string;
  branches: GrokGitBranch[];
  remotes: string[];
}

export interface GrokGitFile {
  path: string;
  version: GrokGitFileVersion;
  binary: boolean;
  content?: string;
}

export interface GrokGitDiff extends GrokGitChange {
  patch?: string;
  oldText?: string;
  newText?: string;
}

function payload(reply: unknown): unknown {
  const outer = record(reply);
  if (outer.error != null) throw new HarnessSdkError('GROK_GIT_REQUEST_FAILED');
  return 'result' in outer ? outer.result : reply;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && !/[\x00-\x1f]/.test(value) ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function commit(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value) ? value : undefined;
}

export function grokGitRoot(reply: unknown, cwd: string): string {
  const root = string(record(record(payload(reply)).gitRepo).gitRoot);
  if (!root || !isAbsolute(root)) throw new HarnessSdkError('GROK_GIT_REPOSITORY_UNAVAILABLE');
  const normalizedRoot = resolve(root);
  const scope = relative(normalizedRoot, cwd);
  if (scope === '..' || scope.startsWith('..' + sep) || isAbsolute(scope)) throw new HarnessSdkError('GROK_GIT_REPOSITORY_UNAVAILABLE');
  return normalizedRoot;
}

export function isGrokGitWorkspaceFile(path: string): boolean {
  return Boolean(path) && !path.split(/[\\/]/).some(segment => /^\.git[ .]*$/i.test(segment));
}

function change(item: Record<string, unknown>, root: string, cwd: string): GrokGitChange | undefined {
  const raw = string(item.path);
  const type = string(item.type);
  const path = raw ? grokTrackedPath(cwd, resolve(root, raw)) : undefined;
  if (!path || !type) return;
  const old = string(item.oldPath ?? item.previousPath ?? item.fromPath);
  const previousPath = old ? grokTrackedPath(cwd, resolve(root, old)) : undefined;
  const additions = count(item.additions), deletions = count(item.deletions);
  return {
    path, type, ...(previousPath ? { previousPath } : {}),
    ...(additions === undefined ? {} : { additions }), ...(deletions === undefined ? {} : { deletions }),
  };
}

export function grokGitStatus(reply: unknown, root: string, cwd: string): GrokGitStatus {
  const result = record(payload(reply));
  if (typeof result.root !== 'string' || relative(resolve(result.root), root)
      || typeof result.isWorktree !== 'boolean' || !Array.isArray(result.staged) || !Array.isArray(result.unstaged)) {
    throw new HarnessSdkError('GROK_GIT_BAD_RESPONSE');
  }
  const branch = string(result.branch), head = commit(result.commit);
  return {
    ...(branch ? { branch } : {}), ...(head ? { commit: head } : {}), isWorktree: result.isWorktree,
    isRepositoryRoot: relative(root, resolve(cwd)) === '',
    staged: result.staged.flatMap(raw => change(record(raw), root, cwd) ?? []),
    unstaged: result.unstaged.flatMap(raw => change(record(raw), root, cwd) ?? []),
  };
}

export function grokGitInfo(infoReply: unknown, branchReply: unknown, headReply: unknown, root: string): GrokGitInfo {
  const info = record(payload(infoReply)), branchList = record(payload(branchReply));
  if (typeof info.root !== 'string' || relative(resolve(info.root), root)
      || typeof branchList.repoRoot !== 'string' || relative(resolve(branchList.repoRoot), root)
      || !Array.isArray(info.remotes) || !Array.isArray(branchList.branches)) {
    throw new HarnessSdkError('GROK_GIT_BAD_RESPONSE');
  }
  const vcsKind = string(info.vcsKind), currentBranch = string(info.currentBranch), defaultBranch = string(info.defaultBranch);
  const head = commit(payload(headReply));
  const branches = branchList.branches.flatMap(raw => {
    const item = record(raw), name = string(item.name);
    return name && typeof item.current === 'boolean' && typeof item.remote === 'boolean'
      ? [{ name, current: item.current, remote: item.remote }] : [];
  });
  const remotes = info.remotes.flatMap(raw => string(record(raw).name ?? raw) ?? []);
  return {
    ...(vcsKind ? { vcsKind } : {}), ...(currentBranch ? { currentBranch } : {}),
    ...(defaultBranch ? { defaultBranch } : {}), ...(head ? { commit: head } : {}), branches, remotes,
  };
}

export function grokGitFile(reply: unknown, request: { path: string; version: GrokGitFileVersion }, root: string, cwd: string): GrokGitFile {
  const result = record(payload(reply));
  if (!Array.isArray(result.files)) throw new HarnessSdkError('GROK_GIT_BAD_RESPONSE');
  const item = result.files.map(record).find(file => typeof file.path === 'string'
    && grokTrackedPath(cwd, resolve(root, file.path)) === request.path && file.version === request.version);
  if (!item) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
  if (typeof item.isBinary !== 'boolean') throw new HarnessSdkError('GROK_GIT_BAD_RESPONSE');
  return { ...request, binary: item.isBinary, ...(!item.isBinary && typeof item.content === 'string' ? { content: item.content } : {}) };
}

export function grokGitDiff(reply: unknown, path: string, root: string, cwd: string): GrokGitDiff | null {
  const result = record(payload(reply));
  if (!Array.isArray(result.files)) throw new HarnessSdkError('GROK_GIT_BAD_RESPONSE');
  for (const raw of result.files) {
    const item = record(raw), file = change(item, root, cwd);
    if (file?.path !== path) continue;
    if (/^(?:renam|cop)/i.test(file.type) && !file.previousPath) return file;
    return {
      ...file, ...(typeof item.patch === 'string' ? { patch: item.patch } : {}),
      ...(typeof item.oldText === 'string' ? { oldText: item.oldText } : {}),
      ...(typeof item.newText === 'string' ? { newText: item.newText } : {}),
    };
  }
  return null;
}

export const GROK_GIT_WRITES = {
  stage: { name: 'x-anureo/grok-git-stage', version: '1', method: '_x.ai/git/stage' },
  unstage: { name: 'x-anureo/grok-git-unstage', version: '1', method: '_x.ai/git/unstage' },
  stageContent: { name: 'x-anureo/grok-git-stage-content', version: '1', method: '_x.ai/git/stage/content' },
  discard: { name: 'x-anureo/grok-git-discard', version: '1', method: '_x.ai/git/discard' },
} as const;

export type GrokGitFileCommand =
  | { type: 'stage'; file: string }
  | { type: 'unstage'; file: string }
  | { type: 'stageContent'; file: string; content: string }
  | { type: 'discard'; file: string; scope: 'working' | 'staged' | 'both' };

export interface GrokGitFileCommandResult {
  file: string;
  action: GrokGitFileCommand['type'];
  status: GrokGitStatus;
}

const pendingIndexWrites = new Map<string, Promise<void>>();

export async function withGrokGitIndex<T>(root: string, write: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  const pending = (pendingIndexWrites.get(key) ?? Promise.resolve()).then(write);
  const complete = pending.then(() => {}, () => {});
  pendingIndexWrites.set(key, complete);
  try {
    return await pending;
  } finally {
    if (pendingIndexWrites.get(key) === complete) pendingIndexWrites.delete(key);
  }
}

export function grokGitMutationReceipt(reply: unknown, stagedPath?: string): void {
  const result = payload(reply), paths = record(result).paths;
  if (!result || typeof result !== 'object' || Array.isArray(result)
      || stagedPath !== undefined && (!Array.isArray(paths) || paths.length !== 1 || paths[0] !== stagedPath)) {
    throw new HarnessSdkError('GROK_GIT_RESULT_UNCONFIRMED', 'Grok did not confirm the Git operation', false, true);
  }
}

export const GROK_GIT_REPOSITORY_COMMANDS = {
  commit: { name: 'x-anureo/grok-git-commit', version: '1', method: '_x.ai/git/commit' },
  stash: { name: 'x-anureo/grok-git-stash', version: '1', method: '_x.ai/git/stash' },
  checkout: { name: 'x-anureo/grok-git-checkout', version: '1', method: '_x.ai/git/checkout' },
  checkoutCommit: { name: 'x-anureo/grok-git-checkout-commit', version: '1', method: '_x.ai/git/checkout_commit' },
  checkoutSessionHead: { name: 'x-anureo/grok-git-checkout-session-head', version: '1', method: '_x.ai/git/checkout_session_head' },
} as const;

export type GrokGitRepositoryCommand =
  | { type: 'commit'; message: string; amend?: boolean; signoff?: boolean; push?: boolean; sync?: boolean }
  | { type: 'stash'; includeUntracked?: boolean }
  | { type: 'checkout'; branch: string; create?: boolean }
  | { type: 'checkoutCommit'; commit: string; stashIfDirty?: boolean }
  | { type: 'checkoutSessionHead'; stashIfDirty?: boolean };

export interface GrokGitRepositoryCommandResult {
  action: GrokGitRepositoryCommand['type'];
  status: GrokGitStatus;
  previousCommit?: string;
  stashed?: boolean;
  remoteWarning?: boolean;
}

export function grokCommitReceipt(reply: unknown): { sha: string; remoteWarning: boolean } {
  const result = record(payload(reply)), sha = commit(result.commitHash);
  if (!sha) throw new HarnessSdkError('GROK_GIT_RESULT_UNCONFIRMED', 'Grok did not confirm a new Git commit', false, true);
  const warnings = record(reply).warning ?? result.warning;
  return { sha, remoteWarning: typeof warnings === 'string' && warnings.length > 0 };
}

export function grokCheckoutReceipt(reply: unknown): { stashed: boolean } {
  const result = record(reply);
  const entry = 'checked_out' in result ? result : record(payload(reply));
  if (entry.checked_out !== true || typeof entry.stashed !== 'boolean') {
    throw new HarnessSdkError('GROK_GIT_CHECKOUT_UNCONFIRMED', 'Grok could not confirm the checkout', false, true);
  }
  return { stashed: entry.stashed };
}
