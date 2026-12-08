// Loads Compose files and legacy registrations in the session workspace.
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HarnessSdkError } from '@anureo/sdk'
import { parseSwarmComposeRegistration, type SwarmComposeOptions, type SwarmComposeRegistration } from '@anureo/adapter-swarm'

const EXTENSIONS = ['.ts', '.js', '.mjs'] as const
const require = createRequire(import.meta.url)

/** Load legacy registrations available by ID when the session opens. */
export async function discoverSwarmCompose(cwd: string): Promise<SwarmComposeRegistration[]> {
  const directory = join(cwd, '.anureo', 'workflows')
  let files: string[]
  try {
    files = (await readdir(directory)).filter(name => EXTENSIONS.some(extension => name.endsWith(extension))).sort()
  } catch { return [] }
  const found = new Map<string, SwarmComposeRegistration>()
  for (const name of files) {
    const sourceFile = join(directory, name)
    let module: Record<string, unknown>
    try {
      // The Host runs on Bun, whose require.cache also owns imported ES modules.
      // Query-string versions alone do not invalidate Bun's file module cache.
      delete require.cache[sourceFile]
      module = await import(pathToFileURL(sourceFile).href) as Record<string, unknown>
    } catch (cause) {
      throw new Error(`cannot load Swarm Compose registration ${sourceFile}: ${(cause as Error).message}`)
    }
    const candidate = module.workflow ?? module.default
    if (candidate === undefined) continue
    // The adapter rejects unknown registration fields, so the parsed registration is passed through as-is.
    const registration = parseSwarmComposeRegistration(candidate)
    found.set(registration.id, registration)
  }
  return [...found.values()]
}

/**
 * Load the requested entry only. The caller must authorize host-side execution
 * before supplying this loader to Swarm.
 */
async function loadComposeFile(cwd: string, path: string, signal: AbortSignal): Promise<SwarmComposeRegistration> {
  const parts = path.split('/')
  const segments = parts.slice(2)
  if (parts[0] !== '.anureo' || parts[1] !== 'compose' || !segments.length ||
      segments.some(segment => !segment || segment === '.' || segment === '..' || /[<>:"\\|?*\u0000-\u001f]/.test(segment) || /[. ]$/.test(segment)) ||
      !EXTENSIONS.some(extension => path.endsWith(extension))) {
    throw new HarnessSdkError('SWARM_COMPOSE_FILE_PATH_INVALID', 'Use a relative .ts, .js or .mjs path under .anureo/compose/')
  }
  const target = join(await realpath(cwd), ...parts)
  try {
    if (await realpath(target) !== target || !(await stat(target)).isFile()) {
      throw new HarnessSdkError('SWARM_COMPOSE_FILE_PATH_INVALID', 'Compose entries must be regular workspace files without symlinks')
    }
  } catch (cause) {
    if (cause instanceof HarnessSdkError) throw cause
    throw new HarnessSdkError('SWARM_COMPOSE_FILE_NOT_FOUND', 'The Compose file could not be opened')
  }
  const source = await readFile(target, { signal })
  const digest = createHash('sha256').update(path).update('\0').update(source).digest('hex')
  const url = pathToFileURL(target)
  // Bun invalidates imported ES modules through require.cache. Node keys its
  // ES module cache by URL and needs a new URL when the file contents change.
  if (process.versions.bun) delete require.cache[target]
  else url.searchParams.set('compose', digest)
  signal.throwIfAborted()
  let module: Record<string, unknown>
  try {
    module = await import(url.href) as Record<string, unknown>
  } catch {
    throw new HarnessSdkError('SWARM_COMPOSE_FILE_LOAD_FAILED', 'Check the Compose file syntax and imports')
  }
  if (!(await readFile(target, { signal })).equals(source)) {
    throw new HarnessSdkError('SWARM_COMPOSE_FILE_CHANGED', 'The file changed during loading; run it again')
  }
  const registration = parseSwarmComposeRegistration(module.default ?? module.compose)
  return { ...registration, revision: digest }
}

/** Journal directory for new Compose runs. */
export function composeJournalDirectory(cwd: string): string {
  return join(cwd, '.anureo', 'compose-runs')
}

export async function swarmComposeOptions(cwd: string, options?: {
  allowFiles?: boolean
  onDiscoveryError?(): void
}): Promise<SwarmComposeOptions | undefined> {
  const registrations = await discoverSwarmCompose(cwd).catch(error => {
    if (!options?.onDiscoveryError) throw error
    options.onDiscoveryError()
    return []
  })
  if (registrations.length === 0 && !options?.allowFiles) return undefined
  return {
    registrations,
    journalDirectory: composeJournalDirectory(cwd),
    legacyJournalDirectory: join(cwd, '.anureo', 'workflow-runs'),
    ...(options?.allowFiles ? { loadFile: (path, signal) => loadComposeFile(cwd, path, signal) } : {}),
  }
}

export {
  discoverSwarmCompose as discoverSwarmWorkflows,
  composeJournalDirectory as swarmWorkflowJournalDirectory,
  swarmComposeOptions as swarmWorkflowOptions,
}
