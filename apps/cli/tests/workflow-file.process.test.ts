import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCli } from '../src/cli'
import { prepareWorkflowFile } from '../src/workflow-file'

const fixture = fileURLToPath(new URL('../../../packages/adapter/acp/tests/fixtures/fake-acp.mjs', import.meta.url))
const bin = fileURLToPath(new URL('../bin/anureo.ts', import.meta.url))
const file = '.anureo/compose/main.workflow'
const backend = ['--harness', 'acp', '--command', process.execPath, '--args', JSON.stringify([fixture, '--instructions', '--scenario', 'mcp-output'])]
const readWorkflow = `workflow main(path: Path): Text {
  step read = code readText(path: path)
  return read.text
}`

async function workspace(files: Record<string, string>, testWorkspace: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'anureo-workflow-file-'))
  try {
    await mkdir(join(root, '.anureo', 'compose'), { recursive: true })
    await Promise.all(Object.entries(files).map(([name, contents]) => writeFile(join(root, name), contents)))
    await testWorkspace(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function invoke(args: string[], root: string, onOutput?: (text: string) => void) {
  let stdout = ''
  let stderr = ''
  const code = await runCli(args, {
    cwd: root, homeDirectory: root,
    stdout: text => { stdout += text; onOutput?.(text) },
    stderr: text => { stderr += text },
  })
  return { code, stdout, stderr }
}

test('workflow run executes imported code and agent steps with JSON file input', async () => {
  await workspace({
    [file]: `import "./child.workflow"
workflow main(path: Path): Text {
  step child = workflow child(path: path)
  return child.result
}`,
    '.anureo/compose/child.workflow': `node classify(context: Text) -> (label: Text) = agent { prompt: "Classify the document" }
workflow child(path: Path): Text {
  step read = code readText(path: path)
  step classify = agent classify
  read.text -> classify.context
  return classify.label
}`,
    '.anureo/compose/unrelated.mjs': 'throw new Error("a DSL run must not import registered tasks")',
    'args.json': '{"path":"note.txt"}',
    'note.txt': 'Example note',
  }, async root => {
    const result = await invoke(['workflow', 'run', file, '--cd', root, ...backend, '--input', 'args.json'], import.meta.dirname)
    expect(result).toMatchObject({ code: 0, stderr: '' })
    const output = JSON.parse(result.stdout)
    expect(output.status).toBe('completed')
    expect(output.items).toContainEqual(expect.objectContaining({
      extensions: { swarm: { compose: expect.objectContaining({ workflow: expect.objectContaining({ result: 'second' }) }) } },
    }))
  })
}, 15_000)

test('workflow run reads piped JSON and streams workflow progress', async () => {
  await workspace({ [file]: readWorkflow, 'note.txt': 'Read from the workflow' }, async root => {
    const child = Bun.spawn([process.execPath, bin, 'workflow', 'run', file, ...backend, '--input', '-', '--output', 'stream'], {
      cwd: root,
      stdin: new Blob(['{"path":"note.txt"}']),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    const events = stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(events.some(event => event.type === 'item/delta')).toBe(true)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'item/completed',
      payload: expect.objectContaining({ item: expect.objectContaining({
        extensions: { swarm: { compose: expect.objectContaining({ workflow: expect.objectContaining({ result: 'Read from the workflow' }) }) } },
      }) }),
    }))
  })
}, 15_000)

test('workflow run reports invalid files, imports and JSON before backend startup', async () => {
  await workspace({ [file]: `import "../outside.workflow"\n${readWorkflow}`, 'args.json': '[]' }, async root => {
    const flags = ['--harness', 'acp', '--command', 'missing-backend']
    for (const [args, error] of [
      [[file, '--input', 'args.json'], '--input must contain a JSON object'],
      [['outside.workflow'], 'expected a .workflow file directly inside'],
      [[file], `${file}:1:1: DSL_IMPORT_NOT_FOUND`],
    ] as const) {
      expect(await invoke(['workflow', 'run', ...args, ...flags], root)).toMatchObject({
        code: 2, stdout: '', stderr: expect.stringContaining(error),
      })
    }
  })
})

test('the loader rejects a file whose imported source changed after CLI inspection', async () => {
  const imported = '.anureo/compose/read.workflow'
  await workspace({
    [file]: `import "./read.workflow"
workflow wrapper(path: Path): Text {
  step read = workflow main(path: path)
  return read.result
}`,
    [imported]: readWorkflow,
  }, async root => {
    const signal = new AbortController().signal
    const workflow = await prepareWorkflowFile(root, file, '{}', signal)
    const { file: name, revision } = JSON.parse(workflow.prompt.slice('/compose dsl '.length))
    await writeFile(join(root, imported), `${readWorkflow}\n`)
    await expect(workflow.loadWorkflow(name, revision, signal)).rejects.toMatchObject({ code: 'SWARM_DSL_REVISION_CHANGED' })
  })
})

test('SIGINT interrupts an active workflow and exits 130', async () => {
  await workspace({
    [file]: `workflow main(): Text {
  step read = code readText(path: "note.txt")
  return read.text
}`,
    'note.txt': 'Example note',
  }, async root => {
    const result = await invoke(['workflow', 'run', file, ...backend, '--output', 'stream'], root, text => {
      if (JSON.parse(text).type === 'turn/started') process.emit('SIGINT', 'SIGINT')
    })
    expect(result).toMatchObject({ code: 130, stderr: '' })
    expect(result.stdout.trim().split('\n').map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
      type: 'turn/completed', payload: expect.objectContaining({ status: 'interrupted' }),
    }))
  })
}, 15_000)
