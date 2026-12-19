import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type Stripe from 'stripe'

process.env.STRIPE_SECRET_KEY ||= 'sk_test_stub'
process.env.SESSION_SECRET ||= 'test-session-secret-test-session-secret'

const {
  CENT_VARIANT,
  createCentPaymentIntent,
  isCentPaymentIntent,
  isPaymentIntentId,
  paymentIntentAsCheckoutSession,
} = await import('./centPayment.js')
const { getStripe } = await import('./stripe.js')
const { verifyFunnelToken } = await import('./funnelToken.js')

describe('-long-cent: PaymentIntent of the on-page payment window', () => {
  const calls = { customers: [] as any[], intents: [] as any[] }
  const stripe = getStripe() as unknown as Record<string, any>
  stripe.customers.create = async (...args: unknown[]) => {
    calls.customers.push(args)
    return { id: 'cus_stub' }
  }
  stripe.paymentIntents.create = async (...args: unknown[]) => {
    calls.intents.push(args)
    return { id: 'pi_stub', client_secret: 'pi_stub_secret_x' }
  }

  it('charges $4.99, saves the card and keeps `-long` metadata plus the cent variant', async () => {
    const out = await createCentPaymentIntent({
      origin: 'https://www.mindoraacademy.com/',
      lang: 'ru',
      email: 'buyer@example.com',
      name: 'Ann',
      quizSessionId: 'qs_1',
      metadata: { utm_source: 'fb' },
    })
    const [params, options] = calls.intents[0]
    assert.equal(options, undefined, 'no idempotency key: a re-opened window sends a new sid')
    assert.equal(params.amount, 499)
    assert.equal(params.currency, 'usd')
    assert.equal(params.customer, 'cus_stub')
    assert.equal(params.setup_future_usage, 'off_session')
    assert.deepEqual(params.payment_method_types, ['card'])
    assert.equal(params.description, 'Mindora: план по Claude AI + сертификат')
    assert.equal(params.metadata.variant, CENT_VARIANT)
    assert.equal(params.metadata.flow, 'claude_cert')
    assert.equal(params.metadata.kit, 'claudecert')
    assert.equal(params.metadata.price_variant, 'offer')
    assert.equal(params.metadata.utm_source, 'fb')
    assert.equal(out.clientSecret, 'pi_stub_secret_x')

    const token = verifyFunnelToken(out.token)!
    assert.equal(token.flow, 'claude_cert')
    assert.equal(token.step, 'membership')
    assert.equal(token.priceVariant, 'offer')
    assert.equal(params.metadata.funnel_sid, token.sid)
  })

  it('returns to membership with the PaymentIntent id in `session_id`, where the GTM purchase trigger reads it', async () => {
    const { returnUrl } = await createCentPaymentIntent({ origin: 'https://x.test', lang: 'en', email: 'a@b.co' })
    const url = new URL(returnUrl)
    assert.equal(url.pathname, '/en/account/membership')
    assert.equal(url.searchParams.get('session_id'), 'pi_stub')
    assert.equal(url.searchParams.get('price'), '4.99')
    assert.ok(url.searchParams.get('token'))
  })

  it('recognises only cent PaymentIntents', () => {
    assert.equal(isCentPaymentIntent({ variant: 'cent', flow: 'claude_cert' }), true)
    assert.equal(isCentPaymentIntent({ variant: 'oneoff', flow: 'claude_cert' }), false)
    assert.equal(isCentPaymentIntent({ variant: 'cent' }), false)
    assert.equal(isCentPaymentIntent(undefined), false)
    assert.equal(isPaymentIntentId('pi_123'), true)
    assert.equal(isPaymentIntentId('cs_live_123'), false)
  })

  it('shapes a paid PaymentIntent like the Checkout Session the kit fulfilment reads', () => {
    const session = paymentIntentAsCheckoutSession({
      id: 'pi_1',
      status: 'succeeded',
      customer: 'cus_1',
      amount: 499,
      amount_received: 499,
      created: 1_700_000_000,
      metadata: { email: 'buyer@example.com', name: 'Ann', kit: 'claudecert' },
    } as unknown as Stripe.PaymentIntent)
    assert.equal(session.id, 'pi_1')
    assert.equal(session.payment_intent, 'pi_1')
    assert.equal(session.customer, 'cus_1')
    assert.equal(session.subscription, null)
    assert.equal(session.amount_total, 499)
    assert.equal(session.customer_details?.email, 'buyer@example.com')
    assert.equal(session.customer_details?.name, 'Ann')
    assert.equal(session.payment_status, 'paid')
  })
})

describe('resolvePublishableKey', () => {
  it('accepts a key of the same mode as the secret key', async () => {
    const { resolvePublishableKey } = await import('./stripe.js')
    assert.deepEqual(resolvePublishableKey('sk_live_x', 'pk_live_y'), { ok: true, key: 'pk_live_y' })
    assert.deepEqual(resolvePublishableKey('sk_test_x', 'pk_test_y'), { ok: true, key: 'pk_test_y' })
  })

  it('rejects a missing key and a key of the other mode', async () => {
    const { resolvePublishableKey } = await import('./stripe.js')
    assert.deepEqual(resolvePublishableKey('sk_live_x', ''), { ok: false, reason: 'missing' })
    assert.deepEqual(resolvePublishableKey('sk_live_x', 'pk_test_y'), { ok: false, reason: 'mode_mismatch' })
    assert.deepEqual(resolvePublishableKey('sk_test_x', 'pk_live_y'), { ok: false, reason: 'mode_mismatch' })
  })
})
