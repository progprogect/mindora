import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { FunnelStep } from './funnelToken.js'

process.env.STRIPE_SECRET_KEY ||= 'sk_test_stub'

const { landingCheckoutTarget } = await import('./funnelKits.js')
const { FUNNEL_FLOWS, createFunnelSession, flowLandingPath, flowProgress, signFunnelToken, stepOrder, verifyFunnelToken } = await import('./funnelToken.js')
const { resolveFunnelUpsell } = await import('./funnelOffers.js')
const { getStripe } = await import('./stripe.js')
const { checkoutRoutes } = await import('../routes/checkout.js')
const { funnelPageRoutes } = await import('../routes/funnelPages.js')
const { funnelBillingRoutes } = await import('../routes/funnelBilling.js')

const app = new Hono().route('/api', checkoutRoutes).route('/api', funnelBillingRoutes).route('/', funnelPageRoutes)
const stripe = getStripe() as unknown as Record<string, any>
const funnelJson = (html: string) => JSON.parse(html.match(/window\.FUNNEL=(\{.*?\});<\/script>/)![1]!) as Record<string, any>
type Variant = 'nine_v2' | 'offer'

describe('/start-9-v2: $9 entry with two upsells', () => {
  it('serves its own landing and charges $9 under its own source', async () => {
    const html = await (await app.request('/start-9-v2')).text()
    const f = funnelJson(html)
    assert.deepEqual([f.kit, f.flow, f.price, f.priceVariant], ['guide', 'start', '$9', 'nine_v2'])
    assert.ok(html.includes("price_variant: 'nine_v2'"))

    let params: any
    stripe.checkout.sessions.create = async (p: unknown) => {
      params = p
      return { id: 'cs_stub', url: 'https://checkout.stripe.test/x' }
    }
    const res = await app.request('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ variant: 'guide-claude', kit: 'guide', price_variant: 'nine_v2', lang: 'ru' }),
    })
    assert.equal(res.status, 200)
    assert.equal(params.line_items[0].price_data.unit_amount, 900)
    assert.deepEqual([params.metadata.funnel, params.metadata.price_variant], ['start-9-v2', 'nine_v2'])
    assert.match(params.cancel_url, /\/ru\/start-9-v2\?cancelled=1$/)
    assert.match(params.success_url, /\/ru\/account\/membership\?price=9&token=/)
    assert.equal(flowLandingPath('start', 'nine_v2'), '/start-9-v2')
    for (const flow of [undefined, 'sub_out', 'sub_out_new', 'sub_in'] as const) {
      assert.equal(landingCheckoutTarget({ kit: 'starter', flow, priceVariant: 'nine_v2' }), null)
    }
  })

  it('sells the bundle and the coach, both downsells at half price, and nothing else', () => {
    const cents = (product: string, state: 'offer' | 'downsell', v?: Variant) => resolveFunnelUpsell(product, state, 'start', v)?.amountCents
    assert.deepEqual([cents('claude_bundle', 'offer', 'nine_v2'), cents('claude_bundle', 'downsell', 'nine_v2')], [3900, 1950])
    assert.deepEqual([cents('mindora_coach', 'offer', 'nine_v2'), cents('mindora_coach', 'downsell', 'nine_v2')], [3900, 1950])
    assert.equal(cents('prompt_library', 'offer', 'nine_v2'), undefined)
    assert.equal(cents('planners_bundle', 'offer', 'nine_v2'), undefined)
    assert.deepEqual([cents('claude_all', 'offer', 'nine_v2'), cents('claude_all', 'downsell', 'nine_v2')], [2900, undefined])
  })

  it('leaves the other funnels as they were: no bundle, same amounts, same number of steps', () => {
    for (const flow of [undefined, ...FUNNEL_FLOWS]) {
      for (const state of ['offer', 'downsell'] as const) {
        for (const product of ['claude_bundle', 'claude_all']) assert.equal(resolveFunnelUpsell(product, state, flow), null)
      }
      assert.equal(stepOrder(flow).includes('upsell_last'), false)
    }
    {
      const v = 'offer'
      const cents = (p: string, s: 'offer' | 'downsell' = 'offer') => resolveFunnelUpsell(p, s, 'start', v)?.amountCents
      assert.deepEqual([cents('prompt_library'), cents('planners_bundle'), cents('mindora_coach'), cents('mindora_coach', 'downsell')], [2999, 1999, 3200, 1600])
      assert.deepEqual([cents('claude_bundle'), cents('claude_all')], [undefined, undefined])
      assert.deepEqual(stepOrder('start', v), stepOrder('start'))
      assert.equal(flowProgress('start', v).total, 6)
    }
    assert.equal(flowProgress('start', 'nine_v2').total, 5)
  })

  it('goes from the bundle to the coach to the account; the planners page does not exist', async () => {
    const open = (step: string, at: FunnelStep, v: Variant = 'nine_v2') =>
      app.request(`/account/upsell?step=${step}`, {
        headers: { cookie: `mindora_funnel=${signFunnelToken(createFunnelSession({ kit: 'guide', flow: 'start', priceVariant: v, step: at }))}` },
      })
    const bundle = await (await open('prompts', 'upsell_prompts')).text()
    assert.ok(bundle.includes("product:'claude_bundle'"))
    assert.match(funnelJson(bundle).nextUrl, /step=coach$/)
    assert.equal(funnelJson(bundle).stepTotal, 5)
    const membership = (v: Variant) =>
      app.request(`/account/membership?token=${encodeURIComponent(signFunnelToken(createFunnelSession({ kit: 'guide', flow: 'start', priceVariant: v, step: 'membership' })))}`)
    assert.ok((await (await membership('nine_v2')).text()).includes('Step 2/5</span>'))
    assert.ok((await (await membership('offer')).text()).includes('Step 2/6</span>'))
    assert.match(funnelJson(await (await open('coach', 'upsell_coach')).text()).nextUrl, /step=last$/)
    const last = funnelJson(await (await open('last', 'upsell_coach')).text())
    assert.deepEqual(last.lastOffer, { product: 'claude_all', price: '29' })
    assert.match(last.nextUrl, /\/account\/verify$/)
    const planners = await open('planners', 'upsell_prompts')
    assert.equal(planners.status, 302)
    assert.match(planners.headers.get('location')!, /step=coach$/)

    // `/start` itself keeps three upsells and has no last page.
    const start = await (await open('prompts', 'upsell_prompts', 'offer')).text()
    assert.equal(start.includes('claude_bundle'), false)
    assert.match(funnelJson(start).nextUrl, /step=planners$/)
    assert.equal((await open('planners', 'upsell_planners', 'offer')).status, 200)
    assert.match(funnelJson(await (await open('coach', 'upsell_coach', 'offer')).text()).nextUrl, /\/account\/verify$/)
    const noLast = await open('last', 'upsell_coach', 'offer')
    assert.equal(noLast.status, 302)
    assert.match(noLast.headers.get('location')!, /step=prompts$/)
  })
})

describe('/start and /start-9-v2: no way back to the membership page', { skip: !process.env.DATABASE_URL }, () => {
  const mint = (step: FunnelStep, priceVariant: 'nine_v2' | 'offer' = 'nine_v2') =>
    signFunnelToken(createFunnelSession({ kit: 'guide', flow: 'start', priceVariant, step, sid: `back-${priceVariant}` }))
  const open = async (path: string, cookie?: string) => {
    const res = await app.request(path, { headers: cookie ? { cookie: `mindora_funnel=${cookie}` } : {} })
    const set = res.headers.getSetCookie().map((s) => s.match(/^mindora_funnel=([^;]*)/)?.[1]).find(Boolean)
    return { status: res.status, location: res.headers.get('location') ?? '', cookie: set ? decodeURIComponent(set) : undefined, html: await res.text() }
  }

  it('skipped membership: closed by the next page, with the first address too; upsells stay open', async () => {
    const first = `/account/membership?price=9&token=${encodeURIComponent(mint('membership'))}`
    const membership = await open(first)
    assert.equal(membership.status, 200)
    assert.equal((await open(first, membership.cookie)).status, 200, 'a refresh before the choice still works')

    const prompts = await open('/account/upsell?step=prompts', membership.cookie)
    assert.equal(prompts.status, 200)
    for (const path of [first, '/account/membership']) {
      const back = await open(path, prompts.cookie)
      assert.equal(back.status, 302)
      assert.match(back.location, /\/account\/upsell\?step=prompts$/)
    }
    const coach = await open('/account/upsell?step=coach', prompts.cookie)
    assert.equal((await open('/account/upsell?step=prompts', coach.cookie)).status, 200)
    assert.equal((await open(first, coach.cookie)).status, 302)
  })

  it('accepted membership: the first address leads to the current step', async () => {
    const back = await open(`/account/membership?token=${encodeURIComponent(mint('membership'))}`, mint('upsell_coach'))
    assert.equal(back.status, 302)
    assert.match(back.location, /step=coach$/)
  })

  it('a cookie of another purchase does not close a new one', async () => {
    const other = signFunnelToken(createFunnelSession({ kit: 'guide', flow: 'start', priceVariant: 'nine_v2', step: 'verify', sid: 'old' }))
    assert.equal((await open(`/account/membership?token=${encodeURIComponent(mint('membership'))}`, other)).status, 200)
  })

  it('/start: the membership page closes the same way, its upsells keep their behaviour', async () => {
    const reload = 'e.persisted)location.reload()'
    const first = `/account/membership?token=${encodeURIComponent(mint('membership', 'offer'))}`
    const membership = await open(first)
    assert.ok(membership.html.includes(reload))
    assert.equal((await open(first, membership.cookie)).status, 200, 'a refresh before the choice still works')
    const prompts = await open('/account/upsell?step=prompts', membership.cookie)
    assert.equal(prompts.html.includes(reload), false)
    const planners = await open('/account/upsell?step=planners', prompts.cookie)
    for (const path of [first, '/account/membership']) {
      const back = await open(path, planners.cookie)
      assert.equal(back.status, 302)
      assert.match(back.location, /\/account\/upsell\?step=prompts$/)
    }
    assert.equal((await open('/account/upsell?step=prompts', planners.cookie)).status, 200, 'a skipped upsell can be opened again')
    // Accepted: the buyer goes to the step they have reached.
    assert.match((await open(first, mint('upsell_coach', 'offer'))).location, /step=coach$/)
  })

  it('the other funnels open the membership again, the Claude quiz too', async () => {
    for (const flow of ['claude_cert', 'sub_out', 'sub_out_new'] as const) {
      const token = signFunnelToken(createFunnelSession({ kit: flow === 'claude_cert' ? 'claudecert' : 'starter', flow, step: 'membership', sid: flow }))
      const first = `/account/membership?token=${encodeURIComponent(token)}`
      const prompts = await open('/account/upsell?step=prompts', (await open(first)).cookie)
      const back = await open(first, prompts.cookie)
      assert.equal(back.status, 200, flow)
      assert.equal(back.html.includes('e.persisted)location.reload()'), false, flow)
    }
  })
})

/** Needs a throwaway Postgres, see funnelFlowWebhook.test.ts. */
const enabled = process.env.FUNNEL_DB_TESTS === '1' && Boolean(process.env.DATABASE_URL)

describe('/start-9-v2: paying for the upsells', { skip: !enabled }, async () => {
  const { db } = await import('../db/index.js')
  const { funnelConsents, profiles, users } = await import('../db/schema.js')
  const { listPurchases, revokeOfferPurchase } = await import('successwise-app/purchases')
  const stamp = Date.now()
  const emails: string[] = []
  const charges: any[] = []
  stripe.customers.retrieve = async () => ({ deleted: false, invoice_settings: { default_payment_method: { id: 'pm_x', type: 'card' } } })
  stripe.paymentIntents.list = async () => ({ data: [] })
  const keys: string[] = []
  stripe.paymentIntents.create = async (p: any, o: any) => {
    charges.push(p)
    keys.push(o.idempotencyKey)
    return { id: `pi_${charges.length}`, status: 'succeeded', amount: p.amount, metadata: p.metadata }
  }

  async function buyer(name: string, priceVariant: Variant = 'nine_v2') {
    const email = `v2-${name}-${stamp}@example.test`
    emails.push(email)
    const [user] = await db.insert(users).values({ email }).returning({ id: users.id })
    await db.insert(profiles).values({ userId: user!.id, email, name, stripeCustomerId: `cus_v2_${name}_${stamp}` })
    const token = signFunnelToken(createFunnelSession({ kit: 'guide', flow: 'start', priceVariant, step: 'upsell_prompts', userId: user!.id, email }))
    const charge = async (product: string, state: string, extra = {}) => {
      const res = await app.request('/api/funnel/charge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, product, state, price: '0.01', ...extra }),
      })
      return { status: res.status, body: (await res.json()) as any }
    }
    return { userId: user!.id, token, charge, skus: async () => (await listPurchases(user!.id)).map((r) => r.sku).sort() }
  }

  it('the bundle costs $39 once and opens what the two separate upsells open', async () => {
    const b = await buyer('full')
    const text = 'By clicking "Unlock My Claude Work Bundle", I agree to a one-time charge of $39'
    const { status, body } = await b.charge('claude_bundle', 'offer', { terms_accepted: text })
    assert.equal(status, 200)
    assert.match(body.nextUrl, /step=coach$/)
    assert.equal(charges.at(-1).amount, 3900)
    assert.equal(charges.at(-1).metadata.offerSlug, 'claude-work-bundle')
    const [consent] = await db.select().from(funnelConsents).where(eq(funnelConsents.userId, b.userId))
    assert.deepEqual([consent!.plan, consent!.consentText], ['upsell:claude_bundle:offer', text])

    const separate = await buyer('separate', 'offer')
    await separate.charge('prompt_library', 'offer')
    await separate.charge('planners_bundle', 'offer')
    assert.deepEqual(await b.skus(), await separate.skus())
    assert.equal((await b.skus()).length, 12)

    const before = charges.length
    assert.equal((await b.charge('claude_bundle', 'offer')).body.alreadyPurchased, true)
    assert.equal(charges.length, before)

    // Looked at again with the back button: shown as bought, still at the later step.
    const later = verifyFunnelToken(body.token)!
    const page = await app.request('/account/upsell?step=prompts', { headers: { cookie: `mindora_funnel=${signFunnelToken(later)}` } })
    const html = await page.text()
    assert.equal(funnelJson(html).upsellOwned, true)
    assert.equal(verifyFunnelToken(funnelJson(html).token)?.step, later.step, 'looking back does not undo the progress')

    // A refund closes both parts.
    await revokeOfferPurchase(b.userId, 'claude-work-bundle')
    assert.deepEqual(await b.skus(), [])
  })

  it('charges $39 and $19.50 for each upsell', async () => {
    const b = await buyer('half')
    await b.charge('claude_bundle', 'downsell')
    assert.equal(charges.at(-1).amount, 1950)
    assert.equal((await b.skus()).length, 12)
    const coach = await b.charge('mindora_coach', 'offer')
    assert.equal(charges.at(-1).amount, 3900)
    assert.match(coach.body.nextUrl, /step=last$/)
    const c = await buyer('coach')
    await c.charge('mindora_coach', 'downsell')
    assert.equal(charges.at(-1).amount, 1950)
  })

  const openLast = (token: string, step = 'last') =>
    app.request(`/account/upsell?step=${step}`, { headers: { cookie: `mindora_funnel=${token}` } })

  it('the last page sells both for $29, or only what is missing at half price, or is skipped', async () => {
    const none = await buyer('last-none')
    assert.deepEqual(funnelJson(await (await openLast(none.token)).text()).lastOffer, { product: 'claude_all', price: '29' })
    const paid = await none.charge('claude_all', 'offer')
    assert.equal(charges.at(-1).amount, 2900)
    assert.equal(charges.at(-1).metadata.offerSlug, 'claude-work-bundle-coach')
    assert.match(paid.body.nextUrl, /\/account\/verify$/)
    assert.equal((await none.skus()).length, 13)
    assert.ok((await none.skus()).includes('mindora-ai-coach'))
    // Everything is owned now: no second charge for the set or for a part of it.
    const count = charges.length
    for (const product of ['claude_all', 'claude_bundle', 'mindora_coach']) {
      assert.equal((await none.charge(product, 'offer')).body.alreadyPurchased, true)
    }
    assert.equal(charges.length, count)
    // Back button from the account page: shown as bought.
    assert.equal(funnelJson(await (await openLast(paid.body.token)).text()).upsellOwned, true)
    await revokeOfferPurchase(none.userId, 'claude-work-bundle-coach')
    assert.deepEqual(await none.skus(), [])

    const bundle = await buyer('last-bundle')
    await bundle.charge('claude_bundle', 'offer')
    assert.deepEqual(funnelJson(await (await openLast(bundle.token)).text()).lastOffer, { product: 'mindora_coach', price: '19.50' })
    const done = await bundle.charge('mindora_coach', 'downsell')
    assert.equal(charges.at(-1).amount, 1950)
    const skipped = await openLast(done.body.token)
    assert.equal(skipped.status, 302)
    assert.match(skipped.headers.get('location')!, /\/account\/verify$/)

    const coach = await buyer('last-coach')
    await coach.charge('mindora_coach', 'offer')
    assert.deepEqual(funnelJson(await (await openLast(coach.token)).text()).lastOffer, { product: 'claude_bundle', price: '19.50' })
    // Bought in another tab after the page with $29 was opened: no charge, the page reloads with the missing part.
    const before = charges.length
    const stale = await coach.charge('claude_all', 'offer')
    assert.equal(stale.body.offerChanged, true)
    assert.match(stale.body.nextUrl, /step=last$/)
    assert.equal(charges.length, before)
  })

  it('full and half price share one Stripe key in v2 only: two tabs cannot pay both', async () => {
    const pair = async (v: Variant) => {
      const b = await buyer(`tabs-${v}`, v)
      keys.length = 0
      await b.charge('mindora_coach', 'offer')
      await b.charge('mindora_coach', 'downsell')
      return [keys.length, new Set(keys).size]
    }
    // Neither payment has finished when the other tab asks: nothing is recorded as bought yet.
    const create = stripe.paymentIntents.create
    stripe.paymentIntents.create = async (_p: unknown, o: any) => {
      keys.push(o.idempotencyKey)
      throw new Error('not finished (stub)')
    }
    try {
      assert.deepEqual(await pair('nine_v2'), [2, 1])
      assert.deepEqual(await pair('offer'), [2, 2])
    } finally {
      stripe.paymentIntents.create = create
    }
  })

  it('the bundle cannot be bought from /start, nor the separate upsells from v2', async () => {
    const before = charges.length
    {
      const v = 'offer'
      const other = await buyer(`no-${v}`, v)
      for (const product of ['claude_bundle', 'claude_all']) assert.equal((await other.charge(product, 'offer')).status, 400)
    }
    const b = await buyer('v2only')
    assert.equal((await b.charge('prompt_library', 'offer')).status, 400)
    assert.equal((await b.charge('planners_bundle', 'offer')).status, 400)
    assert.equal(charges.length, before)
  })

  it('opens the course kit under its own source; a buyer who already owns it gets the $9 back', async () => {
    const { hasSku } = await import('successwise-app/purchases')
    const { fulfillKitCheckoutSession } = await import('../routes/stripeWebhook.js')
    const email = `v2-entry-${stamp}@example.test`
    emails.push(email)
    let params: any
    stripe.checkout.sessions.create = async (p: unknown) => {
      params = p
      return { id: 'cs_stub', url: 'https://checkout.stripe.test/x' }
    }
    await app.request('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ variant: 'guide-claude', kit: 'guide', price_variant: 'nine_v2', lang: 'en' }),
    })
    const refunds: any[] = []
    stripe.subscriptions.list = async () => ({ data: [] })
    stripe.customers.update = async () => ({})
    stripe.paymentMethods.attach = async () => ({})
    stripe.paymentIntents.retrieve = async (id: string) => ({ id, payment_method: 'pm_stub' })
    stripe.refunds.create = async (p: unknown) => {
      refunds.push(p)
      return { id: 're_stub' }
    }
    const paid = (id: string) =>
      ({
        id,
        mode: 'payment',
        payment_status: 'paid',
        customer: `cus_v2_entry_${stamp}`,
        payment_intent: `pi_${id}`,
        amount_total: 900,
        created: Math.floor(stamp / 1000),
        customer_details: { email },
        metadata: params.metadata,
      }) as any

    const id = `cs_v2a_${stamp}`
    stripe.checkout.sessions.retrieve = async () => paid(id)
    const url = new URL(params.success_url.replace('{CHECKOUT_SESSION_ID}', id))
    const res = await app.request(`/account/membership${url.search}`)
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.ok(html.includes('monthly_6900') && html.includes('monthly_3999'))
    const [user] = await db.select().from(users).where(eq(users.email, email))
    assert.equal(await hasSku(user!.id, 'kit-guide'), true)
    const [profile] = await db.select().from(profiles).where(eq(profiles.userId, user!.id))
    assert.equal(profile?.funnelSource, 'start-9-v2')
    assert.equal(refunds.length, 0)

    const again = `cs_v2b_${stamp}`
    await fulfillKitCheckoutSession(paid(again), params.metadata)
    assert.deepEqual(refunds, [{ payment_intent: `pi_${again}` }])
  })

  it('a refused card buys nothing and answers with what the page needs to say so', async () => {
    const b = await buyer('refused')
    const create = stripe.paymentIntents.create
    try {
      for (const message of ['Your card has insufficient funds.', 'Your card was declined.']) {
        stripe.paymentIntents.create = async () => {
          throw Object.assign(new Error(message), { type: 'StripeCardError', code: 'card_declined' })
        }
        for (const product of ['claude_bundle', 'mindora_coach', 'claude_all']) {
          const { status, body } = await b.charge(product, 'offer')
          assert.deepEqual([status, body.code, body.message], [400, 'charge_failed', message])
        }
      }
    } finally {
      stripe.paymentIntents.create = create
    }
    assert.deepEqual(await b.skus(), [])
  })

  after(async () => {
    for (const email of emails) await db.delete(users).where(eq(users.email, email))
  })
})
