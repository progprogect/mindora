import type Stripe from 'stripe'
import { withLocalePrefix } from './localePath.js'
import { claudeCertProduct } from './funnelKits.js'
import { createFunnelSession, signFunnelToken } from './funnelToken.js'
import { kitPricing } from './funnelVariant.js'
import { getStripe } from './stripe.js'

/**
 * `/quiz/claude-ai-certification-long-cent`: the same $4.99 account-last funnel as `-long` (flow `claude_cert`,
 * price variant `offer`), but paid in an on-page Stripe Elements window instead of hosted Checkout.
 * The variant is only reported in metadata (`variant: 'cent'`); every later step behaves like `-long`.
 */
export const CENT_VARIANT = 'cent'
export const CENT_QUIZ_PATH = '/quiz/claude-ai-certification-long-cent'

/** Kind of PI id that stands in for a Checkout Session id (fulfilment claims, `?session_id=` of the GTM trigger). */
export const isPaymentIntentId = (value: unknown): value is string => typeof value === 'string' && value.startsWith('pi_')

export type CentPaymentInput = {
  origin: string
  lang: 'en' | 'ru'
  email: string
  name?: string
  quizSessionId?: string
  metadata?: Record<string, string>
}

export async function createCentPaymentIntent(
  input: CentPaymentInput,
): Promise<{ clientSecret: string; paymentIntentId: string; token: string; returnUrl: string }> {
  const stripe = getStripe()
  const product = claudeCertProduct(input.lang)
  const pricing = kitPricing('offer')
  const session = createFunnelSession({
    kit: 'claudecert',
    priceVariant: 'offer',
    step: 'membership',
    email: input.email,
    name: input.name,
    quizSessionId: input.quizSessionId,
    lang: input.lang,
    flow: 'claude_cert',
  })
  const token = signFunnelToken(session)
  // `price=` and `session_id=` keep the GTM purchase trigger of `-long` working: the PaymentIntent id is the transaction id.
  const returnPath = (paymentIntentId: string) =>
    `/account/membership?price=${pricing.value}&token=${encodeURIComponent(token)}&session_id=${paymentIntentId}`

  const metadata: Record<string, string> = {
    ...input.metadata,
    kit: 'claudecert',
    quiz: 'claudecert',
    variant: CENT_VARIANT,
    flow: 'claude_cert',
    price_variant: 'offer',
    lang: input.lang,
    funnel: product.funnelSource,
    funnel_sid: session.sid,
    funnel_token_sid: session.sid,
    email: input.email,
  }
  if (input.name) metadata.name = input.name.slice(0, 200)
  if (input.quizSessionId) metadata.quiz_session_id = input.quizSessionId

  // No idempotency keys: every call carries a fresh funnel sid, so a reload / re-open would be refused by Stripe as a
  // changed request. The page opens one intent per visit; an unpaid one left behind is harmless.
  const customer = await stripe.customers.create(
    { email: input.email, ...(input.name ? { name: input.name } : {}), metadata: { funnel: product.funnelSource, variant: CENT_VARIANT } },
  )
  const intent = await stripe.paymentIntents.create(
    {
      amount: pricing.cents,
      currency: 'usd',
      customer: customer.id,
      // Card covers Apple Pay and Google Pay; no PayPal / Link in this funnel.
      payment_method_types: ['card'],
      setup_future_usage: 'off_session',
      description: product.name,
      receipt_email: input.email,
      statement_descriptor_suffix: 'MINDORA ACADEMY',
      metadata,
    },
  )
  if (!intent.client_secret) throw new Error('Stripe did not return a client secret')
  const origin = input.origin.replace(/\/$/, '')
  return {
    clientSecret: intent.client_secret,
    paymentIntentId: intent.id,
    token,
    returnUrl: `${origin}${withLocalePrefix(input.lang, returnPath(intent.id))}`,
  }
}

/**
 * A paid PaymentIntent shaped like the Checkout Session the kit fulfilment already understands: its id stands in for
 * the session id, so claims / grants / retries all key on the PaymentIntent and need no second code path.
 */
export function paymentIntentAsCheckoutSession(intent: Stripe.PaymentIntent, email?: string): Stripe.Checkout.Session {
  const metadata = intent.metadata ?? {}
  const address = (email || metadata.email || intent.receipt_email || '').trim()
  return {
    id: intent.id,
    object: 'checkout.session',
    mode: 'payment',
    payment_status: intent.status === 'succeeded' ? 'paid' : 'unpaid',
    customer: typeof intent.customer === 'string' ? intent.customer : (intent.customer?.id ?? null),
    payment_intent: intent.id,
    subscription: null,
    amount_total: intent.amount_received || intent.amount,
    created: intent.created,
    customer_email: address || null,
    customer_details: { email: address || null, name: metadata.name || null },
    metadata,
  } as unknown as Stripe.Checkout.Session
}

export const isCentPaymentIntent = (metadata: Record<string, string> | null | undefined) =>
  metadata?.variant === CENT_VARIANT && metadata?.flow === 'claude_cert'
