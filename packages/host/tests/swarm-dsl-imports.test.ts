import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { inspectSwarmDsl } from '../src/swarm-dsl'

const reviewer = `workflow review(path: Path): ReviewFindings {
  step read = code readDocument(path: path)
  step review = agent reviewDocument
  read.document -> review.document
  return review.findings
}
`
const main = `import "./lib/review.workflow"
workflow main(path: Path): ReviewFindings {
  step r = workflow review(path: path)
  return r.result
}
`
let cwd: string | undefined

async function workspace(files: Record<string, string>) {
  cwd = await mkdtemp(path.join(tmpdir(), 'anureo-dsl-imports-'))
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(cwd, '.anureo', 'compose', ...name.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, text)
  }
  return cwd
}

afterEach(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true })
  cwd = undefined
})

test('previews a workflow that imports another file as one flat graph', async () => {
  const root = await workspace({ 'main.workflow': main, 'lib/review.workflow': reviewer })
  const preview = await inspectSwarmDsl(root, 'main.workflow')
  if (preview.kind !== 'workflow') throw new Error(JSON.stringify(preview))
  expect(preview.graph.nodes.map(node => node.id)).toEqual(['r.read', 'r.review'])
  expect(preview.graph.edges).toEqual([{ from: 'r.read', to: 'r.review', output: 'document', input: 'document' }])
  expect(preview.inputs.map(input => input.id)).toEqual(['path'])
})

test('changing an imported file changes the preview revision', async () => {
  const root = await workspace({ 'main.workflow': main, 'lib/review.workflow': reviewer })
  const before = await inspectSwarmDsl(root, 'main.workflow')
  await writeFile(path.join(root, '.anureo', 'compose', 'lib', 'review.workflow'), `${reviewer}\n`)
  const after = await inspectSwarmDsl(root, 'main.workflow')
  if (before.kind !== 'workflow' || after.kind !== 'workflow') throw new Error('Expected workflows')
  expect(after.revision).not.toBe(before.revision)
})

test('reports import failures and errors inside imported files with the file name', async () => {
  const root = await workspace({ 'main.workflow': main })
  expect(await inspectSwarmDsl(root, 'main.workflow')).toMatchObject({
    kind: 'diagnostics', diagnostics: [{ code: 'DSL_IMPORT_NOT_FOUND', line: 1, column: 1 }],
  })
  const broken = await workspace({ 'main.workflow': main, 'lib/review.workflow': reviewer.replace('reviewDocument', 'unknown') })
  expect(await inspectSwarmDsl(broken, 'main.workflow')).toMatchObject({
    kind: 'diagnostics', diagnostics: [{ code: 'DSL_UNKNOWN_ACTION', message: expect.stringContaining('lib/review.workflow: '), line: 3 }],
  })
})

test('rejects imports that leave the compose directory or are not workflow files', async () => {
  for (const specifier of ['../outside.workflow', '/etc/passwd.workflow', './lib/review.txt', 'lib/review.workflow', '.\\lib\\review.workflow']) {
    const root = await workspace({ 'main.workflow': main.replace('./lib/review.workflow', specifier.replaceAll('\\', '\\\\')), 'lib/review.workflow': reviewer })
    await writeFile(path.join(root, '.anureo', 'outside.workflow'), reviewer)
    expect(await inspectSwarmDsl(root, 'main.workflow')).toMatchObject({ kind: 'diagnostics', diagnostics: [{ code: 'DSL_IMPORT_NOT_FOUND' }] })
  }
})

test('rejects an import through a symbolic link and a runaway import fan-out', async () => {
  const root = await workspace({ 'main.workflow': main, 'real.workflow': reviewer })
  await mkdir(path.join(root, '.anureo', 'compose', 'lib'))
  try { await symlink(path.join(root, '.anureo', 'compose', 'real.workflow'), path.join(root, '.anureo', 'compose', 'lib', 'review.workflow')) }
  catch { return }
  expect(await inspectSwarmDsl(root, 'main.workflow')).toMatchObject({ kind: 'diagnostics', diagnostics: [{ code: 'DSL_IMPORT_FAILED' }] })

  const imports = Array.from({ length: 17 }, (_, index) => `import "./m${index}.workflow"`).join('\n')
  const files = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`m${index}.workflow`, reviewer.replace('review(', `m${index}(`)]))
  const crowded = await workspace({ 'main.workflow': `${imports}\nworkflow main(): ReviewFindings { step a = code readText return a.text }`, ...files })
  await expect(inspectSwarmDsl(crowded, 'main.workflow')).rejects.toMatchObject({ code: 'SWARM_DSL_TOO_MANY_IMPORTS' })
})
