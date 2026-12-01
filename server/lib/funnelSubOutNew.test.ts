import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { flowCancelPath, flowFunnelSource } from './funnelKits.js'
import {
  membershipAmountCents,
  normalizeFunnelPlan,
  resolveFunnelUpsell,
} from './funnelOffers.js'
import {
  createFunnelSession,
  FUNNEL_FLOWS,
  flowLandingPath,
  isFunnelFlow,
  signFunnelToken,
  stepOrder,
  verifyFunnelToken,
} from './funnelToken.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

/** Text a visitor can see: no HTML / CSS / JS comments. */
function withoutComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
}

describe('sub_out_new: its own flow', () => {
  it('is a funnel flow with the same steps as Sub Out and its own landing, source and cancel path', () => {
    assert.ok(FUNNEL_FLOWS.includes('sub_out_new'))
    assert.equal(isFunnelFlow('sub_out_new'), true)
    assert.deepEqual([...stepOrder('sub_out_new')], [...stepOrder('sub_out')])
    assert.equal(flowLandingPath('sub_out_new'), '/start-kit-sub-out-new-offer')
    assert.equal(flowCancelPath('sub_out_new'), '/start-kit-sub-out-new-offer')
    assert.equal(flowFunnelSource('sub_out_new'), 'start-kit-sub-out-new-offer')
    // the original funnel keeps its own paths
    assert.equal(flowLandingPath('sub_out'), '/start-kit-sub-out')
    assert.equal(flowFunnelSource('sub_out'), 'start-kit-sub-out')
  })

  it('keeps the flow in the signed funnel token', () => {
    const session = createFunnelSession({ kit: 'starter', flow: 'sub_out_new', step: 'membership' })
    const back = verifyFunnelToken(signFunnelToken(session))
    assert.equal(back?.flow, 'sub_out_new')
  })
})

describe('sub_out_new: prices come from its own table', () => {
  it('upsells: prompts 17.97, planners 11.95, coach 32 with downsell 16', () => {
    assert.equal(resolveFunnelUpsell('prompt_library', 'offer', 'sub_out_new')?.amountCents, 1797)
    assert.equal(resolveFunnelUpsell('planners_bundle', 'offer', 'sub_out_new')?.amountCents, 1195)
    assert.equal(resolveFunnelUpsell('mindora_coach', 'offer', 'sub_out_new')?.amountCents, 3200)
    assert.equal(resolveFunnelUpsell('mindora_coach', 'downsell', 'sub_out_new')?.amountCents, 1600)
  })

  it('only the coach has a downsell here too', () => {
    assert.equal(resolveFunnelUpsell('prompt_library', 'downsell', 'sub_out_new'), null)
    assert.equal(resolveFunnelUpsell('planners_bundle', 'downsell', 'sub_out_new'), null)
  })

  it('original Sub Out, Sub In and funnels without a flow keep the old amounts', () => {
    for (const flow of [undefined, 'sub_out', 'sub_in']) {
      assert.equal(resolveFunnelUpsell('prompt_library', 'offer', flow)?.amountCents, 1497)
      assert.equal(resolveFunnelUpsell('planners_bundle', 'offer', flow)?.amountCents, 895)
      assert.equal(resolveFunnelUpsell('mindora_coach', 'offer', flow)?.amountCents, 2895)
      assert.equal(resolveFunnelUpsell('mindora_coach', 'downsell', flow)?.amountCents, 1495)
    }
  })

  it('membership: $69 main, $29.99 downsell; original stays $49.99 / $29.99', () => {
    assert.equal(membershipAmountCents('main', 'sub_out_new'), 6900)
    assert.equal(membershipAmountCents('downsell', 'sub_out_new'), 2999)
    assert.equal(membershipAmountCents('main', 'sub_out'), 4999)
    assert.equal(membershipAmountCents('main'), 4999)
    assert.equal(membershipAmountCents('downsell'), 2999)
  })

  it('the monthly_6900 plan name of the copy means the main plan', () => {
    assert.equal(normalizeFunnelPlan('monthly_6900'), 'main')
    assert.equal(normalizeFunnelPlan('monthly_4999'), 'main')
  })
})

describe('sub_out_new: no forgotten prices on the pages', () => {
  const OLD_ON_UPSELL = ['57.90', '28.95', '14.95', '14.97', '39.95', '29.50', '8.95', '11.80', '2.95']

  it('upsell-new shows only the new amounts', () => {
    const html = withoutComments(read('funnel-pages/upsell-new.html'))
    for (const old of OLD_ON_UPSELL) {
      assert.equal(new RegExp(`(?<![\\d.])${old.replace('.', '\\.')}(?!\\d)`).test(html), false, `old price ${old} left`)
    }
    assert.match(html, /was:'64', price:'32'/)
    assert.match(html, /was:'32', price:'16'/)
    assert.match(html, /was:'47\.95', price:'17\.97'/)
    assert.match(html, /was:'39\.50', price:'11\.95'/)
    for (const n of ['$16', '$11.95', '$15.80', '$3.95']) assert.ok(html.includes(n), `${n} missing`)
  })

  it('the original upsell page keeps the old amounts and has none of the new ones', () => {
    const html = withoutComments(read('funnel-pages/upsell.html'))
    assert.match(html, /was:'57\.90', price:'28\.95'/)
    for (const n of ['17.97', '11.95', '47.95', '39.50', '15.80', '3.95']) assert.equal(html.includes(n), false, n)
  })

  it('membership-sub-out-new says $69, never $49.99, and posts the monthly_6900 plan', () => {
    const html = withoutComments(read('funnel-pages/membership-sub-out-new.html'))
    assert.equal(html.includes('49.99'), false)
    assert.equal(html.includes('monthly_4999'), false)
    assert.ok(html.includes('$69 a month') && html.includes('$69 is charged'))
    assert.ok(html.includes('data-buy="monthly_6900"'))
    // the $29.99 downsell is the same as the original
    assert.ok(html.includes('$29.99/month') && html.includes('data-buy="monthly_2999"'))
  })

  it('the original membership page is untouched', () => {
    const html = withoutComments(read('funnel-pages/membership-sub-out.html'))
    assert.ok(html.includes('$49.99') && html.includes('monthly_4999'))
    assert.equal(html.includes('$69'), false)
  })

  it('the landing copy starts the sub_out_new flow and passes the price variant to Checkout', () => {
    const html = read('funnel-pages/landing-sub-out-new.html')
    assert.ok(html.includes("flow: 'sub_out_new'"))
    assert.equal(html.includes("flow: 'sub_out'"), false)
    assert.ok(html.includes('price_variant: (window.FUNNEL && FUNNEL.priceVariant)'))
    const original = read('funnel-pages/landing-sub-out.html')
    assert.ok(original.includes("flow: 'sub_out'"))
  })

  it('the translation dictionary maps the new numbers to the originals for this flow only', () => {
    const js = read('public/funnel-assets/i18n.js')
    assert.match(js, /F\.flow==='sub_out_new'/)
    for (const [fresh, base] of [['$69', '$49.99'], ['$17.97', '$14.97'], ['$11.95', '$8.95'], ['$16', '$14.95']]) {
      assert.ok(js.includes(`['${fresh}','${base}']`), `${fresh} -> ${base}`)
    }
  })
})
