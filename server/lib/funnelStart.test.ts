import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { flowCancelPath, flowFunnelSource, landingCheckoutTarget, landingProduct } from './funnelKits.js'
import {
  CLAUDE_CERT_UPSELL_COPY,
  membershipAmountCents,
  normalizeFunnelPlan,
  ownPriceEnv,
  resolveFunnelUpsell,
  START_UPSELL_COPY,
} from './funnelOffers.js'
import { flowLandingPath, flowProgress, isFunnelFlow, stepOrder } from './funnelToken.js'

describe('start: the /start guide funnel', () => {
  it('runs the account-last steps and returns to /start', () => {
    assert.equal(isFunnelFlow('start'), true)
    assert.deepEqual([...stepOrder('start')], [...stepOrder('sub_out')])
    assert.equal(flowProgress('start').total, 6)
    for (const variant of [undefined, 'offer'] as const) {
      assert.equal(flowLandingPath('start', variant), '/start')
      assert.equal(flowCancelPath('start', variant), '/start')
      assert.equal(flowFunnelSource('start', variant), 'start')
    }
    assert.match(landingProduct('guide').description, /2,000\+ prompts/)
  })

  it('checkout from the guide landing is flow start at $4.99; the other landings are unchanged', () => {
    const start = { kit: 'guide', flow: 'start', priceVariant: 'offer' }
    assert.deepEqual(landingCheckoutTarget({ kit: 'guide', variant: 'default' }), start)
    assert.deepEqual(landingCheckoutTarget({ variant: 'guide-claude' }), start)
    assert.deepEqual(landingCheckoutTarget({ flow: 'start' }), start)
    assert.deepEqual(landingCheckoutTarget({ kit: 'starter' }), { kit: 'starter', flow: undefined, priceVariant: undefined })
    assert.deepEqual(landingCheckoutTarget({ flow: 'sub_in', priceVariant: 'offer' }), { kit: 'starter', flow: 'sub_in', priceVariant: undefined })
    assert.deepEqual(landingCheckoutTarget({ flow: 'sub_out_new', priceVariant: 'offer' }), { kit: 'starter', flow: 'sub_out_new', priceVariant: 'offer' })
    assert.equal(landingCheckoutTarget({ kit: 'nope' }), null)
  })

  it('checks its own Stripe prices before subscribing', () => {
    assert.equal(ownPriceEnv('main', 'start'), 'STRIPE_MONTHLY_6900_PRICE_ID')
    assert.equal(ownPriceEnv('downsell', 'start'), 'STRIPE_MONTHLY_3999_PRICE_ID')
    assert.equal(ownPriceEnv('main', 'sub_out_new'), 'STRIPE_MONTHLY_6900_PRICE_ID')
    assert.equal(ownPriceEnv('downsell', 'sub_out_new'), null)
    assert.equal(ownPriceEnv('main', 'sub_out'), null)
  })

  it('has its own membership and upsell amounts', () => {
    assert.equal(normalizeFunnelPlan('monthly_3999'), 'downsell')
    assert.equal(membershipAmountCents('main', 'start'), 6900)
    assert.equal(membershipAmountCents('downsell', 'start'), 3999)
    assert.equal(resolveFunnelUpsell('prompt_library', 'offer', 'start')?.amountCents, 2999)
    assert.equal(resolveFunnelUpsell('planners_bundle', 'offer', 'start')?.amountCents, 1999)
    assert.equal(resolveFunnelUpsell('mindora_coach', 'offer', 'start')?.amountCents, 3200)
    assert.equal(resolveFunnelUpsell('mindora_coach', 'downsell', 'start')?.amountCents, 1600)
  })

  it('shows on the page what it charges, and the other funnels keep their prices', () => {
    assert.deepEqual(START_UPSELL_COPY.prices, { prompts: '29.99', planners: '19.99' })
    assert.equal('prices' in CLAUDE_CERT_UPSELL_COPY, false)
    for (const flow of ['sub_out_new', 'claude_cert'] as const) {
      assert.equal(resolveFunnelUpsell('prompt_library', 'offer', flow)?.amountCents, 1797)
      assert.equal(resolveFunnelUpsell('planners_bundle', 'offer', flow)?.amountCents, 1195)
    }
  })

  it('leaves the other funnels on their amounts', () => {
    for (const flow of [undefined, 'sub_out', 'sub_in'] as const) {
      assert.equal(membershipAmountCents('main', flow), 4999)
      assert.equal(membershipAmountCents('downsell', flow), 2999)
      assert.equal(resolveFunnelUpsell('prompt_library', 'offer', flow)?.amountCents, 1497)
    }
    assert.equal(membershipAmountCents('downsell', 'sub_out_new'), 2999)
    assert.equal(flowLandingPath('sub_in'), '/start-kit-sub-in')
  })
})
