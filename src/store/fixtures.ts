import { readdirSync, readFileSync } from 'node:fs'
import type { NewProfile } from './profiles.ts'
import type { Schemas } from '../types.ts'
import type { RoleTag } from './users.ts'

const dir = new URL('../../fixtures/', import.meta.url)

function readJson(path: string) {
  return JSON.parse(readFileSync(new URL(path, dir), 'utf-8'))
}

export type UserFixture = Omit<
  Schemas['SamlUser'],
  'toType' | 'memberships' | 'roles'
> & {
  personalId: string
  memberships: (Omit<Schemas['SamlUserMembership'], 'toType'> & {
    joinedAt: string
    exitedAt: string | null
  })[]
  roles: (Omit<Schemas['SamlUserRole'], 'toType' | 'tags' | 'expiresOn'> & {
    expiresOn?: string | null
    /** The German date the assignment started, for the guest marker's maximum duration. */
    startsOn?: string
    tags: RoleTag[] | null
  })[]
  achievements: string[] | null
  formValues: Schemas['GnProfileFormValues']
  profile?: Omit<NewProfile, 'userId'>
}

/** The tag of roles that grant access without a membership. */
export const ACCESS_TAG_ID = '8957541'

/** The roles fixture predates Sherpa's guest role, so the mock adds it. */
export const guestRole: Schemas['AnyRole'] = {
  id: '47465079',
  type: 'R',
  label: 'Gastzugang Grünes Netz',
  hierarchy: 'gr',
  level: 'bv',
  maxAge: 99,
  minAge: 0,
  categories: [
    { id: '290', label: 'Grünes Netz - Technische Rollen', aliases: [] },
  ],
  aliases: [],
  tags: [
    {
      id: '47465080',
      tagId: ACCESS_TAG_ID,
      name: 'netz.gruene-Zugang o. Mitgliedschaft',
    },
  ],
}

export const divisions: Schemas['AnyDivision'][] = readJson('divisions.json')
export const roles: Schemas['AnyRole'][] = [
  ...readJson('roles.json'),
  guestRole,
]
export const gnetzTags: Schemas['GnTag'][] = readJson('gnetz-tags.json')

/** Roles that grant access without a membership, the guest role included. */
export const accessTaggedRoleIds = roles
  .filter((role) => role.tags?.some((tag) => tag.tagId === ACCESS_TAG_ID))
  .map((role) => role.id)

export const kpvDivisionKeys = divisions
  .filter((division) => division.hierarchy === 'KPV')
  .map((division) => division.divisionKey)

export function readUserFixtures(): UserFixture[] {
  return readdirSync(new URL('users/', dir))
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => readJson(`users/${file}`))
}
