import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { eq } from 'drizzle-orm'

/** Needs a throwaway Postgres: `FUNNEL_DB_TESTS=1 DATABASE_URL=postgres://… npm test` (migrations applied). */
const enabled = process.env.FUNNEL_DB_TESTS === '1' && Boolean(process.env.DATABASE_URL)

describe('activation email queue', { skip: !enabled }, async () => {
  const { db, pool } = await import('../db/index.js')
  const { funnelActivationEmails, users } = await import('../db/schema.js')
  const { cancelActivationEmails, processDueActivationEmails, scheduleActivationEmail } = await import(
    './funnelActivation.js'
  )

  const stamp = Date.now()
  const email = `queue-${stamp}@example.test`
  const [user] = await db.insert(users).values({ email }).returning({ id: users.id })
  const userId = user!.id
  const base = { userId, email, kit: 'starter', flow: 'sub_in', locale: 'en' as const }

  after(async () => {
    await db.delete(users).where(eq(users.id, userId))
    await pool.end()
  })

  const row = (sid: string) =>
    db.select().from(funnelActivationEmails).where(eq(funnelActivationEmails.sid, sid)).then((r) => r[0])

  it('queues one row per funnel session (repeated webhook delivery is a no-op)', async () => {
    const sid = `sid-a-${stamp}`
    await scheduleActivationEmail({ ...base, sid })
    await scheduleActivationEmail({ ...base, sid })
    const rows = await db.select().from(funnelActivationEmails).where(eq(funnelActivationEmails.sid, sid))
    assert.equal(rows.length, 1)
    // default delay is 10 minutes: not due yet
    assert.ok(rows[0]!.sendAt.getTime() - Date.now() > 9 * 60 * 1000)
  })

  it('sends a due email exactly once even when two workers race', async () => {
    const sid = `sid-b-${stamp}`
    await scheduleActivationEmail({ ...base, sid, delayMs: -1000 })
    const [a, b] = await Promise.all([processDueActivationEmails(), processDueActivationEmails()])
    assert.equal(a + b, 1)
    const saved = await row(sid)
    assert.ok(saved?.sentAt)
    assert.equal(saved?.attempts, 1)
    assert.equal(await processDueActivationEmails(), 0)
  })

  it('does not send after the visitor activated the account', async () => {
    const sid = `sid-c-${stamp}`
    await scheduleActivationEmail({ ...base, sid, delayMs: -1000 })
    await cancelActivationEmails(userId)
    assert.equal(await processDueActivationEmails(), 0)
    const saved = await row(sid)
    assert.ok(saved?.cancelledAt)
    assert.equal(saved?.sentAt, null)
  })

  it('/start queues two emails, and a sign-in cancels them and ends the link', async () => {
    const { claimMagicLogin } = await import('./funnelMagic.js')
    const { cancelFirstActivationEmail } = await import('./funnelActivation.js')
    const sid = `sid-start-${stamp}`
    const input = { ...base, kit: 'guide', flow: 'start', sid }
    await scheduleActivationEmail(input)
    await scheduleActivationEmail(input)
    const rows = () =>
      db.select().from(funnelActivationEmails).where(eq(funnelActivationEmails.sid, sid)).then((r) => r.sort((a, b) => a.seq - b.seq))
    const [first, second] = await rows()
    assert.equal((await rows()).length, 2)
    assert.equal(first!.createdAt.getTime(), second!.createdAt.getTime())
    assert.equal(Math.round((second!.sendAt.getTime() - first!.sendAt.getTime()) / 60000), 24 * 60 - 15)

    await cancelFirstActivationEmail(sid)
    assert.ok((await rows())[0]!.cancelledAt)
    assert.equal((await rows())[1]!.cancelledAt, null)

    const login = { userId, iat: second!.createdAt.getTime(), lang: 'en' as const }
    assert.equal(await claimMagicLogin(login), true)
    assert.equal(await claimMagicLogin(login), false)

    await db.update(funnelActivationEmails).set({ sendAt: new Date(0) }).where(eq(funnelActivationEmails.sid, sid))
    await processDueActivationEmails()
    const after = (await rows())[1]!
    assert.equal(after.sentAt, null)
    assert.ok(after.cancelledAt)
  })
})
