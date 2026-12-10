import type { DatabaseSync } from 'node:sqlite'
import { nextId, placeholders, transaction } from './db.ts'
import { roles } from './fixtures.ts'
import { getUser, type RoleAssignmentRow, type UserRow } from './users.ts'
import type { Schemas } from '../types.ts'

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

/** Roles that grant access without a membership, apart from the guest role. */
const accessRoleIds = roles
  .filter((role) => role.tags?.some((tag) => tag.tagId === ACCESS_TAG_ID))
  .map((role) => role.id)

const GUEST_ACCOUNT_DAYS = 90

export type NewGuestAccount = {
  name1: string
  name2: string
  email: string
  ownerIdentifier: string
  ownerId: string
  invitationId: string
}

export type CreateGuestResult =
  | { outcome: 'created' | 'reused'; user: UserRow }
  | { outcome: 'has-access'; code: '120' | '126' | '127' }
  | { outcome: 'ambiguous' }

export type GuestNotFound = { outcome: 'not-found'; code: '130' | '131' }

export function findInvitedUser(db: DatabaseSync, invitationId: string) {
  const invitation = db
    .prepare('SELECT user_id FROM guest_invitations WHERE invitation_id = ?')
    .get(invitationId) as { user_id: string } | undefined
  return invitation && getUser(db, invitation.user_id)
}

export function createGuestAccount(
  db: DatabaseSync,
  guest: NewGuestAccount
): CreateGuestResult {
  return transaction(db, () => {
    const matches = db
      .prepare('SELECT * FROM users WHERE lower(email) = lower(?)')
      .all(guest.email) as UserRow[]
    if (matches.length > 1) return { outcome: 'ambiguous' }

    const now = new Date()
    let outcome: 'created' | 'reused' = 'reused'
    let userId = matches[0]?.id
    if (!userId) {
      outcome = 'created'
      userId = insertUser(db, guest, now)
    } else {
      const code = accessCode(db, userId, now)
      if (code) return { outcome: 'has-access', code }
      db.prepare(
        'DELETE FROM role_assignments WHERE user_id = ? AND role_id = ?'
      ).run(userId, guestRole.id)
    }

    db.prepare(
      `INSERT INTO role_assignments (id, user_id, owner_identifier, role_id,
        delegated_by_organization_identifier, expires_on, tags)
      VALUES (?, ?, ?, ?, NULL, ?, ?)`
    ).run(
      nextId(db, 'role_assignment'),
      userId,
      guest.ownerIdentifier,
      guestRole.id,
      expiryFrom(now),
      JSON.stringify(guestRole.tags)
    )
    db.prepare(
      'INSERT INTO guest_invitations (invitation_id, user_id) VALUES (?, ?)'
    ).run(guest.invitationId, userId)
    touch(db, userId, now)
    return { outcome, user: getUser(db, userId)! }
  })
}

export function renewGuestAccount(
  db: DatabaseSync,
  userId: string
): { outcome: 'renewed'; user: UserRow } | GuestNotFound {
  return transaction(db, () => {
    const now = new Date()
    const marker = findActiveGuestMarker(db, userId, now)
    if (!marker) return notFound(db, userId)
    db.prepare('UPDATE role_assignments SET expires_on = ? WHERE id = ?').run(
      expiryFrom(now),
      marker.id
    )
    touch(db, userId, now)
    return { outcome: 'renewed', user: getUser(db, userId)! }
  })
}

export function revokeGuestAccount(
  db: DatabaseSync,
  userId: string
): { outcome: 'revoked' } | GuestNotFound {
  return transaction(db, () => {
    const now = new Date()
    const marker = findActiveGuestMarker(db, userId, now)
    if (!marker) return notFound(db, userId)
    db.prepare('DELETE FROM role_assignments WHERE id = ?').run(marker.id)
    touch(db, userId, now)
    return { outcome: 'revoked' }
  })
}

function notFound(db: DatabaseSync, userId: string): GuestNotFound {
  return { outcome: 'not-found', code: getUser(db, userId) ? '131' : '130' }
}

/** Why the person already has access, as Sherpa's 409 code, if they do. */
function accessCode(db: DatabaseSync, userId: string, now: Date) {
  const today = now.toISOString()
  const membership = db
    .prepare(
      `SELECT 1 FROM memberships
      WHERE user_id = ? AND joined_at <= ? AND (exited_at IS NULL OR exited_at > ?)`
    )
    .get(userId, today, today)
  if (membership) return '120'
  const role = db
    .prepare(
      `SELECT 1 FROM role_assignments
      WHERE user_id = ? AND role_id IN (${placeholders(accessRoleIds)})
        AND (expires_on IS NULL OR expires_on > ?)`
    )
    .get(userId, ...accessRoleIds, today)
  if (role) return '126'
  if (findActiveGuestMarker(db, userId, now)) return '127'
  return undefined
}

function findActiveGuestMarker(db: DatabaseSync, userId: string, now: Date) {
  return db
    .prepare(
      'SELECT * FROM role_assignments WHERE user_id = ? AND role_id = ? AND expires_on > ?'
    )
    .get(userId, guestRole.id, now.toISOString()) as
    RoleAssignmentRow | undefined
}

function insertUser(db: DatabaseSync, guest: NewGuestAccount, now: Date) {
  const id = nextId(db, 'user')
  const formValues: Schemas['GnProfileFormValues'] = {
    emails: [guest.email],
    phoneNumbers: [],
    messengers: [],
    socialMedia: [],
  }
  db.prepare(
    `INSERT INTO users (id, personal_id, name1, name2, email, email_confirmed, owner_id,
      owner_identifier, created_on, last_modified_on, achievements, form_values)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'null', ?)`
  ).run(
    id,
    id,
    guest.name1,
    guest.name2,
    guest.email,
    guest.ownerId,
    guest.ownerIdentifier,
    now.toISOString(),
    now.toISOString(),
    JSON.stringify(formValues)
  )
  return id
}

function expiryFrom(now: Date) {
  const expiry = new Date(now)
  expiry.setUTCDate(expiry.getUTCDate() + GUEST_ACCOUNT_DAYS)
  return expiry.toISOString()
}

function touch(db: DatabaseSync, userId: string, now: Date) {
  db.prepare('UPDATE users SET last_modified_on = ? WHERE id = ?').run(
    now.toISOString(),
    userId
  )
}
