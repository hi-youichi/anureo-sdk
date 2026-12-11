import { expect, test } from 'bun:test'
import { runCli } from '../src/cli'

async function invoke(args: string[]) {
  let stdout = ''
  let stderr = ''
  const code = await runCli(args, { stdout: text => { stdout += text }, stderr: text => { stderr += text } })
  return { code, stdout, stderr }
}

test('lists grok among the backend names', async () => {
  expect(await invoke(['--harness', 'nope', 'hello'])).toMatchObject({
    code: 2, stdout: '', stderr: expect.stringContaining('acp | grok'),
  })
})

test('grok has no --sandbox mapping, directly or behind a swarm', async () => {
  for (const name of ['grok', 'swarm:grok']) {
    expect(await invoke(['--harness', name, '--sandbox', 'read-only', 'hello'])).toMatchObject({
      code: 2, stdout: '', stderr: expect.stringContaining(`--sandbox is not defined for harness "${name}"`),
    })
  }
})
