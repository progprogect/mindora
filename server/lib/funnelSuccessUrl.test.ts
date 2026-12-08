import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

process.env.STRIPE_SECRET_KEY ||= 'sk_test_stub'

const { getStripe } = await import('./stripe.js')
const { createDollarCheckoutSession } = await import('./funnelCheckout.js')

let successUrl = ''
;(getStripe() as unknown as Record<string, any>).checkout.sessions.create = async (params: { success_url: string }) => {
  successUrl = params.success_url
  return { id: 'cs_test_stub', url: 'https://checkout.stripe.test/x' }
}

const c = { req: { url: 'http://localhost/api/checkout', header: () => undefined } } as never
const open = (extra: Record<string, unknown>) =>
  createDollarCheckoutSession({ c, kit: 'starter', productName: 'x', productDescription: 'x', lang: 'ru', cancelPath: '/start', metadata: {}, ...extra })

describe('address after payment', () => {
  it('names the price in both $4.99 funnels, in both languages', async () => {
    for (const [kit, flow] of [['guide', 'start'], ['starter', 'sub_out_new']]) {
      for (const lang of ['en', 'ru']) {
        await open({ kit, flow, lang, priceVariant: 'offer' })
        assert.match(successUrl, new RegExp(`/${lang}/account/membership\\?price=4\\.99&token=[^&]+&session_id=\\{CHECKOUT_SESSION_ID\\}$`))
      }
    }
  })

  it('is unchanged for the $1 funnels', async () => {
    await open({ flow: 'sub_out' })
    assert.match(successUrl, /\/account\/membership\?token=/)
    await open({})
    assert.match(successUrl, /\/account\/verify\?token=/)
    assert.ok(!successUrl.includes('price='))
  })
})
