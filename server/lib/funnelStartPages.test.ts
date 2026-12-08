import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { eq } from 'drizzle-orm'

/** Needs a throwaway Postgres: `FUNNEL_DB_TESTS=1 DATABASE_URL=postgres://… npm test` (migrations applied). */
const enabled = process.env.FUNNEL_DB_TESTS === '1' && Boolean(process.env.DATABASE_URL)

describe('/start: owned upsell is skipped, daily time is saved', { skip: !enabled }, async () => {
  process.env.STRIPE_SECRET_KEY ||= 'sk_test_stub'
  const { db, pool } = await import('../db/index.js')
  const { profiles, purchases, users } = await import('../db/schema.js')
  const { funnelPageRoutes } = await import('../routes/funnelPages.js')
  const { funnelBillingRoutes } = await import('../routes/funnelBilling.js')
  const { createFunnelSession, signFunnelToken, verifyFunnelToken } = await import('./funnelToken.js')

  const email = `start-pages-${Date.now()}@example.test`
  const [user] = await db.insert(users).values({ email }).returning({ id: users.id })
  const userId = user!.id
  await db.insert(profiles).values({ userId, email })
  await db.insert(purchases).values({ userId, sku: 'ultimate-prompt-library' })

  after(async () => {
    await db.delete(users).where(eq(users.id, userId))
    await pool.end()
  })

  const token = (flow: 'start' | 'sub_out_new', step: 'upsell_prompts' | 'onboard') =>
    signFunnelToken(createFunnelSession({ kit: flow === 'start' ? 'guide' : 'starter', flow, step, userId, email }))
  const open = (flow: 'start' | 'sub_out_new', step: string) =>
    funnelPageRoutes.request(`/account/upsell?step=${step}&token=${token(flow, 'upsell_prompts')}`)
  const plan = (t: string, minutes: string) =>
    funnelBillingRoutes.request('/account/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: t, minutes }),
    })
  const pace = async () => (await db.select().from(profiles).where(eq(profiles.userId, userId)))[0]!.pacePreference

  it('redirects past an owned upsell and moves the session forward', async () => {
    const res = await open('start', 'prompts')
    assert.equal(res.status, 302)
    assert.match(res.headers.get('location')!, /\/account\/upsell\?step=planners$/)
    const cookie = res.headers.get('set-cookie')!.match(/mindora_funnel=([^;]+)/)![1]!
    assert.equal(verifyFunnelToken(decodeURIComponent(cookie))!.step, 'upsell_planners')
  })

  it('shows an upsell that is not owned, and does not touch other funnels', async () => {
    assert.equal((await open('start', 'planners')).status, 200)
    assert.equal((await open('sub_out_new', 'prompts')).status, 200)
  })

  it('saves the daily time as the pace, only for /start after verification', async () => {
    assert.equal((await plan(token('start', 'onboard'), '5')).status, 200)
    assert.equal(await pace(), 'spark')
    assert.equal((await plan(token('start', 'onboard'), '30')).status, 200)
    assert.equal(await pace(), 'ignite')
    assert.equal((await plan(token('start', 'upsell_prompts'), '5')).status, 404)
    assert.equal((await plan(token('sub_out_new', 'onboard'), '5')).status, 404)
    assert.equal((await plan(token('start', 'onboard'), '7')).status, 400)
    assert.equal(await pace(), 'ignite')
  })
})
