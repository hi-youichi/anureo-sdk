import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadProjectBeeProfiles } from '../src/swarm-profiles'

const valid = { name: 'Tester', description: 'Checks edge cases', instructions: 'Check boundary cases.' }

async function workspace() {
  const cwd = await mkdtemp(path.join(tmpdir(), 'anureo-host-profiles-'))
  await mkdir(path.join(cwd, '.anureo', 'bees'), { recursive: true })
  return { cwd, bees: path.join(cwd, '.anureo', 'bees') }
}

test('loads project profiles with workspace-relative origin and no absolute path', async () => {
  const { cwd, bees } = await workspace()
  try {
    await writeFile(path.join(bees, 'tester.yaml'), JSON.stringify(valid))
    await writeFile(path.join(bees, 'reviewer.yaml'), JSON.stringify({ ...valid, id: 'reviewer', name: 'Reviewer' }))
    const loaded = await loadProjectBeeProfiles(cwd)
    expect(loaded.map(entry => entry.profile.id)).toEqual(['reviewer', 'tester'])
    expect(loaded[0]).toMatchObject({ source: { scope: 'project' }, sourceFile: '.anureo/bees/reviewer.yaml', categoryPath: [] })
    expect(JSON.stringify(loaded)).not.toContain(path.basename(cwd))
    expect(new Set(loaded.map(entry => entry.source.namespace)).size).toBe(1)
  } finally { await rm(cwd, { recursive: true, force: true }) }
})

test('returns nothing without a profile directory', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'anureo-host-profiles-none-'))
  try { expect(await loadProjectBeeProfiles(cwd)).toEqual([]) } finally { await rm(cwd, { recursive: true, force: true }) }
})

test('skips malformed, mismatched, oversized and linked profiles and reports each', async () => {
  const { cwd, bees } = await workspace()
  const outside = await mkdtemp(path.join(tmpdir(), 'anureo-host-profiles-outside-'))
  const skipped: string[] = []
  try {
    await writeFile(path.join(bees, 'good.yaml'), JSON.stringify(valid))
    await writeFile(path.join(bees, 'broken.yaml'), '{ nope')
    await writeFile(path.join(bees, 'mismatch.yaml'), JSON.stringify({ ...valid, id: 'other' }))
    await writeFile(path.join(bees, 'empty.yaml'), JSON.stringify({ ...valid, instructions: '' }))
    await writeFile(path.join(bees, 'huge.yaml'), JSON.stringify({ ...valid, instructions: 'x'.repeat(70 * 1024) }))
    await writeFile(path.join(bees, 'Bad Name.yaml'), JSON.stringify(valid))
    await writeFile(path.join(outside, 'target.yaml'), JSON.stringify(valid))
    await symlink(path.join(outside, 'target.yaml'), path.join(bees, 'linked.yaml')).catch(() => {})
    const loaded = await loadProjectBeeProfiles(cwd, code => skipped.push(code))
    expect(loaded.map(entry => entry.profile.id)).toEqual(['good'])
    expect(skipped).toHaveLength(4)
    expect(new Set(skipped)).toEqual(new Set(['SWARM_PROFILE_LOAD_FAILED']))
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('ignores a profile directory that is a link out of the workspace', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'anureo-host-profiles-link-'))
  const outside = await mkdtemp(path.join(tmpdir(), 'anureo-host-profiles-target-'))
  try {
    await writeFile(path.join(outside, 'tester.yaml'), JSON.stringify(valid))
    await mkdir(path.join(cwd, '.anureo'), { recursive: true })
    const linked = await symlink(outside, path.join(cwd, '.anureo', 'bees'), 'junction').then(() => true, () => false)
    if (linked) expect(await loadProjectBeeProfiles(cwd)).toEqual([])
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('discovers deep categories without entering directory junctions or other workspaces', async () => {
  const { cwd, bees } = await workspace()
  const other = await workspace()
  const categoryPath = ['研发', 'Code Review', ...Array.from({ length: 65 }, () => 'x')]
  try {
    const deep = path.join(bees, ...categoryPath)
    await mkdir(deep, { recursive: true })
    await writeFile(path.join(deep, 'reviewer.yaml'), JSON.stringify(valid))
    await writeFile(path.join(other.bees, 'external.yaml'), JSON.stringify(valid))
    await symlink(other.bees, path.join(bees, 'external'), 'junction')
    await symlink(bees, path.join(deep, 'ancestor'), 'junction')
    const loaded = await loadProjectBeeProfiles(cwd)
    expect(loaded.map(entry => entry.profile.id)).toEqual(['reviewer'])
    expect(loaded[0]).toMatchObject({
      categoryPath,
      sourceFile: ['.anureo', 'bees', ...categoryPath, 'reviewer.yaml'].join('/'),
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(other.cwd, { recursive: true, force: true })
  }
})

test('removes conflicting IDs across branches before applying the sorted candidate limit', async () => {
  const { cwd, bees } = await workspace()
  const branch = path.join(bees, 'branch')
  const skipped: string[] = []
  const ids = Array.from({ length: 65 }, (_, index) => `bee-${String(index).padStart(2, '0')}`)
  try {
    await mkdir(branch)
    await Promise.all(ids.map(id => writeFile(path.join(bees, `${id}.yaml`), JSON.stringify(valid))))
    await writeFile(path.join(bees, 'extra.yaml'), JSON.stringify(valid))
    await writeFile(path.join(branch, `${ids[0]}.yaml`), JSON.stringify(valid))
    await writeFile(path.join(branch, `${ids[1]}.json`), JSON.stringify(valid))
    const loaded = await loadProjectBeeProfiles(cwd, code => skipped.push(code))
    expect(loaded.map(entry => entry.profile.id)).toEqual(ids.slice(1))
    expect(skipped).toEqual(['SWARM_PROFILE_ID_CONFLICT', 'SWARM_PROFILE_LIMIT_EXCEEDED'])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
