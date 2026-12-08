import type { Context } from 'hono'
import { loadEnv } from '../env.js'
import { withLocalePrefix } from './localePath.js'
import { resolveMembershipPriceId } from './funnelOffers.js'
import {
  createFunnelSession,
  type FunnelFlow,
  type FunnelKit,
  signFunnelToken,
} from './funnelToken.js'
import { kitPricing, type FunnelPriceVariant } from './funnelVariant.js'
import { getStripe } from './stripe.js'

export function publicOrigin(c: Context): string {
  const configured = loadEnv().PUBLIC_ORIGIN.replace(/\/$/, '')
  if (configured) return configured
  const url = new URL(c.req.url)
  const proto = c.req.header('x-forwarded-proto') || url.protocol.replace(':', '')
  const host = c.req.header('x-forwarded-host') || c.req.header('host') || url.host
  return `${proto}://${host}`
}

export async function createDollarCheckoutSession(input: {
  c: Context
  kit: FunnelKit
  productName: string
  productDescription: string
  lang: 'en' | 'ru'
  cancelPath: string
  metadata: Record<string, string>
  email?: string
  name?: string
  quizSessionId?: string
  /** Account-last funnel (Sub Out): lands on the Mindora Academy page; verification comes after the upsells. */
  flow?: FunnelFlow
  /** Price variant of the Sub Out funnel (e.g. `offer` = $4.99); omitted for the original $1 funnel. */
  priceVariant?: FunnelPriceVariant
  /** Public path of the product picture on the Checkout page. */
  productImage?: string
}): Promise<{ url: string; token: string; sessionId: string }> {
  const stripe = getStripe()
  const origin = publicOrigin(input.c)
  const priceVariant = input.flow ? input.priceVariant : undefined
  const session = createFunnelSession({
    kit: input.kit,
    priceVariant,
    step: input.flow ? 'membership' : 'verify',
    email: input.email,
    name: input.name,
    quizSessionId: input.quizSessionId,
    lang: input.lang,
    flow: input.flow,
  })
  const token = signFunnelToken(session)
  const returnPath = input.flow ? '/account/membership' : '/account/verify'
  // A price variant ($4.99) is named in the address after payment: the GTM purchase trigger matches on it.
  const priceParam = priceVariant ? `price=${kitPricing(priceVariant).value}&` : ''
  const verifyPath = withLocalePrefix(input.lang, `${returnPath}?${priceParam}token=${encodeURIComponent(token)}&session_id={CHECKOUT_SESSION_ID}`)
  const successUrl = `${origin}${verifyPath}`
  const cancelSep = input.cancelPath.includes('?') ? '&' : '?'
  const cancelPath = withLocalePrefix(input.lang, input.cancelPath)
  const cancelUrl = `${origin}${cancelPath}${cancelSep}cancelled=1`

  const checkout = await stripe.checkout.sessions.create({
    mode: 'payment',
    // Card only: Link adds a "Save my information" opt-in checkbox; the card is saved via setup_future_usage below.
    payment_method_types: ['card'],
    customer_creation: 'always',
    customer_email: input.email || undefined,
    locale: input.lang,
    // Card + Apple Pay only: hide Link and its "Save my information" box.
    wallet_options: { link: { display: 'never' } },
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: kitPricing(priceVariant).cents,
          product_data: {
            name: input.productName,
            description: input.productDescription,
            ...(input.productImage ? { images: [`${origin}${input.productImage}`] } : {}),
          },
        },
      },
    ],
    payment_intent_data: {
      setup_future_usage: 'off_session',
      metadata: {
        ...input.metadata,
        kit: input.kit,
        funnel_token_sid: session.sid,
      },
    },
    metadata: {
      ...input.metadata,
      kit: input.kit,
      lang: input.lang,
      funnel_sid: session.sid,
      ...(input.flow ? { flow: input.flow } : {}),
      ...(priceVariant ? { price_variant: priceVariant } : {}),
    },
    success_url: successUrl,
    cancel_url: cancelUrl,
  })

  if (!checkout.url) {
    throw new Error('Stripe Checkout Session did not return a URL')
  }

  return { url: checkout.url, token, sessionId: checkout.id }
}

export class PriceNotConfiguredError extends Error {
  constructor(message = 'Membership price is not configured yet.') {
    super(message)
  }
}

/** Mindora Academy PRO: $49.99 per month. A wrong env price must never be billed under that name. */
const ACADEMY_UNIT_AMOUNT = 4999
const verifiedAcademyPrices = new Set<string>()

async function assertAcademyPrice(priceId: string): Promise<void> {
  return assertMembershipPrice(priceId, ACADEMY_UNIT_AMOUNT, 'STRIPE_MONTHLY_4999_PRICE_ID')
}

/** Throws unless `priceId` is an active monthly USD Stripe price of exactly `cents` (`sub_out_new` uses $69). */
export async function assertMembershipPrice(priceId: string, cents: number, envName: string): Promise<void> {
  const cacheKey = `${priceId}:${cents}`
  if (verifiedAcademyPrices.has(cacheKey)) return
  let price
  try {
    price = await getStripe().prices.retrieve(priceId)
  } catch (error) {
    // A mistyped / foreign-mode price id: refuse with the generic message instead of leaking Stripe's text to the browser.
    console.error('[funnel] Academy price lookup failed', priceId, error)
    throw new PriceNotConfiguredError()
  }
  if (
    !price.active ||
    price.currency !== 'usd' ||
    price.unit_amount !== cents ||
    price.recurring?.interval !== 'month' ||
    price.recurring.interval_count !== 1
  ) {
    throw new PriceNotConfiguredError(
      `${envName} must be an active $${(cents / 100).toFixed(2)} monthly USD price (got ${price.unit_amount} ${price.currency}).`,
    )
  }
  verifiedAcademyPrices.add(cacheKey)
}

/**
 * Sub In: ONE Checkout with two lines — the $1 kit and Mindora Academy PRO shown as $0.00 (the 3-day trial
 * subscription, $49.99/month afterwards, is created by the webhook). The visitor's name and email come from the
 * landing form, so the funnel token already knows both. The card is saved by the payment and reused by the
 * one-click upsells and the trial subscription; the account is created by the `checkout.session.completed` webhook.
 */
export async function createSubInCheckoutSession(input: {
  c: Context
  kit: FunnelKit
  productName: string
  productDescription: string
  lang: 'en' | 'ru'
  cancelPath: string
  metadata: Record<string, string>
  email: string
  name: string
}): Promise<{ url: string; token: string; sessionId: string }> {
  const priceId = resolveMembershipPriceId('main')
  if (!priceId) throw new PriceNotConfiguredError()
  await assertAcademyPrice(priceId)

  const stripe = getStripe()
  const origin = publicOrigin(input.c)
  const session = createFunnelSession({
    kit: input.kit,
    flow: 'sub_in',
    step: 'upsell_prompts',
    email: input.email,
    name: input.name,
    lang: input.lang,
  })
  const token = signFunnelToken(session)
  const successPath = withLocalePrefix(
    input.lang,
    `/account/upsell?step=prompts&token=${encodeURIComponent(token)}&session_id={CHECKOUT_SESSION_ID}`,
  )
  const cancelSep = input.cancelPath.includes('?') ? '&' : '?'
  const cancelUrl = `${origin}${withLocalePrefix(input.lang, input.cancelPath)}${cancelSep}cancelled=1`
  const metadata = {
    ...input.metadata,
    kit: input.kit,
    lang: input.lang,
    flow: 'sub_in',
    funnel_sid: session.sid,
    name: input.name.slice(0, 200),
    email: input.email,
  }

  // Stripe collapses a long line description behind a chevron: the short start stays visible, the whole text opens on
  // click. The client's mock-up puts the subscription terms ("3 days free, then $49.99 per month") in that opened text,
  // and nowhere else on the Checkout.
  const proDescription =
    input.lang === 'ru'
      ? 'Полный доступ к Mindora Academy PRO: 40+ курсов в 5 направлениях (AI, бизнес, карьера, мышление, здоровье), персональный план обучения, сертификаты, серии и XP, новые курсы каждый месяц. Бесплатный доступ на 3 дня, далее $49.99 в месяц. Отмена в любой момент в один клик в кабинете.'
      : 'Full access to Mindora Academy PRO: 40+ courses in 5 paths (AI, business, career, mindset, health), a personal learning plan, certificates, streaks and XP, new courses every month. Free access for 3 days, then $49.99 per month. Cancel anytime in one click in your account.'
  const checkout = await stripe.checkout.sessions.create({
    // `payment` mode on purpose: Stripe's subscription Checkout always prints "3 days free", "$49.99 / month after" and
    // "Pay and start trial". The client wants "$1.00 today" with Academy PRO as a $0.00 line, so the trial
    // subscription is created by the webhook right after the $1 payment, on the card saved here.
    mode: 'payment',
    payment_method_types: ['card'],
    customer_creation: 'always',
    customer_email: input.email,
    locale: input.lang,
    wallet_options: { link: { display: 'never' } },
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: 100,
          product_data: { name: input.productName, description: input.productDescription },
        },
      },
      {
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: 0,
          product_data: { name: 'Mindora Academy PRO', description: proDescription },
        },
      },
    ],
    payment_intent_data: {
      setup_future_usage: 'off_session',
      metadata: { ...metadata, funnel_token_sid: session.sid },
    },
    custom_text: {
      submit: {
        message: 'Your card is saved securely for optional one-click add-ons on the next pages.',
      },
    },
    metadata,
    success_url: `${origin}${successPath}`,
    cancel_url: cancelUrl,
  })

  if (!checkout.url) {
    throw new Error('Stripe Checkout Session did not return a URL')
  }
  return { url: checkout.url, token, sessionId: checkout.id }
}
