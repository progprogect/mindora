import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { db } from '../db/index.js'
import { checkoutOffers } from '../db/schema.js'
import { findExistingAccess, sendExistingAccessEmail } from '../lib/funnelAccess.js'
import {
  createDollarCheckoutSession,
  createSubInCheckoutSession,
  PriceNotConfiguredError,
  publicOrigin,
} from '../lib/funnelCheckout.js'
import { setCentEntryCookie } from './funnelPages.js'
import { createCentPaymentIntent } from '../lib/centPayment.js'
import { FUNNEL_PRICE_VARIANTS } from '../lib/funnelVariant.js'
import { flowCancelPath, flowFunnelSource, landingCheckoutTarget, landingProduct, claudeCertProduct, quizProduct } from '../lib/funnelKits.js'
import { ALREADY_SUBSCRIBED_ERROR, findBlockingSubscription } from '../lib/subscription.js'
import { getStripe, isStripeConfigured, resolvePublishableKey } from '../lib/stripe.js'
import { loadEnv } from '../env.js'

const STRIPE_UNAVAILABLE = 'Payment is unavailable: Stripe is not configured.'

const DEFAULT_PERCENT_OFF = 50
const OFFER_TTL_MS = 24 * 60 * 60 * 1000

const sessionSchema = z.object({ sessionKey: z.string().min(1) })
const percentSchema = z.object({
  sessionKey: z.string().min(1),
  percentOff: z.number().int().min(0).max(100),
})
const trialSchema = z.object({
  email: z.string().min(1),
  productId: z.string().min(1),
  funnel: z.string().min(1),
})

const landingCheckoutSchema = z.object({
  variant: z.string().optional(),
  kit: z.string().optional(),
  /** Starter Kit Sub Out / Sub In (registration after the upsells). */
  flow: z.enum(['sub_out', 'sub_in', 'sub_out_new', 'start']).optional(),
  /** Price variant of the Sub Out funnel (e.g. `offer`); the landing reads it from `window.FUNNEL.priceVariant`. */
  price_variant: z.enum(FUNNEL_PRICE_VARIANTS).optional(),
  name: z.string().trim().max(200).optional(),
  email: z.string().trim().max(320).optional(),
  block: z.string().optional(),
  exit_bonus: z.boolean().optional(),
  lang: z.enum(['en', 'ru']).optional().default('en'),
  utm: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
})

const quizCheckoutSchema = z.object({
  quiz: z.enum(['claudecert', 'challenge']),
  quiz_session_id: z.string().max(100).optional(),
  name: z.string().max(200).optional(),
  email: z.string().max(320).optional(),
  lang: z.enum(['en', 'ru']).optional().default('en'),
  utm: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
})

const centPaymentSchema = z.object({
  quiz: z.literal('claudecert'),
  variant: z.literal('cent').optional(),
  quiz_session_id: z.string().max(100).optional(),
  name: z.string().max(200).optional(),
  email: z.string().trim().max(320),
  lang: z.enum(['en', 'ru']).optional().default('en'),
  utm: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
})

async function findOrCreateCustomer(email: string, funnel: string, productId: string) {
  const stripe = getStripe()
  const search = await stripe.customers.search({ query: `email:"${email.replace(/"/g, '')}"` })
  if (search.data[0]) return search.data[0]
  return stripe.customers.create({
    email,
    metadata: { funnel, productId },
  })
}

export const checkoutRoutes = new Hono()

/** Publishable key for Stripe.js, read at runtime so it always matches the server's secret key. */
checkoutRoutes.get('/stripe/config', (c) => {
  const env = loadEnv()
  const result = resolvePublishableKey(env.STRIPE_SECRET_KEY, env.STRIPE_PUBLISHABLE_KEY || process.env.VITE_STRIPE_PUBLISHABLE_KEY || '')
  c.header('Cache-Control', 'no-store')
  if (!result.ok) {
    console.error(`[stripe] /stripe/config: ${result.reason} (set STRIPE_PUBLISHABLE_KEY to the pk_ key of the same mode as STRIPE_SECRET_KEY)`)
    return c.json({ error: STRIPE_UNAVAILABLE }, 503)
  }
  return c.json({ publishableKey: result.key })
})

checkoutRoutes.post('/checkout/offer', async (c) => {
  const parsed = sessionSchema.safeParse(await c.req.json())
  if (!parsed.success) return c.json({ error: 'Invalid payload' }, 400)
  const { sessionKey } = parsed.data
  const now = Date.now()
  const [existing] = await db.select().from(checkoutOffers).where(eq(checkoutOffers.sessionKey, sessionKey)).limit(1)
  if (existing && existing.expiresAt.getTime() > now) {
    return c.json({ percentOff: existing.percentOff })
  }
  if (existing) {
    await db
      .update(checkoutOffers)
      .set({
        percentOff: DEFAULT_PERCENT_OFF,
        expiresAt: new Date(now + OFFER_TTL_MS),
      })
      .where(eq(checkoutOffers.id, existing.id))
  } else {
    await db.insert(checkoutOffers).values({
      sessionKey,
      percentOff: DEFAULT_PERCENT_OFF,
      expiresAt: new Date(now + OFFER_TTL_MS),
    })
  }
  return c.json({ percentOff: DEFAULT_PERCENT_OFF })
})

checkoutRoutes.post('/checkout/offer/percent', async (c) => {
  const parsed = percentSchema.safeParse(await c.req.json())
  if (!parsed.success) return c.json({ error: 'Invalid payload' }, 400)
  const { sessionKey, percentOff } = parsed.data
  const now = Date.now()
  const [existing] = await db.select().from(checkoutOffers).where(eq(checkoutOffers.sessionKey, sessionKey)).limit(1)
  if (existing) {
    await db
      .update(checkoutOffers)
      .set({ percentOff, expiresAt: new Date(now + OFFER_TTL_MS) })
      .where(eq(checkoutOffers.id, existing.id))
  } else {
    await db.insert(checkoutOffers).values({
      sessionKey,
      percentOff,
      expiresAt: new Date(now + OFFER_TTL_MS),
    })
  }
  return c.json({ percentOff })
})

export function appendUtmMetadata(
  metadata: Record<string, string>,
  utm: string | Record<string, string> | undefined,
) {
  if (!utm) return
  if (typeof utm === 'string') {
    const params = new URLSearchParams(utm.startsWith('?') ? utm.slice(1) : utm)
    for (const [key, value] of params.entries()) {
      if (key.startsWith('utm_') && value) metadata[key.slice(0, 40)] = value.slice(0, 500)
    }
    return
  }
  for (const [key, value] of Object.entries(utm)) {
    if (value) metadata[key.slice(0, 40)] = String(value).slice(0, 500)
  }
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

checkoutRoutes.post('/checkout', async (c) => {
  const parsed = landingCheckoutSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Invalid payload' }, 400)
  const target = landingCheckoutTarget({
    kit: parsed.data.kit,
    variant: parsed.data.variant,
    flow: parsed.data.flow,
    priceVariant: parsed.data.price_variant,
  })
  if (!target) return c.json({ error: 'Unknown funnel kit' }, 400)
  const { kit, flow, priceVariant } = target
  if (!isStripeConfigured()) return c.json({ error: STRIPE_UNAVAILABLE }, 503)
  const product = landingProduct(kit)
  const lang = parsed.data.lang
  const metadata: Record<string, string> = {
    kit,
    lang,
    funnel: flow ? flowFunnelSource(flow, priceVariant) : product.funnelSource,
  }
  if (flow) metadata.flow = flow
  if (priceVariant) metadata.price_variant = priceVariant
  if (parsed.data.block) metadata.block = parsed.data.block
  if (parsed.data.exit_bonus) metadata.exit_bonus = '1'
  appendUtmMetadata(metadata, parsed.data.utm)
  try {
    if (flow === 'sub_in') {
      const email = (parsed.data.email ?? '').toLowerCase()
      const name = parsed.data.name ?? ''
      if (!EMAIL_SHAPE.test(email) || !name) return c.json({ error: 'Name and email are required' }, 400)
      // Already a member: no second subscription or $1 charge; email them a way in instead.
      const access = await findExistingAccess(email)
      if (access && (access.hasKit || access.hasSubscription)) {
        await sendExistingAccessEmail({ email, access, kit, flow, lang, origin: publicOrigin(c) })
        return c.json({ error: 'already_member', code: 'already_member' }, 409)
      }
      const { url } = await createSubInCheckoutSession({
        c,
        kit,
        productName: product.name,
        productDescription: product.description,
        lang,
        cancelPath: flowCancelPath(flow),
        metadata,
        email,
        name,
      })
      return c.json({ url })
    }
    const { url } = await createDollarCheckoutSession({
      c,
      kit,
      productName: product.name,
      productDescription: product.description,
      lang,
      cancelPath: flow ? flowCancelPath(flow, priceVariant) : product.cancelPath,
      metadata,
      flow,
      priceVariant,
    })
    return c.json({ url })
  } catch (error) {
    if (error instanceof PriceNotConfiguredError) return c.json({ error: error.message }, 503)
    const message = error instanceof Error ? error.message : 'Stripe request failed'
    return c.json({ error: message }, 502)
  }
})

/** `-long` quiz variants: $1 one-time Checkout, no subscription. Original quiz routes keep trial-intent. */
checkoutRoutes.post('/quiz/checkout', async (c) => {
  const parsed = quizCheckoutSchema.safeParse(await c.req.json())
  if (!parsed.success) return c.json({ error: 'Invalid payload' }, 400)
  if (!isStripeConfigured()) return c.json({ error: STRIPE_UNAVAILABLE }, 503)
  const { quiz, lang } = parsed.data
  // The Claude quiz is the $4.99 account-last funnel; the 28-day one stays at $1.
  const flow = quiz === 'claudecert' ? ('claude_cert' as const) : undefined
  const priceVariant = flow ? ('offer' as const) : undefined
  const certProduct = flow ? claudeCertProduct(lang) : undefined
  const product = certProduct ?? quizProduct(quiz)
  const email = parsed.data.email?.trim()
  const name = parsed.data.name?.trim()
  const quizSessionId = parsed.data.quiz_session_id?.trim()
  const metadata: Record<string, string> = {
    kit: quiz,
    quiz,
    variant: 'oneoff',
    lang,
    funnel: product.funnelSource,
  }
  if (flow) Object.assign(metadata, { flow, price_variant: priceVariant })
  if (quizSessionId) metadata.quiz_session_id = quizSessionId
  if (name) metadata.name = name.slice(0, 200)
  appendUtmMetadata(metadata, parsed.data.utm)
  try {
    const { url } = await createDollarCheckoutSession({
      c,
      kit: quiz,
      productName: product.name,
      productDescription: product.description,
      lang,
      productImage: certProduct?.image,
      cancelPath: product.cancelPath,
      flow,
      priceVariant,
      metadata,
      email: email || undefined,
      name: name || undefined,
      quizSessionId: quizSessionId || undefined,
    })
    return c.json({ url })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Stripe request failed'
    return c.json({ error: message }, 502)
  }
})

/** `-long-cent`: $4.99 PaymentIntent for the on-page payment window (card, Apple Pay, Google Pay). */
checkoutRoutes.post('/quiz/payment-intent', async (c) => {
  const parsed = centPaymentSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success || !EMAIL_SHAPE.test(parsed.data.email)) return c.json({ error: 'Invalid payload' }, 400)
  if (!isStripeConfigured()) return c.json({ error: STRIPE_UNAVAILABLE }, 503)
  const { lang, utm } = parsed.data
  const metadata: Record<string, string> = {}
  appendUtmMetadata(metadata, utm)
  try {
    const { clientSecret, token, returnUrl, paymentIntentId } = await createCentPaymentIntent({
      origin: publicOrigin(c),
      lang,
      email: parsed.data.email,
      name: parsed.data.name?.trim() || undefined,
      quizSessionId: parsed.data.quiz_session_id?.trim() || undefined,
      metadata,
    })
    setCentEntryCookie(c)
    return c.json({ client_secret: clientSecret, payment_intent_id: paymentIntentId, token, return_url: returnUrl })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Stripe request failed'
    return c.json({ error: message }, 502)
  }
})

checkoutRoutes.post('/checkout/trial-intent', async (c) => {
  const parsed = trialSchema.safeParse(await c.req.json())
  if (!parsed.success) return c.json({ error: 'Invalid payload' }, 400)
  if (!isStripeConfigured()) return c.json({ error: STRIPE_UNAVAILABLE }, 503)
  const { email, productId, funnel } = parsed.data
  try {
    const customer = await findOrCreateCustomer(email, funnel, productId)
    const blocking = await findBlockingSubscription(customer.id)
    if (blocking) {
      return c.json({ error: ALREADY_SUBSCRIBED_ERROR }, 409)
    }
    const stripe = getStripe()
    const paymentIntent = await stripe.paymentIntents.create({
      amount: 100,
      currency: 'usd',
      customer: customer.id,
      payment_method_types: ['card'],
      setup_future_usage: 'off_session',
      metadata: { funnel, productId, email },
    })
    if (!paymentIntent.client_secret) {
      return c.json({ error: 'Stripe did not return a client secret' }, 502)
    }
    return c.json({ clientSecret: paymentIntent.client_secret })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Stripe request failed'
    return c.json({ error: message }, 502)
  }
})
