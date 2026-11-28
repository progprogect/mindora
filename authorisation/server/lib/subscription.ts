import { and, desc, eq, isNull } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '../db/index.js'
import { profiles, subscriptionEvents, subscriptions, users } from '../db/schema.js'
import { loadEnv } from '../env.js'
import { sendCancellationEmail, sendSubscriptionNoticeEmail } from './mail.js'
import { getStripe } from './stripe.js'

/** `available`: show the $19.99 offer on cancel; `used`: already accepted; `unavailable`: not for this subscription. */
export type RetentionOfferState = 'available' | 'used' | 'unavailable'

export type SubscriptionDto = {
  status: string
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
  cancellable: boolean
  isYearly: boolean
  /** `trial` (trialing), `active`, or `other`. The cancel flow texts and analytics depend on it. */
  state: 'trial' | 'active' | 'other'
  /** End of the free period (unix seconds), while trialing. */
  trialEnd: number | null
  /** Recurring amount of the subscription in cents (what the next charge will be), when known. */
  priceCents: number | null
  retentionOffer: RetentionOfferState
}

export class BillingError extends Error {
  status: 400 | 409 | 503
  code: string

  constructor(message: string, status: 400 | 409 | 503, code: string) {
    super(message)
    this.name = 'BillingError'
    this.status = status
    this.code = code
  }
}

const PAST_DUE = new Set(['past_due', 'unpaid', 'incomplete'])
const LIVE_SUB = new Set(['trialing', 'active'])
const BLOCKING_SUB_STATUSES = new Set(['active', 'trialing', 'past_due'])
const ANNUAL_OTO_CENTS = 5999
/** Monthly PRO prices that get the cancel offer: the regular $49.99 and the $69 of the `sub_out_new` funnel. */
const OFFER_ELIGIBLE_MONTHLY_CENTS = new Set([4999, 6900])
const RETENTION_MONTHLY_CENTS = 1999

function stripeConfigured() {
  return Boolean(loadEnv().STRIPE_SECRET_KEY)
}

function periodEndUnix(sub: Stripe.Subscription): number | null {
  const raw = sub as Stripe.Subscription & {
    current_period_end?: number
    items?: { data?: Array<{ current_period_end?: number }> }
  }
  if (typeof raw.current_period_end === 'number') return raw.current_period_end
  const itemEnd = raw.items?.data?.[0]?.current_period_end
  if (typeof itemEnd === 'number') return itemEnd
  if (typeof sub.trial_end === 'number') return sub.trial_end
  return null
}

function stateOf(status: string): 'trial' | 'active' | 'other' {
  return status === 'trialing' ? 'trial' : status === 'active' ? 'active' : 'other'
}

function recurringCents(stripeSub: Stripe.Subscription): number | null {
  const amount = stripeSub.items?.data?.[0]?.price?.unit_amount
  return typeof amount === 'number' ? amount : null
}

function hasDiscount(stripeSub: Stripe.Subscription): boolean {
  const raw = stripeSub as Stripe.Subscription & { discount?: unknown; discounts?: unknown[] }
  return Boolean(raw.discount) || (Array.isArray(raw.discounts) && raw.discounts.length > 0)
}

function retentionPriceId(): string {
  return loadEnv().STRIPE_MONTHLY_1999_PRICE_ID.trim()
}

/**
 * The $19.99 offer is for a live (trialing / active) subscription that is not already cancelling, on exactly the
 * monthly price ($49.99 or $69), with a single line and no coupon, and that never accepted the offer. Everything else
 * (annual, $29.99 downsell, past due, already $19.99) cancels directly.
 */
export function retentionOfferState(stripeSub: Stripe.Subscription, usedAt: Date | null | undefined): RetentionOfferState {
  if (usedAt) return 'used'
  const priceId = retentionPriceId()
  if (!priceId) return 'unavailable'
  const items = stripeSub.items?.data ?? []
  if (items.length !== 1) return 'unavailable'
  const item = items[0]
  if (item.price?.id === priceId) return 'used'
  if (
    !LIVE_SUB.has(stripeSub.status) ||
    stripeSub.cancel_at_period_end ||
    hasDiscount(stripeSub) ||
    !OFFER_ELIGIBLE_MONTHLY_CENTS.has(item.price?.unit_amount ?? -1) ||
    item.price?.recurring?.interval !== 'month' ||
    item.price?.recurring?.interval_count !== 1
  ) {
    return 'unavailable'
  }
  return 'available'
}

async function upsertLocal(userId: string, stripeSub: Stripe.Subscription): Promise<SubscriptionDto> {
  const currentPeriodEnd = periodEndUnix(stripeSub)
  const renewsAt = currentPeriodEnd ? new Date(currentPeriodEnd * 1000) : null
  const cancelAtPeriodEnd = Boolean(stripeSub.cancel_at_period_end)
  const patch = {
    status: stripeSub.status,
    plan: 'pro',
    renewsAt,
    stripeSubscriptionId: stripeSub.id,
    cancelAtPeriodEnd,
  }

  const existing = await loadLocalSubscription(userId)

  if (existing) {
    await db.update(subscriptions).set(patch).where(eq(subscriptions.id, existing.id))
  } else {
    await db.insert(subscriptions).values({ userId, ...patch })
  }

  return {
    status: stripeSub.status,
    currentPeriodEnd,
    cancelAtPeriodEnd,
    cancellable: true,
    isYearly: stripeSubscriptionIsYearly(stripeSub),
    state: stateOf(stripeSub.status),
    trialEnd: typeof stripeSub.trial_end === 'number' ? stripeSub.trial_end : null,
    priceCents: recurringCents(stripeSub),
    retentionOffer: retentionOfferState(stripeSub, existing?.retentionOfferUsedAt),
  }
}

async function loadLocalSubscription(userId: string) {
  const [local] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId))
    .orderBy(desc(subscriptions.createdAt))
    .limit(1)
  return local ?? null
}

function dtoFromLocal(local: typeof subscriptions.$inferSelect): SubscriptionDto {
  return {
    status: local.status,
    currentPeriodEnd: local.renewsAt ? Math.floor(local.renewsAt.getTime() / 1000) : null,
    cancelAtPeriodEnd: local.cancelAtPeriodEnd,
    cancellable: stripeConfigured() && Boolean(local.stripeSubscriptionId),
    isYearly: false,
    state: stateOf(local.status),
    trialEnd: null,
    priceCents: null,
    retentionOffer: local.retentionOfferUsedAt ? 'used' : 'unavailable',
  }
}

export async function findStripeCustomerId(userId: string, email: string): Promise<string | null> {
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId)).limit(1)
  if (profile?.stripeCustomerId) return profile.stripeCustomerId
  if (!stripeConfigured()) return null

  try {
    const stripe = getStripe()
    const search = await stripe.customers.search({
      query: `email:"${email.replace(/"/g, '')}"`,
    })
    const customerId = search.data[0]?.id
    if (customerId) {
      if (profile) {
        await db.update(profiles).set({ stripeCustomerId: customerId }).where(eq(profiles.id, profile.id))
      }
      return customerId
    }
  } catch (error) {
    console.error('[subscription] customer lookup failed', error)
  }
  return null
}

async function latestStripeSubscription(customerId: string): Promise<Stripe.Subscription | null> {
  if (!stripeConfigured()) return null
  const stripe = getStripe()
  const listed = await stripe.subscriptions.list({
    customer: customerId,
    status: 'all',
    limit: 10,
  })
  const ranked = [...listed.data].sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
  return ranked[0] ?? null
}

/** OTP / completeProfile: find Stripe customer by email and upsert local subscription. Never throws. */
export async function attachStripeCustomer(userId: string, email: string): Promise<void> {
  const normalised = email.trim().toLowerCase()
  if (!userId || !normalised) return
  try {
    await findStripeCustomerId(userId, normalised)
    await getMine(userId, normalised)
  } catch (error) {
    console.error('[subscription] attachStripeCustomer failed', error)
  }
}

export async function getMine(userId: string, email: string): Promise<SubscriptionDto | null> {
  const local = await loadLocalSubscription(userId)

  if (stripeConfigured()) {
    try {
      const stripe = getStripe()
      if (local?.stripeSubscriptionId) {
        const remote = await stripe.subscriptions.retrieve(local.stripeSubscriptionId)
        return upsertLocal(userId, remote)
      }
      const customerId = await findStripeCustomerId(userId, email)
      if (customerId) {
        const remote = await latestStripeSubscription(customerId)
        if (remote) return upsertLocal(userId, remote)
      }
    } catch (error) {
      console.error('[subscription] stripe sync failed', error)
    }
  }

  if (!local) return null
  return dtoFromLocal(local)
}

export async function createPortalSession(userId: string, email: string, returnUrl: string) {
  if (!stripeConfigured()) {
    throw new BillingError('Billing is not configured on this environment.', 503, 'billing_not_configured')
  }
  const customerId = await findStripeCustomerId(userId, email)
  if (!customerId) {
    throw new BillingError('No billing customer is linked to this account yet.', 409, 'no_billing_customer')
  }
  try {
    const stripe = getStripe()
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
    })
    return { url: session.url }
  } catch (error) {
    throw toBillingError(error, 'Could not open the billing portal.', 'billing_portal_unavailable')
  }
}

export async function cancelOwnSubscription(userId: string, email: string) {
  if (!stripeConfigured()) {
    throw new BillingError('Billing is not configured on this environment.', 503, 'billing_not_configured')
  }
  const mine = await getMine(userId, email)
  const local = await loadLocalSubscription(userId)
  if (!local?.stripeSubscriptionId) {
    throw new BillingError(
      "No Stripe subscription is linked to this account. Cancel isn't available until billing is connected.",
      409,
      'no_stripe_subscription',
    )
  }

  const stripe = getStripe()
  const status = mine?.status ?? local.status
  const immediate = PAST_DUE.has(status) || status === 'canceled'
  // Already scheduled to end: a repeated click or a refresh must not cancel or mail a second time.
  if (!immediate && mine?.cancelAtPeriodEnd) return { immediate: false }

  try {
    const updated = immediate
      ? await stripe.subscriptions.cancel(local.stripeSubscriptionId)
      : await stripe.subscriptions.update(local.stripeSubscriptionId, { cancel_at_period_end: true })
    const dto = await upsertLocal(userId, updated)
    await recordEvent(userId, local.stripeSubscriptionId, 'cancel_confirmed', mine?.state ?? stateOf(status), mine?.priceCents ?? null)
    try {
      await notifyScheduledCancellation(userId, email, accessUntilFromUnix(dto.currentPeriodEnd))
    } catch (error) {
      console.error('[cancel-mail]', error)
    }
    return { immediate: Boolean(immediate || updated.status === 'canceled') }
  } catch (error) {
    throw toBillingError(error, 'Stripe could not cancel this subscription.', 'subscription_cancel_failed')
  }
}

type CancelFlowEvent =
  | 'cancel_flow_opened'
  | 'cancel_step1_stay'
  | 'retention_offer_shown'
  | 'retention_offer_accepted'
  | 'cancel_confirmed'
  | 'subscription_resumed'

/** Events the browser may report itself; the rest are written by the server when the action really happens. */
export const CLIENT_CANCEL_EVENTS = new Set<CancelFlowEvent>(['cancel_flow_opened', 'cancel_step1_stay', 'retention_offer_shown'])

async function recordEvent(
  userId: string,
  subscriptionId: string | null,
  event: CancelFlowEvent,
  state: string | null,
  priceBefore: number | null,
): Promise<void> {
  try {
    await db.insert(subscriptionEvents).values({ userId, subscriptionId, event, state, priceBefore })
  } catch (error) {
    console.error('[subscription-event]', event, error)
  }
}

/** A client-reported cancel-flow event. State and price come from the subscription, never from the request body. */
export async function recordClientCancelEvent(userId: string, email: string, event: CancelFlowEvent): Promise<void> {
  if (!CLIENT_CANCEL_EVENTS.has(event)) {
    throw new BillingError('Unknown event.', 400, 'unknown_event')
  }
  const mine = await getMine(userId, email)
  const local = await loadLocalSubscription(userId)
  await recordEvent(userId, local?.stripeSubscriptionId ?? null, event, mine?.state ?? null, mine?.priceCents ?? null)
}

async function mailLocale(userId: string): Promise<'ru' | 'en'> {
  const [profile] = await db.select({ locale: profiles.locale }).from(profiles).where(eq(profiles.userId, userId)).limit(1)
  return profile?.locale === 'ru' ? 'ru' : 'en'
}

/**
 * "Stay for $19.99": the subscription moves to the $19.99 price with no proration (a trial keeps its end date, a paid
 * period is not recalculated). The current state is re-read from Stripe first, so a double click, a stale page or a
 * second device never changes the price twice; the offer can be accepted once.
 */
export async function acceptRetentionOffer(userId: string, email: string) {
  if (!stripeConfigured()) {
    throw new BillingError('Billing is not configured on this environment.', 503, 'billing_not_configured')
  }
  const priceId = retentionPriceId()
  if (!priceId) {
    throw new BillingError('The retention price is not configured.', 503, 'retention_price_not_configured')
  }
  const local = await loadLocalSubscription(userId)
  if (!local?.stripeSubscriptionId) {
    throw new BillingError('No Stripe subscription is linked to this account.', 409, 'no_stripe_subscription')
  }
  const stripe = getStripe()
  let remote: Stripe.Subscription
  try {
    remote = await stripe.subscriptions.retrieve(local.stripeSubscriptionId)
  } catch (error) {
    throw toBillingError(error, 'Could not read the subscription.', 'subscription_unavailable')
  }

  const item = remote.items?.data?.[0]
  // Already on the offer price, or another request claimed it a moment ago: nothing to do (double click, second device).
  const alreadyOnOffer = item?.price?.id === priceId || Boolean(local.retentionOfferUsedAt)
  if (alreadyOnOffer) {
    if (!local.retentionOfferUsedAt) {
      await db.update(subscriptions).set({ retentionOfferUsedAt: new Date() }).where(eq(subscriptions.id, local.id))
    }
    const dto = await upsertLocal(userId, remote)
    return { alreadyApplied: true, subscription: dto }
  }
  if (retentionOfferState(remote, local.retentionOfferUsedAt) !== 'available' || !item?.id) {
    throw new BillingError('This offer is not available for your subscription.', 409, 'retention_offer_unavailable')
  }

  let price: Stripe.Price
  try {
    price = await stripe.prices.retrieve(priceId)
  } catch (error) {
    console.error('[retention] price lookup failed', error)
    throw new BillingError('The retention price is not configured.', 503, 'retention_price_not_configured')
  }
  if (
    !price.active ||
    price.currency !== 'usd' ||
    price.unit_amount !== RETENTION_MONTHLY_CENTS ||
    price.recurring?.interval !== 'month' ||
    price.recurring.interval_count !== 1
  ) {
    throw new BillingError(
      `STRIPE_MONTHLY_1999_PRICE_ID must be an active $19.99 monthly USD price (got ${price.unit_amount} ${price.currency}).`,
      503,
      'retention_price_not_configured',
    )
  }

  // Claim the offer atomically first: of two simultaneous requests only one goes on to Stripe, records the event
  // and sends the mail; the other one answers "already applied".
  const claimed = await db
    .update(subscriptions)
    .set({ retentionOfferUsedAt: new Date() })
    .where(and(eq(subscriptions.id, local.id), isNull(subscriptions.retentionOfferUsedAt)))
    .returning({ id: subscriptions.id })
  if (!claimed[0]) {
    return { alreadyApplied: true, subscription: await upsertLocal(userId, remote) }
  }

  const before = { state: stateOf(remote.status), priceCents: recurringCents(remote) }
  let updated: Stripe.Subscription
  try {
    updated = await stripe.subscriptions.update(
      remote.id,
      { items: [{ id: item.id, price: priceId }], proration_behavior: 'none' },
      { idempotencyKey: `retention_${remote.id}` },
    )
  } catch (error) {
    // Stripe refused: give the offer back so the person can try again.
    await db.update(subscriptions).set({ retentionOfferUsedAt: null }).where(eq(subscriptions.id, local.id))
    throw toBillingError(error, 'Stripe could not apply the offer.', 'retention_accept_failed')
  }

  const dto = await upsertLocal(userId, updated)
  await recordEvent(userId, remote.id, 'retention_offer_accepted', before.state, before.priceCents)
  try {
    await sendSubscriptionNoticeEmail({
      to: email.trim().toLowerCase(),
      locale: await mailLocale(userId),
      kind: 'retention',
      priceCents: RETENTION_MONTHLY_CENTS,
      nextChargeAt: dto.currentPeriodEnd ? new Date(dto.currentPeriodEnd * 1000) : null,
    })
  } catch (error) {
    console.error('[subscription-mail]', error)
  }
  return { alreadyApplied: false, subscription: dto }
}

/** Lifts a scheduled cancellation. Repeated calls on a subscription that is not cancelling change nothing. */
export async function resumeOwnSubscription(userId: string, email: string) {
  if (!stripeConfigured()) {
    throw new BillingError('Billing is not configured on this environment.', 503, 'billing_not_configured')
  }
  const local = await loadLocalSubscription(userId)
  if (!local?.stripeSubscriptionId) {
    throw new BillingError('No Stripe subscription is linked to this account.', 409, 'no_stripe_subscription')
  }
  const stripe = getStripe()
  let remote: Stripe.Subscription
  try {
    remote = await stripe.subscriptions.retrieve(local.stripeSubscriptionId)
  } catch (error) {
    throw toBillingError(error, 'Could not read the subscription.', 'subscription_unavailable')
  }
  if (!LIVE_SUB.has(remote.status)) {
    throw new BillingError('This subscription has ended and cannot be resumed.', 409, 'subscription_not_resumable')
  }
  if (!remote.cancel_at_period_end) {
    return { resumed: false, subscription: await upsertLocal(userId, remote) }
  }

  let updated: Stripe.Subscription
  try {
    updated = await stripe.subscriptions.update(remote.id, { cancel_at_period_end: false })
  } catch (error) {
    throw toBillingError(error, 'Stripe could not resume this subscription.', 'subscription_resume_failed')
  }
  const dto = await upsertLocal(userId, updated)
  // A later cancellation must send its confirmation again.
  await db.update(subscriptions).set({ cancelEmailSentAt: null }).where(eq(subscriptions.id, local.id))
  await recordEvent(userId, remote.id, 'subscription_resumed', stateOf(remote.status), recurringCents(remote))
  try {
    await sendSubscriptionNoticeEmail({
      to: email.trim().toLowerCase(),
      locale: await mailLocale(userId),
      kind: 'resumed',
      nextChargeAt: dto.currentPeriodEnd ? new Date(dto.currentPeriodEnd * 1000) : null,
    })
  } catch (error) {
    console.error('[subscription-mail]', error)
  }
  return { resumed: true, subscription: dto }
}

function accessUntilFromUnix(unix: number | null): Date {
  return unix ? new Date(unix * 1000) : new Date()
}

/** One Cancellation confirmed email per subscription row. Resend failure does not roll back Stripe. */
export async function notifyScheduledCancellation(userId: string, email: string, accessUntil: Date): Promise<void> {
  const to = email.trim().toLowerCase()
  if (!userId || !to) return
  const local = await loadLocalSubscription(userId)
  if (!local || local.cancelEmailSentAt) return

  const claimed = await db
    .update(subscriptions)
    .set({ cancelEmailSentAt: new Date() })
    .where(and(eq(subscriptions.id, local.id), isNull(subscriptions.cancelEmailSentAt)))
    .returning({ id: subscriptions.id })
  if (!claimed[0]) return

  const [profile] = await db
    .select({ locale: profiles.locale })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1)

  try {
    await sendCancellationEmail({ to, accessUntil, locale: profile?.locale === 'ru' ? 'ru' : 'en' })
  } catch (error) {
    console.error('[cancel-mail]', error)
  }
}

async function loadOrCreateProfile(userId: string, email: string) {
  const [existing] = await db.select().from(profiles).where(eq(profiles.userId, userId)).limit(1)
  if (existing) return existing
  try {
    const [created] = await db.insert(profiles).values({ userId, name: '', email }).returning()
    return created ?? null
  } catch (error) {
    console.error('[welcome-mail] profile insert raced', error)
    const [again] = await db.select().from(profiles).where(eq(profiles.userId, userId)).limit(1)
    return again ?? null
  }
}

async function funnelFromStripe(userId: string): Promise<string | undefined> {
  const local = await loadLocalSubscription(userId)
  if (!local?.stripeSubscriptionId || !stripeConfigured()) return undefined
  try {
    const remote = await getStripe().subscriptions.retrieve(local.stripeSubscriptionId)
    return remote.metadata?.funnel || undefined
  } catch (error) {
    console.error('[welcome-mail] stripe funnel lookup failed', error)
    return undefined
  }
}

/** First OTP after a live trial: one welcome email. Repeat logins do not send again. */
/** Trial welcome emails are disabled (client decision, 2026-11-16): no mail, and no `trialWelcomeEmailSentAt` mark. */
export async function maybeSendTrialWelcomeEmail(_userId: string, _email: string): Promise<void> {}

function toBillingError(error: unknown, fallback: string, fallbackCode: string): BillingError {
  if (error instanceof BillingError) return error
  const message = error instanceof Error && error.message ? error.message : fallback
  if (/not configured/i.test(message)) {
    return new BillingError('Billing is not configured on this environment.', 503, 'billing_not_configured')
  }
  if (/^No subscription$/i.test(message)) {
    return new BillingError(
      "No Stripe subscription is linked to this account. Cancel isn't available until billing is connected.",
      409,
      'no_stripe_subscription',
    )
  }
  return new BillingError(message, 400, fallbackCode)
}

export async function linkStripeCustomer(userId: string, customerId: string, stripeSub?: Stripe.Subscription) {
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId)).limit(1)
  if (profile) {
    await db.update(profiles).set({ stripeCustomerId: customerId }).where(eq(profiles.id, profile.id))
  }
  if (stripeSub) await upsertLocal(userId, stripeSub)
}

export async function findUserIdByEmail(email: string): Promise<string | null> {
  const normalised = email.trim().toLowerCase()
  const [authUser] = await db.select().from(users).where(eq(users.email, normalised)).limit(1)
  if (authUser) return authUser.id
  const [profile] = await db.select().from(profiles).where(eq(profiles.email, normalised)).limit(1)
  return profile?.userId ?? null
}

export function stripeSubscriptionIsYearly(sub: Stripe.Subscription): boolean {
  return sub.items.data.some((item) => {
    const price = item.price
    const rec = price?.recurring
    if (rec?.interval === 'year') return true
    if (rec?.interval === 'month' && (rec.interval_count ?? 1) >= 12) return true
    const product = price?.product
    const productBits =
      typeof product === 'string'
        ? product
        : product && !product.deleted
          ? `${product.id} ${product.name ?? ''} ${product.metadata?.plan ?? ''} ${product.metadata?.interval ?? ''}`
          : ''
    const hay = [price?.id, price?.nickname, price?.lookup_key, productBits].join(' ').toLowerCase()
    return /\bannual\b|\byearly\b|12month|12-month|12_month/.test(hay)
  })
}

export type SwitchAnnualResult =
  | { success: true; alreadyPurchased: boolean }
  | { success: false; reason: string; error: string; code: string }

const ANNUAL_CONFIG_ERROR =
  'This annual upgrade is not available yet. Keep your monthly plan for now — you can switch later, and nothing is lost.'

async function liveStripeSubscription(userId: string, email: string): Promise<Stripe.Subscription | null> {
  if (!stripeConfigured()) return null
  const stripe = getStripe()
  const local = await loadLocalSubscription(userId)
  if (local?.stripeSubscriptionId) {
    try {
      const remote = await stripe.subscriptions.retrieve(local.stripeSubscriptionId)
      if (LIVE_SUB.has(remote.status)) return remote
    } catch (error) {
      console.error('[subscription] retrieve for annual switch failed', error)
    }
  }
  const customerId = await findStripeCustomerId(userId, email)
  if (!customerId) return null
  const listed = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 10 })
  const live = [...listed.data]
    .filter((sub) => LIVE_SUB.has(sub.status))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
  return live[0] ?? null
}

function otoPriceLooksRight(price: Stripe.Price): boolean {
  if (price.unit_amount !== ANNUAL_OTO_CENTS) return false
  const rec = price.recurring
  if (!rec) return false
  if (rec.interval === 'year') return true
  return rec.interval === 'month' && (rec.interval_count ?? 1) >= 12
}

/** Trial stays. Does not write vault/planner SKUs. Caller records upsell_events. */
export async function switchToAnnualPrice(userId: string, email: string): Promise<SwitchAnnualResult> {
  const priceId = loadEnv().STRIPE_ANNUAL_OTO_PRICE_ID.trim()
  if (!stripeConfigured() || !priceId) {
    return { success: false, reason: 'configError', error: ANNUAL_CONFIG_ERROR, code: 'annual_upgrade_unavailable' }
  }

  const stripe = getStripe()
  let otoPrice: Stripe.Price
  try {
    otoPrice = await stripe.prices.retrieve(priceId)
  } catch (error) {
    console.error('[subscription] annual OTO price lookup failed', error)
    return { success: false, reason: 'configError', error: ANNUAL_CONFIG_ERROR, code: 'annual_upgrade_unavailable' }
  }
  if (!otoPriceLooksRight(otoPrice)) {
    console.error('[subscription] STRIPE_ANNUAL_OTO_PRICE_ID is not $59.99/year', {
      unit_amount: otoPrice.unit_amount,
      interval: otoPrice.recurring?.interval,
      interval_count: otoPrice.recurring?.interval_count,
    })
    return { success: false, reason: 'configError', error: ANNUAL_CONFIG_ERROR, code: 'annual_upgrade_unavailable' }
  }

  const remote = await liveStripeSubscription(userId, email)
  if (!remote) {
    return {
      success: false,
      reason: 'configError',
      error: 'No active subscription is linked to this account yet. Keep your monthly plan for now.',
      code: 'no_active_subscription',
    }
  }
  if (stripeSubscriptionIsYearly(remote) || remote.items.data.some((item) => item.price?.id === priceId)) {
    await upsertLocal(userId, remote)
    return { success: true, alreadyPurchased: true }
  }

  const item = remote.items.data[0]
  if (!item?.id) {
    return { success: false, reason: 'configError', error: ANNUAL_CONFIG_ERROR, code: 'annual_upgrade_unavailable' }
  }

  try {
    const updated = await stripe.subscriptions.update(remote.id, {
      items: [{ id: item.id, price: priceId }],
      proration_behavior: 'none',
      metadata: {
        ...remote.metadata,
        offerSlug: 'annual-upgrade',
      },
    })
    await upsertLocal(userId, updated)
    return { success: true, alreadyPurchased: false }
  } catch (error) {
    throw toBillingError(error, 'Stripe could not switch this subscription to annual.', 'switch_annual_failed')
  }
}
