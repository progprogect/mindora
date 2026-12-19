import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { claudeCertProduct, flowCancelPath, flowFunnelSource, quizProduct } from './funnelKits.js'
import { membershipAmountCents, ownPriceEnv, resolveFunnelUpsell } from './funnelOffers.js'
import { flowLandingPath, flowProgress, isEntryFlow, isFunnelFlow, stepOrder } from './funnelToken.js'

describe('claude_cert: the $4.99 Claude quiz funnel', () => {
  it('runs the same steps as /start and returns to the quiz', () => {
    assert.equal(isFunnelFlow('claude_cert'), true)
    assert.deepEqual([...stepOrder('claude_cert')], [...stepOrder('start')])
    assert.equal(flowProgress('claude_cert').total, 6)
    assert.equal(flowLandingPath('claude_cert', 'offer'), '/quiz/claude-ai-certification-long')
    assert.equal(flowCancelPath('claude_cert', 'offer'), '/quiz/claude-ai-certification-long')
    assert.equal(flowFunnelSource('claude_cert', 'offer'), 'claude-ai-certification')
  })

  it('charges the new membership and upsell amounts', () => {
    assert.equal(membershipAmountCents('main', 'claude_cert'), 6900)
    assert.equal(membershipAmountCents('downsell', 'claude_cert'), 3999)
    assert.equal(ownPriceEnv('main', 'claude_cert'), 'STRIPE_MONTHLY_6900_PRICE_ID')
    assert.equal(ownPriceEnv('downsell', 'claude_cert'), 'STRIPE_MONTHLY_3999_PRICE_ID')
    assert.equal(resolveFunnelUpsell('prompt_library', 'offer', 'claude_cert')?.amountCents, 1797)
    assert.equal(resolveFunnelUpsell('planners_bundle', 'offer', 'claude_cert')?.amountCents, 1195)
    assert.equal(resolveFunnelUpsell('mindora_coach', 'offer', 'claude_cert')?.amountCents, 3200)
    assert.equal(resolveFunnelUpsell('mindora_coach', 'downsell', 'claude_cert')?.amountCents, 1600)
  })

  it('names the product in the visitor language and leaves the 28-day quiz alone', () => {
    assert.equal(claudeCertProduct('en').name, 'Mindora Claude AI Plan + Certificate')
    assert.equal(claudeCertProduct('ru').name, 'Mindora: план по Claude AI + сертификат')
    assert.equal(quizProduct('challenge').name, 'Mindora 28-Day AI Plan')
    assert.equal(isEntryFlow(undefined), false)
    assert.equal(isEntryFlow('sub_out_new'), false)
  })
})

describe('claude_cert: an expired funnel session', () => {
  const lands = async (path: string, cookie?: string) => {
    const { funnelPageRoutes } = await import('../routes/funnelPages.js')
    const res = await funnelPageRoutes.request(path, cookie ? { headers: { cookie } } : undefined)
    return res.headers.get('location')
  }

  it('goes back to the quiz when the visitor came from it', async () => {
    for (const path of ['/account/membership', '/account/upsell?step=coach', '/account/verify']) {
      assert.match((await lands(path, 'mindora_funnel_flow=claude_cert'))!, /\/quiz\/claude-ai-certification-long$/)
    }
  })

  it('goes back to -long-cent when the visitor came from the cent quiz', async () => {
    const cookie = 'mindora_funnel_flow=claude_cert; mindora_funnel_cent=1'
    assert.match((await lands('/account/membership', cookie))!, /\/quiz\/claude-ai-certification-long-cent$/)
    // The cent cookie alone (no quiz hint) changes nothing.
    assert.match((await lands('/account/membership', 'mindora_funnel_cent=1'))!, /\/start$/)
  })

  it('keeps /start for everyone else', async () => {
    assert.match((await lands('/account/membership'))!, /\/start$/)
    assert.match((await lands('/account/membership', 'mindora_funnel_flow=nonsense'))!, /\/start$/)
  })

  it('remembers the quiz with the funnel cookie and forgets it in another funnel', async () => {
    const { Hono } = await import('hono')
    const { mintFunnelToken, setFunnelCookie } = await import('../routes/funnelPages.js')
    const cookies = async (flow: 'claude_cert' | 'start', cookie?: string) => {
      const app = new Hono().get('/', (c) => (setFunnelCookie(c, mintFunnelToken('claudecert', { step: 'membership', flow }).token), c.text('ok')))
      const res = await app.request('/', cookie ? { headers: { cookie } } : undefined)
      return res.headers.getSetCookie().join('\n')
    }
    assert.match(await cookies('claude_cert'), /mindora_funnel_flow=claude_cert; Max-Age=2592000/)
    assert.doesNotMatch(await cookies('start'), /mindora_funnel_flow/)
    assert.match(await cookies('start', 'mindora_funnel_flow=claude_cert'), /mindora_funnel_flow=; Max-Age=0/)
    assert.match(await cookies('start', 'mindora_funnel_cent=1'), /mindora_funnel_cent=; Max-Age=0/)
    assert.doesNotMatch(await cookies('claude_cert', 'mindora_funnel_cent=1'), /mindora_funnel_cent/)
  })
})
