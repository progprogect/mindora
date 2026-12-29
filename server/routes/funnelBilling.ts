import { createHmac } from 'node:crypto'
import { and, eq, gt } from 'drizzle-orm'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import type Stripe from 'stripe'
import { z } from 'zod'
import { ownsOffer, recordPurchase } from 'successwise-app/purchases'
import { db } from '../db/index.js'
import { funnelConsents, profiles, sessions, upsellEvents, users } from '../db/schema.js'
import { loadEnv } from '../env.js'
import {
  funnelChargeIdempotencyKey,
  funnelSubscribeIdempotencyKey,
  type FunnelUpsellOffer,
  membershipAmountCents,
  ownPriceEnv,
  normalizeFunnelPlan,
  resolveFunnelUpsell,
  resolveMembershipPriceId,
} from '../lib/funnelOffers.js'
import { assertMembershipPrice } from '../lib/funnelCheckout.js'
import { applyVerifiedEmail } from '../lib/funnelEmailChange.js'
import { cancelActivationEmails } from '../lib/funnelActivation.js'
import { scheduleTrialChargeReminder } from '../lib/funnelReminders.js'
import {
  FUNNEL_COOKIE,
  isEntryFlow,
  type FunnelSession,
  type FunnelStep,
  urlForFunnelStep,
  verifyFunnelToken,
} from '../lib/funnelToken.js'
import { getStripe, isStripeConfigured } from '../lib/stripe.js'
import {
  findBlockingSubscription,
  findUserIdByEmail,
  linkStripeCustomer,
} from '../lib/subscription.js'
import { TRIAL_DAYS } from '../lib/trial.js'
import { getRequestLocale } from '../lib/localeContext.js'
import { splitLocalePrefix, type AppLocale } from '../lib/localePath.js'
import { bumpFunnelCookie } from './funnelPages.js'

const subscribeSchema = z.object({
  token: z.string().min(1),
  plan: z.string().min(1),
  consent: z.string().min(1),
  /** Text of the terms checkbox the user saw; stored with the consent as dispute evidence. */
  terms_accepted: z.string().optional(),
  lang: z.enum(['en', 'ru']).optional(),
})

const chargeSchema = z.object({
  token: z.string().min(1),
  product: z.string().min(1),
  state: z.enum(['offer', 'downsell']).default('offer'),
  /** Ignored: the amount is resolved on the server from product + state. */
  price: z.union([z.string(), z.number()]).optional(),
  /** PaymentIntent already confirmed on-session after 3-D Secure; the server verifies it instead of charging again. */
  payment_intent: z.string().optional(),
  /** Text of the consent checkbox shown on the upsell page (account-last funnels); stored as dispute evidence. */
  terms_accepted: z.string().max(2000).optional(),
  lang: z.enum(['en', 'ru']).optional(),
})

type BillingCtx = {
  session: FunnelSession
  userId: string
  email: string
  customerId: string
  paymentMethodId: string
}

function clientIp(c: { req: { header: (name: string) => string | undefined } }): string | undefined {
  const forwarded = c.req.header('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0]?.trim()
  return c.req.header('x-real-ip') || undefined
}

async function cardPaymentMethodId(customerId: string): Promise<string | null> {
  const stripe = getStripe()
  const customer = await stripe.customers.retrieve(customerId)
  if (customer.deleted) return null

  const defaultRef = customer.invoice_settings?.default_payment_method
  const defaultId =
    typeof defaultRef === 'string'
      ? defaultRef
      : defaultRef && typeof defaultRef === 'object' && 'id' in defaultRef
        ? defaultRef.id
        : ''
  const defaultType =
    defaultRef && typeof defaultRef === 'object' && 'type' in defaultRef
      ? (defaultRef as { type?: string }).type
      : undefined

  if (defaultType === 'card' && defaultId) return defaultId
  if (defaultId) {
    try {
      const pm = await stripe.paymentMethods.retrieve(defaultId)
      if (pm.type === 'card') return pm.id
    } catch {
      /* fall through */
    }
  }

  const cards = await stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 1 })
  return cards.data[0]?.id ?? null
}

async function resolveBillingContext(
  token: string | undefined,
  cookieToken: string | undefined,
): Promise<{ ok: true; ctx: BillingCtx } | { ok: false; status: 400 | 401 | 403 | 409; message: string; code: string }> {
  const session = verifyFunnelToken(token) || verifyFunnelToken(cookieToken)
  if (!session) {
    return { ok: false, status: 401, message: 'Funnel session expired. Start again from your kit page.', code: 'funnel_session_expired' }
  }
  // The emailed activation link only opens /account/verify. Whoever holds it (a forwarded e-mail, a shared mailbox)
  // must not be able to charge the saved card or start a subscription without signing in with the code.
  if (session.recovery) {
    return { ok: false, status: 403, message: 'This link only activates your account.', code: 'recovery_scope' }
  }

  const email = (session.email || '').trim().toLowerCase()
  let userId = session.userId
  if (!userId && email) userId = (await findUserIdByEmail(email)) || undefined
  if (!userId) {
    return { ok: false, status: 409, message: 'Account not ready yet. Complete verification first.', code: 'funnel_user_missing' }
  }

  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId)).limit(1)
  const customerId = profile?.stripeCustomerId || ''
  if (!customerId) {
    return { ok: false, status: 409, message: 'No saved card on this account.', code: 'no_billing_customer' }
  }

  const paymentMethodId = await cardPaymentMethodId(customerId)
  if (!paymentMethodId) {
    return { ok: false, status: 409, message: 'No saved card on this account.', code: 'no_saved_card' }
  }

  const resolvedEmail = email || profile?.email?.trim().toLowerCase() || ''
  if (!resolvedEmail) {
    return { ok: false, status: 409, message: 'No email on this account.', code: 'no_email' }
  }

  return {
    ok: true,
    ctx: {
      session: { ...session, userId, email: resolvedEmail },
      userId,
      email: resolvedEmail,
      customerId,
      paymentMethodId,
    },
  }
}

function nextStepAfterMembership(): FunnelStep {
  return 'upsell_prompts'
}

function nextStepAfterUpsell(product: string, flow?: FunnelSession['flow'], priceVariant?: FunnelSession['priceVariant']): FunnelStep {
  if (product === 'prompt_library') return 'upsell_planners'
  if (product === 'planners_bundle' || product === 'claude_bundle') return 'upsell_coach'
  // `/start-9-v2`: the last page offers what is still missing and sends on a buyer who has both.
  if (product === 'mindora_coach' && priceVariant === 'nine_v2') return 'upsell_last'
  // "Account last" flows activate the account after the last upsell.
  return flow ? 'verify' : 'onboard'
}

/**
 * `/api/*` has no locale prefix, so take the language of the page that made the call (Referer path),
 * then the session's starting language. Otherwise a switch on an upsell page is lost on the next step.
 */
function billingLocale(c: Parameters<typeof bumpFunnelCookie>[0], session: FunnelSession): AppLocale {
  try {
    const referer = c.req.header('referer')
    if (referer) {
      const { locale } = splitLocalePrefix(new URL(referer).pathname)
      if (locale) return locale
    }
  } catch {
    /* malformed Referer: fall through */
  }
  if (session.lang === 'en' || session.lang === 'ru') return session.lang
  return getRequestLocale(c)
}

function advanceResponse(
  c: Parameters<typeof bumpFunnelCookie>[0],
  session: FunnelSession,
  next: FunnelStep,
  extra: Record<string, unknown> = {},
) {
  const locale = billingLocale(c, session)
  const { token, session: updated } = bumpFunnelCookie(c, { ...session, lang: locale }, next)
  return {
    success: true as const,
    nextUrl: urlForFunnelStep(updated.step, updated.kit, locale),
    token,
    ...extra,
  }
}

type ActionIntent = {
  secret: string
  intent: 'payment' | 'setup'
  id: string
  /** `requires_action` → stripe.handleNextAction; `requires_payment_method` → stripe.confirmCardPayment. */
  status: string
  paymentMethod?: string
}

function requiresActionPayload(action: ActionIntent) {
  return {
    success: false as const,
    requires_action: true as const,
    client_secret: action.secret,
    intent: action.intent,
    intent_id: action.id,
    intent_status: action.status,
    payment_method: action.paymentMethod,
  }
}

function stripeErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return error instanceof Error ? error.message : 'Payment failed'
}

function authenticationRequiredAction(error: unknown): ActionIntent | null {
  if (!error || typeof error !== 'object') return null
  type PiLike = {
    id?: string
    client_secret?: string | null
    status?: string
    payment_method?: string | { id?: string } | null
    last_payment_error?: { payment_method?: { id?: string } } | null
  }
  const err = error as { code?: string; payment_intent?: PiLike; raw?: { code?: string; payment_intent?: PiLike } }
  const code = err.code || err.raw?.code
  const pi = err.payment_intent || err.raw?.payment_intent
  if (!pi?.client_secret || !pi.id) return null
  if (code !== 'authentication_required' && pi.status !== 'requires_action') return null
  const pm = typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id
  return {
    secret: pi.client_secret,
    intent: 'payment',
    id: pi.id,
    status: pi.status || 'requires_payment_method',
    paymentMethod: pm || pi.last_payment_error?.payment_method?.id,
  }
}

/** Trial subscriptions carry a SetupIntent that must be authenticated now, or the first real charge fails. */
function pendingSetupAction(sub: Stripe.Subscription): ActionIntent | null {
  const si = sub.pending_setup_intent
  if (!si || typeof si === 'string') return null
  if (si.status === 'succeeded' || si.status === 'canceled' || !si.client_secret) return null
  const pm = typeof si.payment_method === 'string' ? si.payment_method : si.payment_method?.id
  return {
    secret: si.client_secret,
    intent: 'setup',
    id: si.id,
    status: si.status,
    paymentMethod: pm || si.last_setup_error?.payment_method?.id,
  }
}

async function subscriptionAction(sub: Stripe.Subscription): Promise<ActionIntent | null> {
  const setup = pendingSetupAction(sub)
  if (setup) return setup
  const invoiceRef = sub.latest_invoice
  if (!invoiceRef) return null
  const stripe = getStripe()
  const invoice =
    typeof invoiceRef === 'string' ? await stripe.invoices.retrieve(invoiceRef, { expand: ['payment_intent'] }) : invoiceRef
  const piRef = (invoice as Stripe.Invoice & { payment_intent?: string | Stripe.PaymentIntent | null }).payment_intent
  if (!piRef) return null
  const pi = typeof piRef === 'string' ? await stripe.paymentIntents.retrieve(piRef) : piRef
  if (pi.status === 'requires_action' && pi.client_secret) {
    return { secret: pi.client_secret, intent: 'payment', id: pi.id, status: pi.status }
  }
  return null
}

/** Failed or abandoned PaymentIntents of this funnel session for this offer; see funnelChargeIdempotencyKey. */
async function countFailedChargeAttempts(
  stripe: Stripe,
  customerId: string,
  sid: string,
  offer: FunnelUpsellOffer,
  oneKey: boolean,
): Promise<number> {
  const recent = await stripe.paymentIntents.list({ customer: customerId, limit: 30 })
  return recent.data.filter((pi) => {
    const m = pi.metadata ?? {}
    return (
      m.funnel_sid === sid &&
      m.funnel_product === offer.product &&
      (oneKey || m.funnel_state === offer.state) &&
      (pi.status === 'requires_payment_method' || pi.status === 'canceled')
    )
  }).length
}

export const funnelBillingRoutes = new Hono()

funnelBillingRoutes.post('/funnel/subscribe', async (c) => {
  const parsed = subscribeSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ success: false, message: 'Invalid payload', code: 'invalid_payload' }, 400)
  }

  const plan = normalizeFunnelPlan(parsed.data.plan)
  if (!plan) {
    return c.json({ success: false, message: 'Unknown plan', code: 'unknown_plan' }, 400)
  }
  if (!parsed.data.consent.trim()) {
    return c.json({ success: false, message: 'Consent is required', code: 'consent_required' }, 400)
  }

  if (!isStripeConfigured()) {
    return c.json({ success: false, message: 'Payment is unavailable', code: 'stripe_unavailable' }, 503)
  }

  const resolved = await resolveBillingContext(parsed.data.token, getCookie(c, FUNNEL_COOKIE))
  if (!resolved.ok) {
    console.warn('[funnel] subscribe refused', { plan, code: resolved.code, status: resolved.status })
    return c.json({ success: false, message: resolved.message, code: resolved.code }, resolved.status)
  }
  const { ctx } = resolved
  console.log('[funnel] subscribe', { plan, flow: ctx.session.flow ?? null, sid: ctx.session.sid })

  const priceId = resolveMembershipPriceId(plan, ctx.session.flow)
  if (!priceId) {
    console.error('[funnel] subscribe refused: membership price is not configured', { plan })
    return c.json(
      {
        success: false,
        message: 'Membership price is not configured yet.',
        code: 'price_not_configured',
      },
      503,
    )
  }

  const ownPrice = ownPriceEnv(plan, ctx.session.flow)
  if (ownPrice) {
    // The flow has its own env var; refuse unless Stripe really holds an active monthly USD price of that amount.
    try {
      await assertMembershipPrice(priceId, membershipAmountCents(plan, ctx.session.flow), ownPrice)
    } catch (error) {
      console.error('[funnel] subscribe refused: membership price check failed', error)
      return c.json(
        { success: false, message: 'Membership price is not configured yet.', code: 'price_not_configured' },
        503,
      )
    }
  }

  const [recorded] = await db
    .select({ id: funnelConsents.id })
    .from(funnelConsents)
    .where(and(eq(funnelConsents.sid, ctx.session.sid), eq(funnelConsents.plan, plan)))
    .limit(1)
  // A retry after 3-D Secure re-posts the same consent; keep the first record.
  if (!recorded) await db.insert(funnelConsents).values({
    userId: ctx.userId,
    sid: ctx.session.sid,
    plan,
    consentText: parsed.data.consent.trim(),
    termsText: parsed.data.terms_accepted?.trim() || null,
    lang: parsed.data.lang ?? billingLocale(c, ctx.session),
    ip: clientIp(c),
    userAgent: c.req.header('user-agent') || undefined,
  })

  const existing = await findBlockingSubscription(ctx.customerId)
  if (existing) {
    const fresh = await getStripe().subscriptions.retrieve(existing.id, { expand: ['pending_setup_intent'] })
    const pendingAuth = pendingSetupAction(fresh)
    if (pendingAuth) return c.json(requiresActionPayload(pendingAuth))
    await linkStripeCustomer(ctx.userId, ctx.customerId, existing)
    // The first request may have stopped at 3-D Secure before scheduling the reminder; the upsert is idempotent.
    if (typeof fresh.trial_end === 'number') {
      try {
        await scheduleTrialChargeReminder({
          userId: ctx.userId,
          stripeSubscriptionId: fresh.id,
          email: ctx.email,
          amountCents: fresh.items.data[0]?.price.unit_amount ?? membershipAmountCents(plan, ctx.session.flow),
          trialEndUnix: fresh.trial_end,
          locale: billingLocale(c, ctx.session),
        })
      } catch (error) {
        console.error('[funnel] schedule reminder failed', error)
      }
    }
    return c.json(advanceResponse(c, ctx.session, nextStepAfterMembership(), { alreadySubscribed: true }))
  }

  const stripe = getStripe()
  const amountCents = membershipAmountCents(plan, ctx.session.flow)
  try {
    const created = await stripe.subscriptions.create(
      {
        customer: ctx.customerId,
        default_payment_method: ctx.paymentMethodId,
        items: [{ price: priceId }],
        trial_period_days: TRIAL_DAYS,
        payment_settings: { save_default_payment_method: 'on_subscription' },
        metadata: {
          funnel: 'membership',
          kit: ctx.session.kit,
          plan,
          funnel_sid: ctx.session.sid,
          userId: ctx.userId,
        },
        expand: ['latest_invoice.payment_intent', 'pending_setup_intent'],
      },
      { idempotencyKey: funnelSubscribeIdempotencyKey(ctx.session.sid, plan) },
    )

    const action = await subscriptionAction(created)
    if (action) return c.json(requiresActionPayload(action))
    if (created.status !== 'trialing' && created.status !== 'active') {
      return c.json(
        { success: false, message: `Subscription status: ${created.status}`, code: 'subscribe_incomplete' },
        400,
      )
    }

    await linkStripeCustomer(ctx.userId, ctx.customerId, created)

    const trialEnd =
      typeof created.trial_end === 'number'
        ? created.trial_end
        : Math.floor(Date.now() / 1000) + TRIAL_DAYS * 86400
    try {
      await scheduleTrialChargeReminder({
        userId: ctx.userId,
        stripeSubscriptionId: created.id,
        email: ctx.email,
        amountCents,
        trialEndUnix: trialEnd,
        locale: billingLocale(c, ctx.session),
      })
    } catch (error) {
      console.error('[funnel] schedule reminder failed', error)
    }

    return c.json(advanceResponse(c, ctx.session, nextStepAfterMembership()))
  } catch (error) {
    const authAction = authenticationRequiredAction(error)
    if (authAction) return c.json(requiresActionPayload(authAction))
    console.error('[funnel] subscribe failed', error)
    return c.json({ success: false, message: stripeErrorMessage(error), code: 'subscribe_failed' }, 400)
  }
})

funnelBillingRoutes.post('/funnel/charge', async (c) => {
  const parsed = chargeSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ success: false, message: 'Invalid payload', code: 'invalid_payload' }, 400)
  }

  // Unknown product / downsell without a downsell: refused before anything else. The same set of offers in every flow,
  // except the bundles of `/start-9-v2`: which session may buy it is checked below.
  if (
    !resolveFunnelUpsell(parsed.data.product, parsed.data.state) &&
    !resolveFunnelUpsell(parsed.data.product, parsed.data.state, 'start', 'nine_v2')
  ) {
    return c.json({ success: false, message: 'Unknown offer or price', code: 'unknown_offer' }, 400)
  }

  if (!isStripeConfigured()) {
    return c.json({ success: false, message: 'Payment is unavailable', code: 'stripe_unavailable' }, 503)
  }

  const resolved = await resolveBillingContext(parsed.data.token, getCookie(c, FUNNEL_COOKIE))
  if (!resolved.ok) {
    return c.json({ success: false, message: resolved.message, code: resolved.code }, resolved.status)
  }
  const { ctx } = resolved
  // The amount depends on the funnel flow of the session (the `sub_out_new` copy and `/start-9-v2` have their own upsell prices).
  const offer = resolveFunnelUpsell(parsed.data.product, parsed.data.state, ctx.session.flow, ctx.session.priceVariant)
  if (!offer) {
    return c.json({ success: false, message: 'Unknown offer or price', code: 'unknown_offer' }, 400)
  }
  const next = nextStepAfterUpsell(offer.product, ctx.session.flow, ctx.session.priceVariant)

  if (await ownsOffer(ctx.userId, offer.offerSlug)) {
    return c.json(advanceResponse(c, ctx.session, next, { alreadyPurchased: true }))
  }
  // A page opened before one of the two was bought: never charge for both, reload it with the remaining one.
  // A payment that comes back from 3-D Secure is already made and is recorded below.
  if (offer.product === 'claude_all' && !parsed.data.payment_intent) {
    const has = await Promise.all(['claude-work-bundle', 'mindora-ai-coach'].map((slug) => ownsOffer(ctx.userId, slug)))
    if (has.includes(true)) return c.json(advanceResponse(c, ctx.session, 'upsell_last', { offerChanged: true }))
  }

  // Account-last funnels show a consent checkbox next to the upsell button: keep what the visitor accepted, once per
  // session and offer (the 3-D Secure retry re-posts the same request).
  const acceptedText = parsed.data.terms_accepted?.trim()
  if (acceptedText) {
    const consentPlan = `upsell:${offer.product}:${offer.state}`
    const [recorded] = await db
      .select({ id: funnelConsents.id })
      .from(funnelConsents)
      .where(and(eq(funnelConsents.sid, ctx.session.sid), eq(funnelConsents.plan, consentPlan)))
      .limit(1)
    if (!recorded) {
      await db
        .insert(funnelConsents)
        .values({
          userId: ctx.userId,
          sid: ctx.session.sid,
          plan: consentPlan,
          consentText: acceptedText,
          termsText: acceptedText,
          lang: parsed.data.lang ?? billingLocale(c, ctx.session),
          ip: clientIp(c),
          userAgent: c.req.header('user-agent') || undefined,
        })
        .catch((error) => console.error('[funnel] upsell consent not recorded', error))
    }
  }

  const stripe = getStripe()
  // `/start-9-v2`: the full and the half price share one key, so two tabs cannot pay both for the same product. Stripe
  // refuses the second request (same key, other amount) and that tab simply moves on.
  const oneKey = ctx.session.priceVariant === 'nine_v2'
  const failedAttempts = parsed.data.payment_intent
    ? 0
    : await countFailedChargeAttempts(stripe, ctx.customerId, ctx.session.sid, offer, oneKey)
  const idempotencyKey = funnelChargeIdempotencyKey(ctx.session.sid, offer.product, oneKey ? 'offer' : offer.state, failedAttempts)

  try {
    let pi: Stripe.PaymentIntent
    if (parsed.data.payment_intent) {
      // Back from on-session 3-D Secure: verify the confirmed PaymentIntent belongs to this session and offer.
      pi = await stripe.paymentIntents.retrieve(parsed.data.payment_intent)
      const m = pi.metadata ?? {}
      if (
        m.funnel_sid !== ctx.session.sid ||
        m.funnel_product !== offer.product ||
        pi.amount !== offer.amountCents ||
        pi.customer !== ctx.customerId
      ) {
        return c.json({ success: false, message: 'Payment does not match this offer', code: 'payment_mismatch' }, 400)
      }
    } else {
      pi = await stripe.paymentIntents.create(
        {
          amount: offer.amountCents,
          currency: 'usd',
          customer: ctx.customerId,
          payment_method: ctx.paymentMethodId,
          payment_method_types: ['card'],
          off_session: true,
          confirm: true,
          metadata: {
            offerSlug: offer.offerSlug,
            userId: ctx.userId,
            funnel_product: offer.product,
            funnel_state: offer.state,
            funnel_sid: ctx.session.sid,
            amount_cents: String(offer.amountCents),
          },
        },
        { idempotencyKey },
      )
    }

    if (pi.status === 'requires_action' && pi.client_secret) {
      return c.json(
        requiresActionPayload({
          secret: pi.client_secret,
          intent: 'payment',
          id: pi.id,
          status: pi.status,
          paymentMethod: typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id,
        }),
      )
    }

    if (pi.status !== 'succeeded' && pi.status !== 'processing') {
      return c.json(
        { success: false, message: `Payment status: ${pi.status}`, code: 'payment_incomplete' },
        400,
      )
    }

    await recordPurchase(ctx.userId, offer.offerSlug)
    // Parallel requests share one PaymentIntent (idempotency key); count the purchase once.
    const [loggedPurchase] = await db
      .select({ id: upsellEvents.id })
      .from(upsellEvents)
      .where(
        and(
          eq(upsellEvents.userId, ctx.userId),
          eq(upsellEvents.offerSlug, offer.offerSlug),
          eq(upsellEvents.action, 'purchased'),
        ),
      )
      .limit(1)
    if (!loggedPurchase) {
      await db.insert(upsellEvents).values({
        userId: ctx.userId,
        offerSlug: offer.offerSlug,
        action: 'purchased',
        source: `funnel-${offer.state}`,
      })
    }

    return c.json(advanceResponse(c, ctx.session, next))
  } catch (error) {
    const authAction = authenticationRequiredAction(error)
    if (authAction) return c.json(requiresActionPayload(authAction))
    console.error('[funnel] charge failed', error)
    return c.json({ success: false, message: stripeErrorMessage(error), code: 'charge_failed' }, 400)
  }
})

const planSchema = z.object({
  token: z.string().min(1),
  minutes: z.coerce.number().refine((n) => n === 5 || n === 15 || n === 30),
})

/** `/start` onboarding: keep the chosen daily time as the account's pace (the platform's longest pace is 15 min). */
funnelBillingRoutes.post('/account/plan', async (c) => {
  const parsed = planSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Invalid payload', code: 'invalid_payload' }, 400)
  const session = verifyFunnelToken(parsed.data.token) || verifyFunnelToken(getCookie(c, FUNNEL_COOKIE))
  // Other funnels have no such endpoint; the session carries a user id only after the account was verified.
  if (!session || !isEntryFlow(session.flow) || session.recovery || (session.step !== 'onboard' && session.step !== 'done') || !session.userId) {
    return c.json({ error: 'Not available', code: 'not_available' }, 404)
  }
  const pacePreference = parsed.data.minutes === 5 ? 'spark' : 'ignite'
  await db.update(profiles).set({ pacePreference }).where(eq(profiles.userId, session.userId))
  return c.json({ ok: true })
})

const bindSchema = z.object({
  token: z.string().min(1),
  advance: z.boolean().optional(),
})

/** After OTP login on /account/verify: tie the funnel session to the signed-in user. */
funnelBillingRoutes.post('/funnel/bind', async (c) => {
  const parsed = bindSchema.safeParse(await c.req.json())
  if (!parsed.success) return c.json({ error: 'Invalid payload', code: 'invalid_payload' }, 400)
  const session = verifyFunnelToken(parsed.data.token) || verifyFunnelToken(getCookie(c, FUNNEL_COOKIE))
  if (!session) return c.json({ error: 'Funnel session expired', code: 'funnel_session_expired' }, 401)

  const sw = getCookie(c, 'sw_session')
  if (!sw) return c.json({ error: 'Not signed in', code: 'unauthorized' }, 401)
  const tokenHash = createHmac('sha256', loadEnv().SESSION_SECRET).update(sw).digest('hex')
  const [row] = await db
    .select({ userId: sessions.userId, email: users.email, name: users.name })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date())))
    .limit(1)
  if (!row) return c.json({ error: 'Not signed in', code: 'unauthorized' }, 401)

  // `/start`: the code may have confirmed another email than the paid one.
  const userId = await applyVerifiedEmail(session, row.userId)
  const [account] = userId === row.userId ? [row] : await db.select({ email: users.email, name: users.name }).from(users).where(eq(users.id, userId)).limit(1)

  // Signed in with the emailed code: the account is activated, so the "finish signing in" email is not needed.
  try {
    await cancelActivationEmails(userId)
  } catch (error) {
    console.error('[funnel] cancel activation email failed', error)
  }

  bumpFunnelCookie(
    c,
    { ...session, userId, email: account!.email, name: account!.name ?? session.name },
    // Activation is the last step of the "account last" flows (then onboard); elsewhere it is the first (then membership).
    parsed.data.advance ? (session.flow ? 'onboard' : 'membership') : session.step,
  )
  return c.json({ ok: true })
})
