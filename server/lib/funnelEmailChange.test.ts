import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { eq, inArray } from 'drizzle-orm'

/** Needs a throwaway Postgres: `FUNNEL_DB_TESTS=1 DATABASE_URL=postgres://… npm test` (migrations applied). */
const enabled = process.env.FUNNEL_DB_TESTS === '1' && Boolean(process.env.DATABASE_URL)

describe('/start: another email confirmed on verify', { skip: !enabled }, async () => {
  process.env.STRIPE_SECRET_KEY ||= 'sk_test_stub'
  const { db, pool } = await import('../db/index.js')
  const { profiles, purchases, sessions, users } = await import('../db/schema.js')
  const { getStripe } = await import('./stripe.js')
  const { applyVerifiedEmail } = await import('./funnelEmailChange.js')
  const { createFunnelSession } = await import('./funnelToken.js')

  const stamp = Date.now()
  const made: string[] = []
  let sid = ''
  let subs: any[] = []
  const calls: { refunds: string[]; cancelled: string[]; emails: string[] } = { refunds: [], cancelled: [], emails: [] }
  const reset = () => Object.assign(calls, { refunds: [], cancelled: [], emails: [] })

  const stripe = getStripe() as unknown as Record<string, any>
  stripe.paymentIntents.list = async () => ({
    data: [
      { id: `pi_kit_${sid}`, status: 'succeeded', amount: 499, created: Math.floor(stamp / 1000) - 5, metadata: { funnel_token_sid: sid } },
      { id: `pi_up_${sid}`, status: 'succeeded', amount: 1797, created: Math.floor(stamp / 1000), metadata: { funnel_sid: sid, offerSlug: 'ultimate-prompt-library-oto' } },
    ],
  })
  stripe.paymentIntents.update = async () => ({})
  stripe.customers.update = async (_id: string, patch: { email?: string }) => (calls.emails.push(patch.email!), {})
  stripe.refunds.create = async (input: { payment_intent: string }) => (calls.refunds.push(input.payment_intent), {})
  stripe.subscriptions.list = async ({ customer }: { customer: string }) => ({
    data: customer.startsWith('cus_own') ? subs : [{ id: `sub_new_${sid}`, status: 'trialing', created: 1, metadata: { funnel_sid: sid }, items: { data: [] } }],
  })
  stripe.subscriptions.cancel = async (id: string) => (calls.cancelled.push(id), {})

  async function user(email: string, customer?: string, skus: string[] = []) {
    const [row] = await db.insert(users).values({ email }).returning()
    made.push(row!.id)
    if (customer) await db.insert(profiles).values({ userId: row!.id, email, stripeCustomerId: customer })
    if (skus.length) await db.insert(purchases).values(skus.map((sku) => ({ userId: row!.id, sku })))
    return row!.id
  }
  const skusOf = async (id: string) =>
    (await db.select().from(purchases).where(eq(purchases.userId, id))).map((r) => r.sku).sort()
  const funnel = (userId: string, name: string) => {
    sid = `sid-${name}-${stamp}`
    return createFunnelSession({ sid, kit: 'guide', flow: 'start', step: 'verify', userId, lang: 'en' })
  }

  after(async () => {
    await db.delete(users).where(inArray(users.id, made))
    await pool.end()
  })

  it('typo: the paid account takes the new email and the empty one is removed', async () => {
    reset()
    const paid = await user(`typo-${stamp}@example.test`, `cus_a_${stamp}`, ['kit-guide'])
    const fresh = await user(`right-${stamp}@example.test`)
    await db.insert(sessions).values({ userId: fresh, tokenHash: `h-${stamp}`, expiresAt: new Date(stamp + 3600_000) })
    const session = funnel(paid, 'a')
    assert.equal(await applyVerifiedEmail(session, fresh), paid)
    const [row] = await db.select().from(users).where(eq(users.id, paid))
    assert.equal(row!.email, `right-${stamp}@example.test`)
    assert.ok(row!.lastLoginAt)
    assert.equal((await db.select().from(users).where(eq(users.id, fresh))).length, 0)
    assert.equal((await db.select().from(sessions).where(eq(sessions.userId, paid))).length, 1)
    assert.deepEqual(await skusOf(paid), ['kit-guide'])
    assert.deepEqual(calls, { refunds: [], cancelled: [], emails: [`right-${stamp}@example.test`] })
  })

  it('existing account without the guide: purchases move to it', async () => {
    reset()
    subs = []
    const paid = await user(`b1-${stamp}@example.test`, `cus_b_${stamp}`, ['kit-guide', 'prompt-x'])
    const target = await user(`b2-${stamp}@example.test`, `cus_own_b_${stamp}`, ['kit-starter'])
    const session = funnel(paid, 'b')
    assert.equal(await applyVerifiedEmail(session, target), target)
    assert.deepEqual(await skusOf(target), ['kit-guide', 'kit-starter', 'prompt-x'])
    assert.deepEqual(await skusOf(paid), [])
    const [profile] = await db.select().from(profiles).where(eq(profiles.userId, target))
    assert.equal(profile!.stripeCustomerId, `cus_b_${stamp}`)
    assert.deepEqual(calls.refunds, [])
    assert.deepEqual(calls.cancelled, [])
    // a repeated request does nothing, so it cannot refund what was just moved
    assert.equal(await applyVerifiedEmail(session, target), target)
    assert.deepEqual(calls.refunds, [])
  })

  it('existing account that already has the guide and a subscription: refund and cancel the new ones', async () => {
    reset()
    subs = [{ id: 'sub_old', status: 'active', created: 1, metadata: {} }]
    const paid = await user(`c1-${stamp}@example.test`, `cus_c_${stamp}`, ['kit-guide'])
    const target = await user(`c2-${stamp}@example.test`, `cus_own_c_${stamp}`, ['kit-guide'])
    await applyVerifiedEmail(funnel(paid, 'c'), target)
    assert.ok(calls.refunds.includes(`pi_kit_${sid}`))
    assert.deepEqual(calls.cancelled, [`sub_new_${sid}`])
    const [profile] = await db.select().from(profiles).where(eq(profiles.userId, target))
    assert.equal(profile!.stripeCustomerId, `cus_own_c_${stamp}`)
  })

  it('other funnels are not touched', async () => {
    reset()
    const session = createFunnelSession({ kit: 'starter', flow: 'sub_out', step: 'verify', userId: 'x' })
    assert.equal(await applyVerifiedEmail(session, 'y'), 'y')
    assert.deepEqual(calls.emails, [])
  })
})
