// Discovers Compose registrations from user and project directories.
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseSwarmComposeRegistration, type SwarmComposeRegistration } from '@anureo/adapter-swarm'

export interface DiscoveredCompose extends SwarmComposeRegistration {
  scope: 'user' | 'project'
  sourceFile: string
}

const EXTENSIONS = ['.ts', '.js', '.mjs'] as const

/** Load Compose registrations; project files override user files with the same id. */
export async function loadSwarmCompose(cwd: string, homeDirectory = homedir()): Promise<DiscoveredCompose[]> {
  const found = new Map<string, DiscoveredCompose>()
  const scopes = [
    { scope: 'user', directory: join(homeDirectory, '.anureo', 'workflows') },
    { scope: 'user', directory: join(homeDirectory, '.anureo', 'compose') },
    { scope: 'project', directory: join(cwd, '.anureo', 'workflows') },
    { scope: 'project', directory: join(cwd, '.anureo', 'compose') },
  ] as const
  for (const { scope, directory } of scopes) {
    let files: string[]
    try {
      files = (await readdir(directory)).filter(name => EXTENSIONS.some(extension => name.endsWith(extension))).sort()
    } catch { continue }
    for (const name of files) {
      const sourceFile = join(directory, name)
      let module: Record<string, unknown>
      try {
        module = (await import(pathToFileURL(sourceFile).href)) as Record<string, unknown>
      } catch (cause) {
        throw new Error(`cannot load Compose ${sourceFile}: ${(cause as Error).message}`)
      }
      const candidate = module.workflow ?? module.default ?? module.compose
      if (candidate === undefined) continue
      const registration = parseSwarmComposeRegistration(candidate)
      found.set(registration.id, { ...registration, scope, sourceFile })
    }
  }
  return [...found.values()]
}

/** Default journal directory for CLI runs; kept under the project .anureo tree. */
export function composeJournalDirectory(cwd: string): string {
  return join(cwd, '.anureo', 'compose-runs')
}

export function legacyComposeJournalDirectory(cwd: string): string {
  return join(cwd, '.anureo', 'workflow-runs')
}
