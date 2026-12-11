// Loads project-scoped fixed Bee profiles from a session workspace.
import { createHash } from 'node:crypto'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { parseBeeProfile, type BeeProfileRegistration } from '@anureo/adapter-swarm'

const directory = path.join('.anureo', 'bees')
const fileName = /^[a-z][a-z0-9-]{0,39}\.yaml$/
const fileLimit = 64 * 1024
const profileLimit = 64

/** A project profile registration whose origin is reported relative to the workspace. */
export type ProjectBeeProfile = BeeProfileRegistration & { source: { scope: 'project'; namespace: string }; sourceFile: string }

/**
 * Read `<cwd>/.anureo/bees/<id>.yaml` as project-scoped fixed Bees. Only regular files directly inside
 * the workspace's own `.anureo/bees` are read (no walking up to a parent repository, no symlinks, no
 * user-level profiles), each bounded in size. A file that cannot be read or validated is skipped and
 * reported through `onSkip` with a safe code, so one bad profile never blocks the session.
 */
export async function loadProjectBeeProfiles(cwd: string, onSkip?: (code: string) => void): Promise<ProjectBeeProfile[]> {
  const root = await realpath(cwd)
  const target = path.join(root, directory)
  try {
    if (await realpath(target) !== target || !(await stat(target)).isDirectory()) return []
  } catch { return [] }
  const entries = (await readdir(target, { withFileTypes: true }))
    .filter(entry => entry.isFile() && fileName.test(entry.name))
    .map(entry => entry.name)
    .sort()
  // The digest distinguishes workspaces in shared stores without exposing the server's absolute path.
  const namespace = createHash('sha256').update(target).digest('hex').slice(0, 32)
  const found: ProjectBeeProfile[] = []
  for (const name of entries.slice(0, profileLimit)) {
    const id = name.slice(0, -'.yaml'.length)
    try {
      const file = path.join(target, name)
      const handle = await open(file, 'r')
      let text: string
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > fileLimit) throw new Error('unreadable')
        text = new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile()).replace(/^﻿/, '')
      } finally { await handle.close() }
      const value: unknown = parseYaml(text, { maxAliasCount: 0 })
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid')
      if ('id' in value && value.id !== id) throw new Error('invalid')
      found.push({
        profile: parseBeeProfile({ ...value, id }),
        source: { scope: 'project', namespace },
        sourceFile: path.posix.join('.anureo', 'bees', name),
      })
    } catch { onSkip?.('SWARM_PROFILE_LOAD_FAILED') }
  }
  return found
}
