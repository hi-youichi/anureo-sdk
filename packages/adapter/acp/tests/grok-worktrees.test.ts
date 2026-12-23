import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { grokNativeWorktrees } from '../src/grok-worktrees';

test('keeps nested forks scoped to the source repo and retains Git-linked forks after source removal', () => {
  const repository = resolve('project', 'repo');
  const checkout = resolve('project', 'checkout');
  const fixture = (id: string, source: string, path: string, kind = 'fork') => ({
    id, source_repo: source, path, kind, creation_mode: 'git', status: 'alive',
  });
  const parent = fixture('parent', repository, checkout, 'session');
  const fork = fixture('fork', checkout, resolve('grok', 'fork'));
  const forkAgain = fixture('nested', fork.path, resolve('grok', 'nested'));
  const other = fixture('unrelated', resolve('other', 'repo'), resolve('grok', 'unrelated'));

  expect(grokNativeWorktrees({ result: [other, forkAgain, fork, parent] }, repository).map(row => row.id))
    .toEqual(['parent', 'fork', 'nested']);
  expect(grokNativeWorktrees({ result: [other, forkAgain, fork] }, repository, [fork.path, forkAgain.path]).map(row => row.id).sort())
    .toEqual(['fork', 'nested']);
  expect(grokNativeWorktrees({ result: [other, forkAgain, fork] }, repository)).toEqual([]);
});
