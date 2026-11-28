/**
 * Opt-in integration check of the cancel offer against Stripe TEST mode (test clocks) and a local Postgres.
 *
 *   STRIPE_SECRET_KEY=sk_test_... STRIPE_MONTHLY_1999_PRICE_ID=price_... STRIPE_REGULAR_4999_PRICE_ID=price_... \
 *   [STRIPE_REGULAR_6900_PRICE_ID=price_...  (the sub_out_new $69 price: adds the $69 scenario)] \
 *   DATABASE_URL=postgres://... npx tsx server/scripts/retention-e2e.ts
 *
 * Refuses to run with a non-test key. Creates test customers, subscriptions and users, deletes the test clocks at the end.
 * Exits with code 1 when any check fails.
 */
import { eq } from 'drizzle-orm'
import Stripe from 'stripe'

const key = process.env.STRIPE_SECRET_KEY ?? ''
if (!key.startsWith('sk_test_')) throw new Error('refusing to run: STRIPE_SECRET_KEY must be a sk_test_ key')
if (!process.env.STRIPE_MONTHLY_1999_PRICE_ID) throw new Error('STRIPE_MONTHLY_1999_PRICE_ID (test) is required')
const REGULAR = process.env.STRIPE_REGULAR_4999_PRICE_ID ?? ''
const SIXTY_NINE = process.env.STRIPE_REGULAR_6900_PRICE_ID ?? ''
if (!REGULAR) throw new Error('STRIPE_REGULAR_4999_PRICE_ID (the test $49.99 monthly price) is required')
process.env.NODE_ENV = 'development'
process.env.AUTH_RESEND_KEY = ''

const { db } = await import('../db/index.js')
const schema = await import('../db/schema.js')
const sub = await import('../lib/subscription.js')
const stripe = new Stripe(key)

let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}
const clocks: string[] = []

async function make(name: string, params: Stripe.SubscriptionCreateParams extends infer P ? Partial<P> : never, price = REGULAR) {
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000), name })
  clocks.push(clock.id)
  const email = `${name}-${Date.now()}@example.test`
  const cust = await stripe.customers.create({ test_clock: clock.id, email })
  const pm = await stripe.paymentMethods.attach('pm_card_visa', { customer: cust.id })
  await stripe.customers.update(cust.id, { invoice_settings: { default_payment_method: pm.id } })
  const s = await stripe.subscriptions.create({ customer: cust.id, items: [{ price }], ...params })
  const [user] = await db.insert(schema.users).values({ email, name }).returning()
  await db.insert(schema.profiles).values({ userId: user.id, name, email, locale: 'ru' })
  await db.insert(schema.subscriptions).values({ userId: user.id, status: s.status, plan: 'pro', stripeSubscriptionId: s.id })
  return { user, s, email }
}

const events = async (userId: string) =>
  (await db.select().from(schema.subscriptionEvents).where(eq(schema.subscriptionEvents.userId, userId))).map((e) => e.event)

try {
  // Trial: accept, repeat, cancel, resume
  let { user, s, email } = await make('rt-trial', { trial_period_days: 3 })
  let dto = await sub.getMine(user.id, email)
  check('trial: offer available at $49.99', dto?.state === 'trial' && dto.priceCents === 4999 && dto.retentionOffer === 'available')
  let r = await sub.acceptRetentionOffer(user.id, email)
  let after = await stripe.subscriptions.retrieve(s.id)
  check('trial: accepted, price $19.99', !r.alreadyApplied && after.items.data[0].price.unit_amount === 1999)
  check('trial: trial_end unchanged, still trialing', after.trial_end === s.trial_end && after.status === 'trialing')
  r = await sub.acceptRetentionOffer(user.id, email)
  check('trial: second accept changes nothing', r.alreadyApplied === true)
  dto = await sub.getMine(user.id, email)
  check('trial: offer is now "used"', dto?.retentionOffer === 'used' && dto.priceCents === 1999)
  await sub.cancelOwnSubscription(user.id, email)
  await sub.cancelOwnSubscription(user.id, email)
  dto = await sub.getMine(user.id, email)
  check('trial: cancel scheduled (second cancel is harmless)', dto?.cancelAtPeriodEnd === true)
  let rs = await sub.resumeOwnSubscription(user.id, email)
  check('trial: resume lifts the cancellation', rs.resumed && !rs.subscription.cancelAtPeriodEnd)
  rs = await sub.resumeOwnSubscription(user.id, email)
  check('trial: second resume changes nothing', rs.resumed === false)
  const [row] = await db.select().from(schema.subscriptions).where(eq(schema.subscriptions.userId, user.id))
  check('trial: cancel mail flag reset, offer flag set', row.cancelEmailSentAt === null && row.retentionOfferUsedAt !== null)
  const ev = await events(user.id)
  check('trial: events recorded once each', ['retention_offer_accepted', 'cancel_confirmed', 'subscription_resumed'].every((e) => ev.filter((x) => x === e).length === 1), ev.join(','))

  // Paid: no proration, no new invoice
  ;({ user, s, email } = await make('rt-paid', {}))
  dto = await sub.getMine(user.id, email)
  check('paid: offer available', dto?.state === 'active' && dto.retentionOffer === 'available')
  await sub.acceptRetentionOffer(user.id, email)
  const invoices = await stripe.invoices.list({ customer: s.customer as string, limit: 5 })
  const credits = await stripe.creditNotes.list({ customer: s.customer as string })
  check('paid: no new invoice, no credit note', invoices.data.length === 1 && invoices.data[0].amount_paid === 4999 && credits.data.length === 0)

  // $69 (sub_out_new funnel): the offer is shown too
  if (SIXTY_NINE) {
    ;({ user, s, email } = await make('rt-69', { trial_period_days: 3 }, SIXTY_NINE))
    dto = await sub.getMine(user.id, email)
    check('$69 trial: offer available', dto?.state === 'trial' && dto.priceCents === 6900 && dto.retentionOffer === 'available')
    await sub.acceptRetentionOffer(user.id, email)
    after = await stripe.subscriptions.retrieve(s.id)
    check('$69 trial: accepted, price $19.99, trial_end unchanged', after.items.data[0].price.unit_amount === 1999 && after.trial_end === s.trial_end && after.status === 'trialing')
  }

  // Other prices never get the offer: the $29.99 downsell and an annual plan
  const prices = (await stripe.prices.list({ active: true, limit: 100 })).data
  const downsell = prices.find((p) => p.unit_amount === 2999 && p.recurring?.interval === 'month')
  const annual = prices.find((p) => p.unit_amount === 5999 && p.recurring?.interval === 'year')
  for (const [label, price] of [['$29.99 monthly', downsell], ['$59.99 annual', annual]] as const) {
    if (!price) {
      console.log(`SKIP  ${label}: no such active price in this Stripe account`)
      continue
    }
    const m = await make('rt-other', { trial_period_days: 3 }, price.id)
    const d = await sub.getMine(m.user.id, m.email)
    check(`${label}: offer unavailable`, d?.retentionOffer === 'unavailable', d?.retentionOffer)
    await sub.acceptRetentionOffer(m.user.id, m.email).then(
      () => check(`${label}: accept refused`, false),
      (e: { code?: string }) => check(`${label}: accept refused`, e.code === 'retention_offer_unavailable', e.code),
    )
  }

  // Double click: two accepts at the same moment change the price once and record one event
  {
    const m = await make('rt-race', { trial_period_days: 3 })
    const results = await Promise.allSettled([sub.acceptRetentionOffer(m.user.id, m.email), sub.acceptRetentionOffer(m.user.id, m.email)])
    const okCount = results.filter((r) => r.status === 'fulfilled').length
    const end = await stripe.subscriptions.retrieve(m.s.id)
    const evs = (await events(m.user.id)).filter((e) => e === 'retention_offer_accepted').length
    check('double click: price is $19.99 and trial_end unchanged', end.items.data[0].price.unit_amount === 1999 && end.trial_end === m.s.trial_end)
    check('double click: at least one call succeeded, no crash', okCount >= 1, results.map((r) => r.status).join(','))
    check('double click: exactly one accepted event', evs === 1, String(evs))
  }

  // Not eligible
  ;({ user, s, email } = await make('rt-cancelling', { trial_period_days: 3 }))
  await stripe.subscriptions.update(s.id, { cancel_at_period_end: true })
  dto = await sub.getMine(user.id, email)
  check('already cancelling: offer unavailable', dto?.retentionOffer === 'unavailable')
  await sub.acceptRetentionOffer(user.id, email).then(
    () => check('already cancelling: accept refused', false),
    (e: { code?: string }) => check('already cancelling: accept refused', e.code === 'retention_offer_unavailable', e.code),
  )
  const coupon = await stripe.coupons.create({ percent_off: 20, duration: 'forever', name: 'rt-test' })
  ;({ user, email } = await make('rt-coupon', { trial_period_days: 3, discounts: [{ coupon: coupon.id }] }))
  dto = await sub.getMine(user.id, email)
  check('coupon: offer unavailable', dto?.retentionOffer === 'unavailable')
  await stripe.coupons.del(coupon.id).catch(() => undefined)
} catch (error) {
  failed++
  console.error('ERROR', error)
} finally {
  for (const id of clocks) await stripe.testHelpers.testClocks.del(id).catch(() => undefined)
  console.log(`cleanup: ${clocks.length} test clocks deleted; ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
