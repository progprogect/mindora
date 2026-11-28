import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type Stripe from 'stripe'

process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_stub'
process.env.STRIPE_MONTHLY_1999_PRICE_ID = 'price_retention_1999'
process.env.SESSION_SECRET ||= 'unit-test-secret-at-least-16'

const { retentionOfferState, BillingError, recordClientCancelEvent, CLIENT_CANCEL_EVENTS } = await import('./subscription.js')
const { subscriptionRoutes } = await import('../routes/subscription.js')

type Item = { id?: string; price: { id: string; unit_amount: number; recurring: { interval: string; interval_count: number } } }

const regular: Item = {
  id: 'si_1',
  price: { id: 'price_regular_4999', unit_amount: 4999, recurring: { interval: 'month', interval_count: 1 } },
}

function stripeSub(over: Record<string, unknown> = {}, items: Item[] = [regular]): Stripe.Subscription {
  return { id: 'sub_1', status: 'trialing', cancel_at_period_end: false, items: { data: items }, ...over } as unknown as Stripe.Subscription
}

describe('retentionOfferState: who gets the $19.99 cancel offer', () => {
  it('trialing on the regular $49.99 monthly price: available', () => {
    assert.equal(retentionOfferState(stripeSub(), null), 'available')
  })

  it('trialing on the $69 monthly price of the sub_out_new funnel: available', () => {
    const sixtyNine: Item = { id: 'si_69', price: { id: 'price_69', unit_amount: 6900, recurring: { interval: 'month', interval_count: 1 } } }
    assert.equal(retentionOfferState(stripeSub({}, [sixtyNine]), null), 'available')
    assert.equal(retentionOfferState(stripeSub({ status: 'active' }, [sixtyNine]), null), 'available')
  })

  it('active (already paid $49.99): available', () => {
    assert.equal(retentionOfferState(stripeSub({ status: 'active' }), null), 'available')
  })

  it('already accepted once: used (local flag or already on the offer price)', () => {
    assert.equal(retentionOfferState(stripeSub(), new Date()), 'used')
    const onOffer: Item = { id: 'si_1', price: { id: 'price_retention_1999', unit_amount: 1999, recurring: { interval: 'month', interval_count: 1 } } }
    assert.equal(retentionOfferState(stripeSub({}, [onOffer]), null), 'used')
  })

  it('not offered when the subscription is not live', () => {
    for (const status of ['past_due', 'unpaid', 'incomplete', 'canceled']) {
      assert.equal(retentionOfferState(stripeSub({ status }), null), 'unavailable', status)
    }
  })

  it('not offered when a cancellation is already scheduled', () => {
    assert.equal(retentionOfferState(stripeSub({ cancel_at_period_end: true }), null), 'unavailable')
  })

  it('not offered with a coupon (it would stack: $15.99 instead of $19.99)', () => {
    assert.equal(retentionOfferState(stripeSub({ discount: { id: 'di_1' } }), null), 'unavailable')
    assert.equal(retentionOfferState(stripeSub({ discounts: ['di_1'] }), null), 'unavailable')
  })

  it('not offered on other prices or shapes: $29.99 downsell, annual, two lines', () => {
    const downsell: Item = { id: 'si_2', price: { id: 'p_2999', unit_amount: 2999, recurring: { interval: 'month', interval_count: 1 } } }
    const annual: Item = { id: 'si_3', price: { id: 'p_annual', unit_amount: 4999, recurring: { interval: 'year', interval_count: 1 } } }
    const quarterly: Item = { id: 'si_4', price: { id: 'p_q', unit_amount: 4999, recurring: { interval: 'month', interval_count: 3 } } }
    assert.equal(retentionOfferState(stripeSub({}, [downsell]), null), 'unavailable')
    assert.equal(retentionOfferState(stripeSub({}, [annual]), null), 'unavailable')
    assert.equal(retentionOfferState(stripeSub({}, [quarterly]), null), 'unavailable')
    assert.equal(retentionOfferState(stripeSub({}, [regular, downsell]), null), 'unavailable')
    assert.equal(retentionOfferState(stripeSub({}, []), null), 'unavailable')
  })
})

describe('cancel-flow events', () => {
  it('the browser may report only three events; server events are refused', async () => {
    assert.deepEqual([...CLIENT_CANCEL_EVENTS].sort(), ['cancel_flow_opened', 'cancel_step1_stay', 'retention_offer_shown'])
    for (const event of ['cancel_confirmed', 'retention_offer_accepted', 'subscription_resumed', 'nope']) {
      await assert.rejects(
        recordClientCancelEvent('00000000-0000-0000-0000-000000000000', 'a@example.test', event as never),
        (error: unknown) => error instanceof BillingError && error.code === 'unknown_event' && error.status === 400,
        event,
      )
    }
  })
})

describe('subscription routes need a signed-in user', () => {
  const post = (path: string, body: unknown = {}) =>
    subscriptionRoutes.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  for (const path of ['/me/subscription/retention-accept', '/me/subscription/resume', '/me/subscription/cancel', '/me/subscription/event']) {
    it(`${path} answers 401 without a session`, async () => {
      const res = await post(path, { event: 'cancel_flow_opened' })
      assert.equal(res.status, 401)
      assert.equal(((await res.json()) as { code: string }).code, 'not_authenticated')
    })
  }

  it('GET /me/subscription answers 401 without a session', async () => {
    const res = await subscriptionRoutes.request('/me/subscription')
    assert.equal(res.status, 401)
  })
})

describe('subscription notice emails', () => {
  it('renders the stay-for-$19.99 mail in both languages with the new price and the next charge date', async () => {
    const { renderSubscriptionNoticeEmail } = await import('./mail.js')
    const next = new Date('2026-12-01T12:00:00Z')
    const ru = renderSubscriptionNoticeEmail({ to: 'a@example.test', kind: 'retention', locale: 'ru', priceCents: 1999, nextChargeAt: next })
    assert.match(ru.subject, /\$19\.99/)
    assert.ok(ru.html.includes('Отлично, вы остаётесь!') && ru.html.includes('$19.99') && ru.text.includes('Отлично'))
    assert.ok(/1 декабря/.test(ru.html), 'next charge date')
    const en = renderSubscriptionNoticeEmail({ to: 'a@example.test', kind: 'retention', locale: 'en', priceCents: 1999, nextChargeAt: next })
    assert.match(en.subject, /staying for \$19\.99/)
    assert.ok(en.html.includes('$19.99') && /1 December 2026/.test(en.html))
    assert.ok(!en.html.includes('undefined') && !ru.html.includes('undefined') && !en.html.includes('{'), 'no template leftovers')
  })

  it('renders the resumed mail, with and without a date', async () => {
    const { renderSubscriptionNoticeEmail } = await import('./mail.js')
    const withDate = renderSubscriptionNoticeEmail({ to: 'a@example.test', kind: 'resumed', locale: 'en', nextChargeAt: new Date('2026-12-01T12:00:00Z') })
    assert.match(withDate.subject, /resumed/i)
    assert.ok(/Your next charge: .*December/.test(withDate.text))
    const noDate = renderSubscriptionNoticeEmail({ to: 'a@example.test', kind: 'resumed', locale: 'ru' })
    assert.ok(noDate.html.includes('Подписка возобновлена') && noDate.html.includes('продлеваться автоматически'))
  })

  it('without a mail key the sender only logs and never throws', async () => {
    const { sendSubscriptionNoticeEmail } = await import('./mail.js')
    process.env.AUTH_RESEND_KEY = ''
    await sendSubscriptionNoticeEmail({ to: 'a@example.test', kind: 'retention', priceCents: 1999 })
    await sendSubscriptionNoticeEmail({ to: 'a@example.test', kind: 'resumed' })
  })
})
