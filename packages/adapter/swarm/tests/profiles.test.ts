import { expect, test } from 'bun:test'
import { BeeProfileRegistry, parseBeeProfile } from '../src/profiles'
import { profile } from './evolution-fixture'

test('registry retains same-ID origins and uses project, user, then legacy defaults', () => {
  const registry = new BeeProfileRegistry([
    { profile },
    { profile: { ...profile, instructions: 'User' }, source: { scope: 'user' } },
    { profile: { ...profile, instructions: 'Project' }, source: { scope: 'project' } },
    { profile: { ...profile, id: 'reviewer' }, source: { scope: 'user' } },
  ])
  expect(registry.entries).toHaveLength(4)
  expect(registry.resolve('tester')?.profile.instructions).toBe('Project')
  expect(registry.resolve('tester', 'user')?.profile.instructions).toBe('User')
  expect(registry.resolve('reviewer')?.source?.scope).toBe('user')
  expect(registry.resolve('reviewer', 'project')).toBeUndefined()
  expect(new BeeProfileRegistry([{ profile }]).resolve('tester')?.profile).toEqual(profile)
  expect(new BeeProfileRegistry([{ profile }]).resolve('tester', 'user')).toBeUndefined()
})

test('registry rejects duplicate origins and invalid source metadata', () => {
  expect(() => new BeeProfileRegistry([{ profile }, { profile }])).toThrow('Duplicate profile')
  expect(() => new BeeProfileRegistry([
    { profile, source: { scope: 'user', namespace: 'home-a' } },
    { profile, source: { scope: 'user', namespace: 'home-b' } },
  ])).toThrow('Duplicate profile')
  expect(() => new BeeProfileRegistry([{ profile, source: { scope: 'project', namespace: '' } }])).toThrow('namespace')
})

test('profiles preserve exact effort IDs and reject malformed values', () => {
  expect(parseBeeProfile({ ...profile, effort: 'low' }).effort).toBe('low')
  for (const effort of [null, 1, '', ' ', ' low', 'low ', 'x'.repeat(129)]) expect(() => parseBeeProfile({ ...profile, effort })).toThrow('effort ID')
})

test('catalog summaries preserve Unicode and scope while creation retains the full profile', () => {
  const name = '🐝'.repeat(81)
  const categoryPath = ['研发']
  const registry = new BeeProfileRegistry([
    { profile: { ...profile, name }, source: { scope: 'project' }, categoryPath },
    { profile, source: { scope: 'user' }, categoryPath: [] },
  ])
  categoryPath.push('Other')
  expect(registry.catalog([])).toMatchObject({ categories: ['研发'], profiles: [{ profileScope: 'user', default: false }] })
  expect(registry.catalog(['研发'])).toMatchObject({
    categories: [],
    profiles: [{ id: profile.id, name: '🐝'.repeat(79) + '…', profileScope: 'project', default: true }],
  })
  expect(registry.resolve(profile.id, 'project')?.profile.name).toBe(name)
})
