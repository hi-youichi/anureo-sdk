// Adapts CLI input/output and owns the run lifecycle; it must not interpret harness policy or event payloads.
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { version } from '../package.json'
import { runTurn, BACKEND_HARNESSES, SANDBOX_VALUES, supportsSandbox, type RunOptions, type Sandbox, type OutputMode } from './run'

/** Usage printed by runCli; kept in one place so help and validation stay aligned. */
const help = `Usage: anureo [options] [prompt]     # prompt omitted or "-" reads stdin
       anureo workflow run <file> [options]

Run one agent turn and print the unified AHP event stream (JSONL) to stdout.

Options:
  --harness <name>       Required: ${BACKEND_HARNESSES.join(' | ')} | swarm | swarm:<name>
                        swarm defaults to swarm:codex; use a native name after the colon
                        swarm loads fixed bees from user and project .anureo/bees/
  --command <exe>        Backend executable override; required for acp and swarm:acp
  --args <json>          Extra harness args as a JSON array, e.g. '["agent.mjs"]'
  -C, --cd <dir>         Working directory for the session (default: cwd)
  --model <name>         Model override, passed through to the harness
  --resume <sessionId>   Resume a session from an earlier run (binding.sessionId)
  --sandbox <mode>       read-only | workspace | full (codex or claude backend)
  --schema <file>        JSON Schema file constraining the final message
  --output <mode>        stream (default) | result (one final JSON object)
  --review-profile       Fork completed fixed bees to propose profile improvements (swarm)
  --review-feedback <text>  Enable profile review and include user feedback
  --compose <id>         Run a registered Compose task with optional JSON args (swarm)
  --resume-compose <id> <runId>  Resume a registered Compose task from its journal (swarm)
  --verbose              CLI diagnostics on stderr (default: silent)
  -h, -V                 Show help / version

Exit codes: 0 completed or interrupted, 2 failed or startup error.
stdout is always pure JSONL (stream) or one JSON object (result).
`

const workflowHelp = `Usage: anureo workflow run <file> --harness <name> [options]

Run a .workflow file directly inside the workspace .anureo/compose directory.

Options:
  --harness <name>       ${BACKEND_HARNESSES.join(' | ')}
  --command <exe>        Backend executable override; required for acp
  --args <json>          Extra backend args as a JSON array of strings
  -C, --cd <dir>         Workspace directory (default: cwd)
  --model <name>         Model override, passed through to the harness
  --sandbox <mode>       read-only | workspace | full (codex or claude)
  --input <file|->       Read a JSON object from a file or stdin (default: {})
  --llm-chat-base-url <url>  Allow direct LLM steps to use Chat Completions at this base URL
  --output <mode>        result (default) | stream (JSONL events)
  --verbose             CLI diagnostics on stderr
  -h, --help            Show help

Exit codes: 0 completed, 2 failed, 130 interrupted.
`

/** Overrides for runCli callers; omitted fields use process stdio and cwd. */
export interface CliDependencies {
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  /** Base directory for relative --cd paths; defaults to process.cwd(). */
  cwd?: string
  /** Override the user directory for profile discovery. Defaults to the OS home directory. */
  homeDirectory?: string
  /** Prompt override for tests; when omitted, stdin is read per the prompt rules. */
  prompt?: string
}

/** Parse and validate input, then run one turn; returns the process exit code. */
export async function runCli(args: string[], dependencies: CliDependencies = {}): Promise<number> {
  const out = dependencies.stdout ?? ((text: string) => process.stdout.write(text))
  const err = dependencies.stderr ?? ((text: string) => process.stderr.write(text))
  let parsed: ReturnType<typeof parseInput>
  try {
    parsed = parseInput(args)
  } catch (cause) {
    err(`anureo: ${(cause as Error).message}\n`)
    return 2
  }
  if (parsed.kind === 'help') { out(help); return 0 }
  if (parsed.kind === 'workflow-help') { out(workflowHelp); return 0 }
  if (parsed.kind === 'version') { out(`${version}\n`); return 0 }

  const runOptions = {
    harness: parsed.harness,
    command: parsed.command,
    harnessArgs: parsed.harnessArgs,
    cwd: resolve(dependencies.cwd ?? process.cwd(), parsed.cd ?? '.'),
    homeDirectory: dependencies.homeDirectory,
    model: parsed.model,
    resume: parsed.resume,
    sandbox: parsed.sandbox,
    output: parsed.output,
    reviewProfile: parsed.reviewProfile,
    reviewFeedback: parsed.reviewFeedback,
    verbose: parsed.verbose,
  }
  if (parsed.workflow) {
    const controller = new AbortController()
    const { signal } = controller
    const interrupt = () => controller.abort()
    process.on('SIGINT', interrupt)
    try {
      const { path, inputPath, llmChatBaseUrl } = parsed.workflow
      let input = '{}'
      if (inputPath === '-') input = await readStdin(signal)
      else if (inputPath !== undefined) input = await readFile(resolve(runOptions.cwd, inputPath), { encoding: 'utf8', signal })
      const { prepareWorkflowFile } = await import('./workflow-file')
      const workflow = await prepareWorkflowFile(runOptions.cwd, path, input, signal, llmChatBaseUrl)
      return await runTurn({ ...runOptions, workflow }, { out, err })
    } catch (cause) {
      if (signal.aborted) return 130
      err(`anureo: ${(cause as Error).message}\n`)
      return 2
    } finally {
      EventEmitter.prototype.removeListener.call(process, 'SIGINT', interrupt)
    }
  }

  let prompt = dependencies.prompt ?? parsed.prompt
  if (parsed.compose?.kind === 'resume') {
    const runId = parsed.compose.flag === '--resume-workflow' ? prompt?.trim() : parsed.compose.runId
    if (!runId || !/^\S+$/.test(runId)) {
      err(`anureo: ${parsed.compose.flag} requires <id> <runId>\n`)
      return 2
    }
    const command = parsed.compose.flag === '--resume-workflow' ? '/workflow' : '/compose'
    prompt = `${command} resume ${parsed.compose.id} ${runId}`
  } else if (parsed.compose?.kind === 'run') {
    if (prompt === '-') prompt = await readStdin()
    const argsText = prompt?.trim() ? prompt : '{}'
    try {
      const candidate: unknown = JSON.parse(argsText)
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('not an object')
    } catch {
      err(`anureo: with ${parsed.compose.flag}, the prompt or stdin must be a JSON args object\n`)
      return 2
    }
    const command = parsed.compose.flag === '--workflow' ? '/workflow' : '/compose'
    prompt = `${command} run ${parsed.compose.id} ${argsText}`
  }
  if (!prompt || prompt === '-') prompt = await readStdin()
  if (!prompt?.trim()) { err('anureo: a prompt argument or piped stdin is required\n'); return 2 }

  let outputSchema: unknown
  if (parsed.schemaPath) {
    try {
      outputSchema = JSON.parse(readFileSync(parsed.schemaPath, 'utf8'))
    } catch (cause) {
      err(`anureo: cannot read --schema: ${(cause as Error).message}\n`)
      return 2
    }
  }

  return runTurn({ ...runOptions, outputSchema, prompt }, { out, err })
}

/** Validated parse outcome; help/version bypass run-only validation. */
type ComposeCommand =
  | { kind: 'run'; flag: '--compose' | '--workflow'; id: string }
  | { kind: 'resume'; flag: '--resume-compose'; id: string; runId: string }
  | { kind: 'resume'; flag: '--resume-workflow'; id: string }

type Parsed =
  | { kind: 'help' } | { kind: 'workflow-help' } | { kind: 'version' }
  | { kind: 'run'; harness: RunOptions['harness']; command?: string; harnessArgs?: string[]; cd?: string; model?: string; resume?: string; sandbox?: Sandbox; schemaPath?: string; output: OutputMode; reviewProfile: boolean; reviewFeedback?: string; verbose: boolean; compose?: ComposeCommand; prompt?: string; workflow?: { path: string; inputPath?: string; llmChatBaseUrl?: string } }

function parseInput(args: string[]): Parsed {
  const workflowRun = args[0] === 'workflow'
  if (workflowRun) {
    if (args.length === 1 || args[1] === '-h' || args[1] === '--help') return { kind: 'workflow-help' }
    if (args[1] !== 'run') throw new Error('expected anureo workflow run <file>')
  }
  const { values, positionals } = parseArgs({
    args: workflowRun ? args.slice(2) : args, strict: true, allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'V' },
      harness: { type: 'string' },
      command: { type: 'string' },
      args: { type: 'string' },
      cd: { type: 'string', short: 'C' },
      model: { type: 'string' },
      resume: { type: 'string' },
      sandbox: { type: 'string' },
      schema: { type: 'string' },
      input: { type: 'string' },
      'llm-chat-base-url': { type: 'string' },
      output: { type: 'string' },
      compose: { type: 'string' },
      'resume-compose': { type: 'string' },
      workflow: { type: 'string' },
      'resume-workflow': { type: 'string' },
      'review-profile': { type: 'boolean' },
      'review-feedback': { type: 'string' },
      verbose: { type: 'boolean' },
    },
  })
  if (values.help) return { kind: workflowRun ? 'workflow-help' : 'help' }
  if (values.version) return { kind: 'version' }
  if (workflowRun) {
    if (positionals.length !== 1) throw new Error('workflow run requires one .workflow file')
    for (const flag of ['resume', 'schema', 'compose', 'resume-compose', 'workflow', 'resume-workflow', 'review-profile', 'review-feedback'] as const) {
      if (values[flag] !== undefined) throw new Error(`--${flag} is not supported by workflow run`)
    }
  } else {
    if (values.input !== undefined) throw new Error('--input requires workflow run')
    if (values['llm-chat-base-url'] !== undefined) throw new Error('--llm-chat-base-url requires workflow run')
    if (positionals.length > 1) throw new Error('expected at most one prompt argument')
  }
  const name = values.harness
  if (!name) {
    throw new Error(`--harness is required: one of ${BACKEND_HARNESSES.join(' | ')} | swarm | swarm:<name>`)
  }
  const isSwarm = name === 'swarm' || name.startsWith('swarm:')
  const backendName = name === 'swarm' ? 'codex' : isSwarm ? name.slice('swarm:'.length) : name
  const backend = BACKEND_HARNESSES.find(candidate => candidate === backendName)
  if (!backend) {
    throw new Error(`unknown harness "${name}"; backend names: ${BACKEND_HARNESSES.join(' | ')}`)
  }
  const harness: RunOptions['harness'] = isSwarm || workflowRun ? { name: 'swarm', backend } : { name: backend }
  const reviewFeedback = values['review-feedback']
  const reviewProfile = values['review-profile'] === true || reviewFeedback !== undefined
  if (reviewProfile && !isSwarm) throw new Error('profile review requires a swarm harness')
  const composeFlags = ['compose', 'resume-compose', 'workflow', 'resume-workflow'] as const
  const selected = composeFlags.filter(flag => values[flag] !== undefined)
  if (selected.length > 1) throw new Error('use a single Compose run or resume flag')
  let compose: ComposeCommand | undefined
  const flag = selected[0]
  if (flag !== undefined) {
    if (!isSwarm) throw new Error(`--${flag} requires a swarm harness`)
    const value = values[flag]!
    const id = flag === 'workflow' ? value.trim() : value
    // The old run flag also accepted a full directive target, including --resume=RUN_ID.
    if (flag !== 'workflow' && !/^\S+$/.test(id)) throw new Error(`--${flag} requires a registration id`)
    if (flag === 'resume-compose') {
      const runId = positionals[0]
      if (!runId || !/^\S+$/.test(runId)) throw new Error('--resume-compose requires <id> <runId>')
      compose = { kind: 'resume', flag: '--resume-compose', id, runId }
    } else if (flag === 'resume-workflow') {
      compose = { kind: 'resume', flag: '--resume-workflow', id }
    } else {
      compose = { kind: 'run', flag: flag === 'compose' ? '--compose' : '--workflow', id }
    }
  }
  if (backend === 'acp' && !values.command) throw new Error(`--command is required with --harness ${name}`)
  let harnessArgs: string[] | undefined
  if (values.args !== undefined) {
    try {
      harnessArgs = JSON.parse(values.args)
    } catch { throw new Error('--args must be a JSON array of strings') }
    if (!Array.isArray(harnessArgs) || harnessArgs.some(value => typeof value !== 'string')) throw new Error('--args must be a JSON array of strings')
  }
  let sandbox: Sandbox | undefined
  if (values.sandbox !== undefined) {
    if (!(SANDBOX_VALUES as readonly string[]).includes(values.sandbox)) {
      throw new Error(`--sandbox must be one of ${SANDBOX_VALUES.join(' | ')}`)
    }
    if (!supportsSandbox(backend)) {
      throw new Error(`--sandbox is not defined for harness "${name}" (codex/claude backends only)`)
    }
    sandbox = values.sandbox as Sandbox
  }
  let output: OutputMode = workflowRun ? 'result' : 'stream'
  if (values.output !== undefined) {
    if (values.output !== 'stream' && values.output !== 'result') throw new Error('--output must be "stream" or "result"')
    output = values.output
  }
  return {
    kind: 'run', harness, command: values.command, harnessArgs, cd: values.cd, model: values.model,
    resume: values.resume, sandbox, schemaPath: values.schema, output, reviewProfile, reviewFeedback,
    verbose: values.verbose ?? false, compose,
    ...(workflowRun ? { workflow: { path: positionals[0], inputPath: values.input, llmChatBaseUrl: values['llm-chat-base-url'] } } : { prompt: positionals[0] }),
  }
}

/** Read piped stdin to completion; returns '' when stdin is a TTY. */
function readStdin(signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const input = process.stdin
  if (input.isTTY || input.readableEnded) return Promise.resolve('')
  return new Promise((resolveRead, rejectRead) => {
    let text = ''
    const onData = (chunk: string) => { text += chunk }
    const onEnd = () => { cleanup(); resolveRead(text) }
    const onError = (error: unknown) => { cleanup(); rejectRead(error) }
    const onAbort = () => { input.pause(); onError(signal?.reason) }
    function cleanup() {
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    input.setEncoding('utf8')
    input.on('data', onData)
    input.once('end', onEnd)
    input.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
