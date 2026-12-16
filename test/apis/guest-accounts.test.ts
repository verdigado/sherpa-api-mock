import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { setup } from '../setup.ts'
import { expectMatchesSpec } from '../spec.ts'
import { guestRole } from '../../src/store/fixtures.ts'

const COLLECTION = '/saml/v1/guest-accounts'
const ITEM = '/saml/v1/guest-accounts/{userId}'

type Role = { roleId: string; ownerIdentifier: string; expiresOn: string }

const guestMarker = (user: { roles: Role[] }) =>
  user.roles.find((role) => role.roleId === guestRole.id)

const germanTime = (instant: string) =>
  new Date(instant).toLocaleString('sv-SE', { timeZone: 'Europe/Berlin' })

const germanToday = () =>
  new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' })

function shift(date: string, { months = 0, days = 0 }) {
  const result = new Date(`${date}T12:00:00Z`)
  result.setUTCMonth(result.getUTCMonth() + months)
  result.setUTCDate(result.getUTCDate() + days)
  return result.toISOString().slice(0, 10)
}

const germanDateIn = (months: number) => shift(germanToday(), { months })

function setGuestMarker(
  db: DatabaseSync,
  userId: string,
  marker: { startsOn: string; expiresOn: string }
) {
  db.prepare(
    'UPDATE role_assignments SET starts_on = ?, expires_on = ? WHERE user_id = ? AND role_id = ?'
  ).run(marker.startsOn, marker.expiresOn, userId, guestRole.id)
}

function storedGuestMarker(db: DatabaseSync, userId: string) {
  return db
    .prepare(
      'SELECT expires_on FROM role_assignments WHERE user_id = ? AND role_id = ?'
    )
    .get(userId, guestRole.id) as { expires_on: string } | undefined
}

function expectExpiryIn12Months(role: Role | undefined) {
  expect(role).toBeDefined()
  expect(germanTime(role!.expiresOn)).toBe(`${germanDateIn(12)} 23:59:59`)
}

const invitation = (email: string) => ({
  name1: 'Jane',
  name2: 'Doe',
  email,
  birthDate: '1990-04-17',
  ownerIdentifier: '10903700',
  invitationId: randomUUID(),
})

describe('guest accounts', () => {
  describe(`POST ${COLLECTION}`, () => {
    it('creates a marked record when none matches', async () => {
      const api = setup()
      const res = await api.post(COLLECTION, invitation('jane.doe@example.com'))
      expectMatchesSpec('post', COLLECTION, res)
      expect(res.status).toBe(201)
      expect(res.body.id).toBe('200001')
      expect(res.body.memberships).toEqual([])
      expect(guestMarker(res.body)?.ownerIdentifier).toBe('10903700')
      expectExpiryIn12Months(guestMarker(res.body))

      const read = await api.get(`/saml/v1/users?include[]=${res.body.id}`)
      expect(read.body.data).toEqual([res.body])
    })

    it('marks a record without access, matching the email in any case', async () => {
      const api = setup()
      const res = await api.post(
        COLLECTION,
        invitation('Lukas.Kaiser@example.com')
      )
      expectMatchesSpec('post', COLLECTION, res)
      expect(res.status).toBe(200)
      expect(res.body.id).toBe('100026')
      expect(res.body.name1).toBe('Lukas')
      expectExpiryIn12Months(guestMarker(res.body))
      expect(Date.parse(res.body.lastModifiedOn)).toBeGreaterThan(
        Date.parse('2025-06-01T12:00:00+0200')
      )
    })

    it.each([
      ['a member', 'john.doe@example.com', '120'],
      ['the holder of an access role', 'luz.may@example.com', '126'],
      ['an active guest', 'gabi.bauer@example.com', '127'],
    ])('rejects %s', async (_, email, code) => {
      const api = setup()
      const res = await api.post(COLLECTION, invitation(email))
      expectMatchesSpec('post', COLLECTION, res)
      expect(res.status).toBe(409)
      expect(res.body.code).toBe(code)
    })

    it('returns the account of a repeated invitation id unchanged', async () => {
      const api = setup()
      const body = invitation('jane.doe@example.com')
      const first = await api.post(COLLECTION, body)
      const res = await api.post(COLLECTION, { ...body, name1: 'Janet' })
      expectMatchesSpec('post', COLLECTION, res)
      expect(res.status).toBe(200)
      expect(res.body).toEqual(first.body)
    })

    it('recognizes a repeated invitation id before checking the body', async () => {
      const api = setup()
      const body = invitation('jane.doe@example.com')
      const first = await api.post(COLLECTION, body)
      const res = await api.post(COLLECTION, {
        invitationId: body.invitationId,
      })
      expectMatchesSpec('post', COLLECTION, res)
      expect(res.status).toBe(200)
      expect(res.body).toEqual(first.body)
    })

    it('marks an expired guest anew', async () => {
      const api = setup()
      const res = await api.post(
        COLLECTION,
        invitation('olaf.lange@example.com')
      )
      expectMatchesSpec('post', COLLECTION, res)
      expect(res.status).toBe(200)
      expect(res.body.id).toBe('100029')
      expect(res.body.roles).toHaveLength(1)
      expect(guestMarker(res.body)?.ownerIdentifier).toBe('10903700')
      expectExpiryIn12Months(guestMarker(res.body))
    })

    it('rejects an email shared by several records', async () => {
      const api = setup()
      const res = await api.post(COLLECTION, invitation('kim.wolf@example.com'))
      expectMatchesSpec('post', COLLECTION, res)
      expect(res.status).toBe(422)
      expect(res.body.code).toBe('110')
    })

    it.each([
      ['an invalid email', { email: 'jane.doe' }, '101'],
      ['a birth date not after 1900-01-01', { birthDate: '1900-01-01' }, '101'],
      ['a birth date in the future', { birthDate: '2999-01-01' }, '101'],
      ['an unknown division', { ownerIdentifier: '99999999' }, '102'],
      ['a division outside GR', { ownerIdentifier: '20904800' }, '104'],
    ])('rejects %s', async (_, change, code) => {
      const api = setup()
      const res = await api.post(COLLECTION, {
        ...invitation('jane.doe@example.com'),
        ...change,
      })
      expectMatchesSpec('post', COLLECTION, res)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe(code)
    })
  })

  describe(`PATCH ${ITEM}`, () => {
    it('moves the expiry to 12 months from today', async () => {
      const api = setup()
      setGuestMarker(api.db, '100025', {
        startsOn: germanDateIn(-11),
        expiresOn: new Date(Date.now() + 86_400_000).toISOString(),
      })
      const res = await api.patch(`${COLLECTION}/100025`)
      expectMatchesSpec('patch', ITEM, res)
      expect(res.status).toBe(200)
      expectExpiryIn12Months(guestMarker(res.body))

      const again = await api.patch(`${COLLECTION}/100025`)
      expect(again.status).toBe(200)
      expect(again.body).toEqual(res.body)
    })

    it('never moves the expiry back', async () => {
      const api = setup()
      const res = await api.patch(`${COLLECTION}/100025`)
      expectMatchesSpec('patch', ITEM, res)
      expect(res.status).toBe(200)
      expect(germanTime(guestMarker(res.body)!.expiresOn)).toBe(
        '2099-12-31 23:59:59'
      )
    })

    it('moves the expiry no further than 36 months from the start', async () => {
      const api = setup()
      const startsOn = germanDateIn(-30)
      setGuestMarker(api.db, '100025', {
        startsOn,
        expiresOn: new Date(Date.now() + 86_400_000).toISOString(),
      })
      const res = await api.patch(`${COLLECTION}/100025`)
      expectMatchesSpec('patch', ITEM, res)
      expect(res.status).toBe(200)
      expect(germanTime(guestMarker(res.body)!.expiresOn)).toBe(
        `${shift(startsOn, { months: 36 })} 23:59:59`
      )
    })

    it('rejects a renewal once the maximum duration is reached', async () => {
      const api = setup()
      setGuestMarker(api.db, '100025', {
        startsOn: germanDateIn(-36),
        expiresOn: '2099-12-31T22:59:59.000Z',
      })
      const res = await api.patch(`${COLLECTION}/100025`)
      expectMatchesSpec('patch', ITEM, res)
      expect(res.status).toBe(422)
      expect(res.body.code).toBe('128')
    })

    it.each([
      ['a record without a guest marker', '100001', '131'],
      ['a record with an expired guest marker', '100029', '131'],
      ['an unknown id', '999999', '130'],
      ['an id that is not a number', 'abc', '130'],
    ])('answers 404 for %s', async (_, id, code) => {
      const api = setup()
      const res = await api.patch(`${COLLECTION}/${id}`)
      expectMatchesSpec('patch', ITEM, res)
      expect(res.status).toBe(404)
      expect(res.body.code).toBe(code)
    })
  })

  describe(`DELETE ${ITEM}`, () => {
    it('ends the guest marker with the previous day', async () => {
      const api = setup()
      const res = await api.delete(`${COLLECTION}/100025`)
      expectMatchesSpec('delete', ITEM, res)
      expect(res.status).toBe(204)
      expect(germanTime(storedGuestMarker(api.db, '100025')!.expires_on)).toBe(
        `${shift(germanToday(), { days: -1 })} 23:59:59`
      )

      const read = await api.get('/saml/v1/users?include[]=100025')
      expect(read.body.data).toEqual([])
    })

    it('removes a guest marker that started today', async () => {
      const api = setup()
      const created = await api.post(
        COLLECTION,
        invitation('jane.doe@example.com')
      )
      const res = await api.delete(`${COLLECTION}/${created.body.id}`)
      expect(res.status).toBe(204)
      expect(storedGuestMarker(api.db, created.body.id)).toBeUndefined()
    })

    it('answers 404 to a repeated revocation', async () => {
      const api = setup()
      await api.delete(`${COLLECTION}/100025`)
      const res = await api.delete(`${COLLECTION}/100025`)
      expectMatchesSpec('delete', ITEM, res)
      expect(res.status).toBe(404)
      expect(res.body.code).toBe('131')
    })

    it.each([
      ['a record without a guest marker', '100001', '131'],
      ['a record with an expired guest marker', '100029', '131'],
      ['an unknown id', '999999', '130'],
      ['an id that is not a number', 'abc', '130'],
    ])('answers 404 for %s', async (_, id, code) => {
      const api = setup()
      const res = await api.delete(`${COLLECTION}/${id}`)
      expectMatchesSpec('delete', ITEM, res)
      expect(res.status).toBe(404)
      expect(res.body.code).toBe(code)
    })
  })
})
