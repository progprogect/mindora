import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

process.env.STRIPE_SECRET_KEY ||= 'sk_test_routes_stub'
process.env.NODE_ENV = 'development' // `?preview=1` pages are served outside production only

const { funnelPageRoutes } = await import('../routes/funnelPages.js')

async function page(path: string): Promise<string> {
  const res = await funnelPageRoutes.request(path)
  assert.equal(res.status, 200, `${path} -> ${res.status}`)
  return res.text()
}
const funnelJson = (html: string): Record<string, unknown> => {
  const m = html.match(/window\.FUNNEL=(\{.*?\});<\/script>/)
  assert.ok(m, 'window.FUNNEL missing')
  return JSON.parse(m[1])
}

describe('funnel landings: every funnel keeps its own flow and kit price', () => {
  it('/start-kit-sub-out-new-offer: sub_out_new at the $1 kit, own landing copy', async () => {
    const html = await page('/start-kit-sub-out-new-offer')
    const f = funnelJson(html)
    assert.equal(f.flow, 'sub_out_new')
    assert.equal(f.price, '$1')
    assert.equal(f.priceVariant, '')
    assert.ok(html.includes("flow: 'sub_out_new'"))
  })

  it('/start-kit-sub-out is unchanged: sub_out, $1, no variant', async () => {
    const html = await page('/start-kit-sub-out')
    const f = funnelJson(html)
    assert.equal(f.flow, 'sub_out')
    assert.equal(f.price, '$1')
    assert.equal(f.priceVariant, '')
    assert.ok(html.includes("flow: 'sub_out'") && !html.includes("flow: 'sub_out_new'"))
  })

  it('/start-kit-sub-out-offer: $4.99 kit on the sub_out_new pages (own prices for membership and upsells)', async () => {
    const html = await page('/start-kit-sub-out-offer')
    const f = funnelJson(html)
    assert.equal(f.flow, 'sub_out_new')
    assert.equal(f.priceVariant, 'offer')
    assert.equal(f.price, '$4.99')
    assert.ok(html.includes("flow: 'sub_out_new'") && !html.includes("flow: 'sub_out'"))
  })

  it('/start-kit-sub-in and /start-kit still render', async () => {
    assert.equal(funnelJson(await page('/start-kit-sub-in')).flow, 'sub_in')
    await page('/start-kit')
  })
})

describe('/start (guide funnel)', () => {
  it('serves flow start at $4.99 and the $69 / new-upsell pages', async () => {
    const f = funnelJson(await page('/start'))
    assert.equal(f.flow, 'start')
    assert.equal(f.kit, 'guide')
    assert.equal(f.price, '$4.99')
    const membership = await page('/account/membership?preview=1&flow=start')
    assert.ok(membership.includes('monthly_6900'))
    assert.equal(funnelJson(membership).kit, 'guide')
    const upsell = await page('/account/upsell?preview=1&flow=start&step=prompts')
    assert.ok(upsell.includes("price:'17.97'"))
    assert.deepEqual((funnelJson(upsell).upsellCopy as { was: unknown }).was, { coach: '59.95', prompts: '39.95', planners: '29.50' })
    assert.equal(funnelJson(await page('/account/upsell?preview=1&flow=sub_out_new')).upsellCopy, undefined)
  })
})

describe('account pages follow the flow of the session', () => {
  it('membership: sub_out_new -> $69 page, sub_out -> $49.99 page', async () => {
    const fresh = await page('/account/membership?preview=1&flow=sub_out_new')
    assert.ok(fresh.includes('monthly_6900') && fresh.includes('$69') && !fresh.includes('49.99'))
    const orig = await page('/account/membership?preview=1&flow=sub_out')
    assert.ok(orig.includes('monthly_4999') && orig.includes('$49.99') && !orig.includes('monthly_6900'))
  })

  it('upsell: sub_out_new -> new amounts, every other flow -> original amounts', async () => {
    const fresh = await page('/account/upsell?step=prompts&preview=1&flow=sub_out_new')
    assert.ok(fresh.includes("was:'47.95', price:'17.97'"))
    for (const flow of ['sub_out', 'sub_in']) {
      const orig = await page(`/account/upsell?step=prompts&preview=1&flow=${flow}`)
      assert.ok(orig.includes("was:'39.95', price:'14.97'"), flow)
      assert.ok(!orig.includes('17.97'), flow)
    }
    const coach = await page('/account/upsell?step=coach&preview=1&flow=sub_out_new')
    assert.ok(coach.includes("was:'32', price:'16'") && coach.includes("was:'64', price:'32'"))
  })
})
