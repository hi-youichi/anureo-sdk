// Loads project-scoped fixed Bee profiles from a session workspace.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { parseBeeProfile, type BeeProfileRegistration } from '@anureo/adapter-swarm'

const directory = path.join('.anureo', 'bees')
const fileName = /^[a-z][a-z0-9-]{0,39}\.yaml$/
const fileLimit = 64 * 1024
const profileLimit = 64
const readFlags = process.platform === 'win32' ? constants.O_RDONLY
  : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/** A project profile registration whose origin is reported relative to the workspace. */
export type ProjectBeeProfile = BeeProfileRegistration & { source: { scope: 'project'; namespace: string }; sourceFile: string; categoryPath: readonly string[] }

async function readBeeFile(file: string): Promise<string> {
  if (await realpath(file) !== file) throw new Error('Unexpected file location')
  const handle = await open(file, readFlags)
  try {
    const info = await handle.stat({ bigint: true })
    const current = await lstat(file, { bigint: true })
    if (!info.isFile() || !current.isFile() || info.dev !== current.dev || info.ino !== current.ino ||
        info.size > fileLimit || await realpath(file) !== file) throw new Error('Unreadable profile')

    // Allow one extra byte to detect a file that grew after the size check.
    const buffer = Buffer.alloc(fileLimit + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset > fileLimit) throw new Error('Oversized profile')
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))
  } finally {
    await handle.close()
  }
}

/**
 * Read project-scoped YAML Bees in the workspace's own directory tree. Discover duplicate IDs
 * before applying the candidate limit so reorganizing a profile cannot change which IDs are read.
 */
export async function loadProjectBeeProfiles(cwd: string, onSkip?: (code: string) => void): Promise<ProjectBeeProfile[]> {
  const root = await realpath(cwd)
  const target = path.join(root, directory)
  const directories = [target]
  const candidates = new Map<string, string | null>()
  while (directories.length > 0) {
    const folder = directories.pop()!
    try {
      if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) continue
      const entries = await readdir(folder, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isDirectory()) directories.push(path.join(folder, entry.name))
        if (!entry.isFile() || !fileName.test(entry.name)) continue
        const id = entry.name.slice(0, -'.yaml'.length)
        candidates.set(id, candidates.has(id) ? null : path.join(folder, entry.name))
      }
    } catch (cause) {
      if (folder !== target || (cause as NodeJS.ErrnoException).code !== 'ENOENT') {
        onSkip?.('SWARM_PROFILE_DIRECTORY_UNREADABLE')
      }
    }
  }
  // The digest distinguishes workspaces in shared stores without exposing the server's absolute path.
  const namespace = createHash('sha256').update(target).digest('hex').slice(0, 32)
  const found: ProjectBeeProfile[] = []
  let considered = 0
  for (const id of [...candidates.keys()].sort()) {
    const file = candidates.get(id)
    if (!file) {
      onSkip?.('SWARM_PROFILE_ID_CONFLICT')
      continue
    }
    if (considered++ >= profileLimit) {
      onSkip?.('SWARM_PROFILE_LIMIT_EXCEEDED')
      continue
    }
    try {
      const value: unknown = parseYaml(await readBeeFile(file), { maxAliasCount: 0 })
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid')
      if ('id' in value && value.id !== id) throw new Error('invalid')
      const relative = path.relative(target, file).split(path.sep)
      found.push({
        profile: parseBeeProfile({ ...value, id }),
        source: { scope: 'project', namespace },
        sourceFile: path.posix.join('.anureo', 'bees', ...relative),
        categoryPath: relative.slice(0, -1),
      })
    } catch { onSkip?.('SWARM_PROFILE_LOAD_FAILED') }
  }
  return found
}
