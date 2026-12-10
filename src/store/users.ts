import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { placeholders } from './db.ts'
import { accessTaggedRoleIds, kpvDivisionKeys } from './fixtures.ts'
import type { Schemas } from '../types.ts'

export type UserRow = {
  id: string
  personal_id: string
  name1: string
  name2: string
  email: string | null
  email_confirmed: number
  owner_id: string
  owner_identifier: string
  created_on: string
  last_modified_on: string
  achievements: string
  form_values: string
}

export type MembershipRow = {
  id: string
  user_id: string
  owner_identifier: string
  member_of_structure_identifier: string
  joined_at: string
  exited_at: string | null
}

export type RoleAssignmentRow = {
  id: string
  user_id: string
  owner_identifier: string
  role_id: string
  delegated_by_organization_identifier: string | null
  expires_on: string | null
  starts_on: string | null
  tags: string
}

export type RoleTag = Omit<Schemas['SamlUserRoleTag'], 'toType'>

export type UserFilter = {
  ids?: string[]
  after?: string
  modifiedAfter?: string
  modifiedBefore?: string
  createdFrom?: string
  createdTo?: string
  /** Only persons with a membership outside KPV or a role that grants access, as `saml/v1/users` lists them. */
  withAccess?: boolean
  limit?: number
}

export function findUsers(db: DatabaseSync, filter: UserFilter): UserRow[] {
  const where: string[] = []
  const params: SQLInputValue[] = []
  if (filter.ids) {
    where.push(`id IN (${placeholders(filter.ids)})`)
    params.push(...filter.ids)
  }
  if (filter.after !== undefined) {
    where.push('CAST(id AS INTEGER) > CAST(? AS INTEGER)')
    params.push(filter.after)
  }
  if (filter.modifiedAfter) {
    where.push('last_modified_on > ?')
    params.push(filter.modifiedAfter)
  }
  if (filter.modifiedBefore) {
    where.push('last_modified_on < ?')
    params.push(filter.modifiedBefore)
  }
  if (filter.createdFrom) {
    where.push('created_on >= ?')
    params.push(filter.createdFrom)
  }
  if (filter.createdTo) {
    where.push('created_on <= ?')
    params.push(filter.createdTo)
  }
  if (filter.withAccess) {
    const now = new Date().toISOString()
    where.push(`(
      EXISTS (SELECT 1 FROM memberships
        WHERE user_id = users.id AND joined_at <= ? AND (exited_at IS NULL OR exited_at > ?)
          AND member_of_structure_identifier NOT IN (${placeholders(kpvDivisionKeys)}))
      OR EXISTS (SELECT 1 FROM role_assignments
        WHERE user_id = users.id AND role_id IN (${placeholders(accessTaggedRoleIds)})
          AND (expires_on IS NULL OR expires_on > ?))
    )`)
    params.push(now, now, ...kpvDivisionKeys, ...accessTaggedRoleIds, now)
  }
  const sql = `
    SELECT * FROM users
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY CAST(id AS INTEGER)
    ${filter.limit ? `LIMIT ${Number(filter.limit)}` : ''}
  `
  return db.prepare(sql).all(...params) as UserRow[]
}

export function getUser(db: DatabaseSync, id: string) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
    UserRow | undefined
}

export function getMemberships(db: DatabaseSync, userId: string) {
  return db
    .prepare(
      'SELECT * FROM memberships WHERE user_id = ? ORDER BY CAST(id AS INTEGER)'
    )
    .all(userId) as MembershipRow[]
}

export function getRoleAssignments(db: DatabaseSync, userId: string) {
  return db
    .prepare(
      'SELECT * FROM role_assignments WHERE user_id = ? ORDER BY CAST(id AS INTEGER)'
    )
    .all(userId) as RoleAssignmentRow[]
}

/** The user with the memberships and roles valid today. */
export function toSamlUser(
  db: DatabaseSync,
  user: UserRow
): Schemas['SamlUser'] {
  const now = new Date().toISOString()
  return {
    toType: 'SamlSynchronizationPartyTO',
    id: user.id,
    ownerIdentifier: user.owner_identifier,
    ownerId: user.owner_id,
    createdOn: user.created_on,
    lastModifiedOn: user.last_modified_on,
    name1: user.name1,
    name2: user.name2,
    email: user.email,
    emailConfirmed: Boolean(user.email_confirmed),
    roles: getRoleAssignments(db, user.id)
      .filter(
        (assignment) => !assignment.expires_on || assignment.expires_on > now
      )
      .map((assignment) => ({
        toType: 'SamlSynchronizationRoleAssignmentTO',
        id: assignment.id,
        ownerIdentifier: assignment.owner_identifier,
        roleId: assignment.role_id,
        delegatedByOrganizationIdentifier:
          assignment.delegated_by_organization_identifier,
        expiresOn: assignment.expires_on,
        tags: parseTags(assignment.tags),
      })),
    memberships: getMemberships(db, user.id)
      .filter(
        (membership) =>
          membership.joined_at <= now &&
          (!membership.exited_at || membership.exited_at > now)
      )
      .map((membership) => ({
        toType: 'SamlSynchronizationMembershipTO',
        id: membership.id,
        ownerIdentifier: membership.owner_identifier,
        memberOfStructureIdentifier: membership.member_of_structure_identifier,
      })),
  }
}

function parseTags(json: string): Schemas['SamlUserRoleTag'][] | null {
  const tags: RoleTag[] | null = JSON.parse(json)
  return tags?.map((tag) => ({ toType: 'SamlGenericTagTO', ...tag })) ?? null
}
