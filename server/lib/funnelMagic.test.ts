import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

process.env.STRIPE_SECRET_KEY ||= 'sk_test_magic_stub'

const { magicLink, signMagicToken, verifyMagicToken } = await import('./funnelMagic.js')
const { verifyFunnelToken } = await import('./funnelToken.js')

const login = { userId: 'user-1', iat: Date.now(), lang: 'ru' as const }

describe('/start one-click sign-in link', () => {
  it('is signed, lives 5 days and cannot be altered', () => {
    const token = signMagicToken(login)
    assert.deepEqual(verifyMagicToken(token), login)
    assert.equal(verifyMagicToken(token, login.iat + 5 * 24 * 3600_000), null)
    assert.equal(verifyMagicToken(`${token}x`), null)
    assert.equal(verifyMagicToken(undefined), null)
  })

  it('is not a funnel token, so it cannot charge the saved card', () => {
    assert.equal(verifyFunnelToken(signMagicToken(login)), null)
  })

  it('is the same link for both emails of a purchase', () => {
    assert.equal(magicLink(login), magicLink({ ...login }))
    assert.match(magicLink(login), /\/ru\/account\/magic\?token=/)
  })
})
