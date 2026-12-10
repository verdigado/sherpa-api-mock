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

const GUEST_MARKER_MONTHS = 12
const GUEST_MARKER_MAX_MONTHS = 36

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

    const today = germanDate(now)
    db.prepare(
      `INSERT INTO role_assignments (id, user_id, owner_identifier, role_id,
        delegated_by_organization_identifier, expires_on, starts_on, tags)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`
    ).run(
      nextId(db, 'role_assignment'),
      userId,
      guest.ownerIdentifier,
      guestRole.id,
      endOfDay(addMonths(today, GUEST_MARKER_MONTHS)),
      today,
      JSON.stringify(guestRole.tags)
    )
    db.prepare(
      'INSERT INTO guest_invitations (invitation_id, user_id) VALUES (?, ?)'
    ).run(guest.invitationId, userId)
    touch(db, userId, now)
    return { outcome, user: getUser(db, userId)! }
  })
}

/**
 * Moves the expiry to 12 months from today, but never past 36 months from the
 * start of the marker and never back.
 */
export function renewGuestAccount(
  db: DatabaseSync,
  userId: string
):
  | { outcome: 'renewed'; user: UserRow }
  | { outcome: 'max-duration-reached' }
  | GuestNotFound {
  return transaction(db, () => {
    const now = new Date()
    const marker = findActiveGuestMarker(db, userId, now)
    if (!marker) return notFound(db, userId)

    const regular = endOfDay(addMonths(germanDate(now), GUEST_MARKER_MONTHS))
    const max = marker.starts_on
      ? endOfDay(addMonths(marker.starts_on, GUEST_MARKER_MAX_MONTHS))
      : regular
    const capped = max < regular
    const expiry = capped ? max : regular
    if (expiry > marker.expires_on!) {
      db.prepare('UPDATE role_assignments SET expires_on = ? WHERE id = ?').run(
        expiry,
        marker.id
      )
      touch(db, userId, now)
    } else if (capped) {
      return { outcome: 'max-duration-reached' }
    }
    return { outcome: 'renewed', user: getUser(db, userId)! }
  })
}

/** Ends the marker with the previous day, or removes it if it started today. */
export function revokeGuestAccount(
  db: DatabaseSync,
  userId: string
): { outcome: 'revoked' } | GuestNotFound {
  return transaction(db, () => {
    const now = new Date()
    const marker = findActiveGuestMarker(db, userId, now)
    if (!marker) return notFound(db, userId)
    const today = germanDate(now)
    if (marker.starts_on === today) {
      db.prepare('DELETE FROM role_assignments WHERE id = ?').run(marker.id)
    } else {
      db.prepare('UPDATE role_assignments SET expires_on = ? WHERE id = ?').run(
        endOfDay(addDays(today, -1)),
        marker.id
      )
    }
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

const germanDates = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Berlin',
})
const germanOffsets = new Intl.DateTimeFormat('en', {
  timeZone: 'Europe/Berlin',
  timeZoneName: 'longOffset',
})

/** The German calendar date of an instant, as YYYY-MM-DD. */
function germanDate(instant: Date) {
  return germanDates.format(instant)
}

function addMonths(date: string, months: number) {
  const result = new Date(`${date}T12:00:00Z`)
  result.setUTCMonth(result.getUTCMonth() + months)
  return result.toISOString().slice(0, 10)
}

function addDays(date: string, days: number) {
  const result = new Date(`${date}T12:00:00Z`)
  result.setUTCDate(result.getUTCDate() + days)
  return result.toISOString().slice(0, 10)
}

/** 23:59:59 German time on the given date, with that date's offset. */
function endOfDay(date: string) {
  const offset = germanOffsets
    .formatToParts(new Date(`${date}T12:00:00Z`))
    .find((part) => part.type === 'timeZoneName')!
    .value.replace('GMT', '')
  return new Date(`${date}T23:59:59${offset || 'Z'}`).toISOString()
}

function touch(db: DatabaseSync, userId: string, now: Date) {
  db.prepare('UPDATE users SET last_modified_on = ? WHERE id = ?').run(
    now.toISOString(),
    userId
  )
}
