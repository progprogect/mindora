import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type Stripe from 'stripe'
import { bypassesLocalePrefix } from './localePath.js'
import { readPaidGuideSession } from './guideOrders.js'

function session(over: Partial<Stripe.Checkout.Session> & { metadata?: Record<string, string> }): Stripe.Checkout.Session {
  return {
    id: 'cs_test_1',
    payment_status: 'paid',
    amount_total: 5398,
    customer_details: { email: 'buyer@example.com' },
    metadata: { flow: 'ai_creator_guides', lang: 'ru', items: 'os,video' },
    ...over,
  } as unknown as Stripe.Checkout.Session
}

describe('AI Creator Guides order from a Checkout Session', () => {
  it('reads a paid guides session', () => {
    const order = readPaidGuideSession(session({}))
    assert.deepEqual(order?.items, ['os', 'video'])
    assert.equal(order?.lang, 'ru')
    assert.equal(order?.email, 'buyer@example.com')
    assert.equal(order?.amountCents, 5398)
  })
  it('keeps only utm_ labels', () => {
    const order = readPaidGuideSession(
      session({ metadata: { flow: 'ai_creator_guides', lang: 'en', items: 'os', utm_medium: 'bio', other: 'x' } }),
    )
    assert.deepEqual(order?.utm, { utm_medium: 'bio' })
  })
  it('ignores an unpaid session', () => {
    assert.equal(readPaidGuideSession(session({ payment_status: 'unpaid' })), null)
  })
  it('ignores a session of another funnel (cannot unlock PDFs)', () => {
    assert.equal(readPaidGuideSession(session({ metadata: { flow: 'start', items: 'os' } })), null)
    assert.equal(readPaidGuideSession(session({ metadata: { items: 'os' } })), null)
  })
  it('ignores a session without known guides', () => {
    assert.equal(readPaidGuideSession(session({ metadata: { flow: 'ai_creator_guides', items: 'nope' } })), null)
  })
  it('falls back to English for an unknown language', () => {
    const order = readPaidGuideSession(session({ metadata: { flow: 'ai_creator_guides', lang: 'de', items: 'os' } }))
    assert.equal(order?.lang, 'en')
  })
})

describe('landing address skips the /en|/ru prefix redirect', () => {
  it('bypasses the landing and its pages', () => {
    for (const p of ['/alik-ai-creator', '/alik-ai-creator/', '/alik-ai-creator/thanks', '/alik-ai-creator/img/os.jpg'])
      assert.equal(bypassesLocalePrefix(p), true, p)
  })
  it('still redirects other bare funnel paths', () => {
    assert.equal(bypassesLocalePrefix('/start'), false)
    assert.equal(bypassesLocalePrefix('/alik-ai-creatorx'), false)
  })
})
