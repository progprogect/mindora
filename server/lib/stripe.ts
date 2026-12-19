/** Funnel checkout Stripe client. LMS add-on charges use `successwise-app`. */
import Stripe from 'stripe'
import { loadEnv } from '../env.js'

let client: Stripe | null = null

export function isStripeConfigured(): boolean {
  return Boolean(loadEnv().STRIPE_SECRET_KEY)
}

export function getStripe(): Stripe {
  if (client) return client
  const env = loadEnv()
  if (!env.STRIPE_SECRET_KEY) {
    throw new Error('STRIPE_SECRET_KEY is not configured')
  }
  client = new Stripe(env.STRIPE_SECRET_KEY)
  return client
}

export function isPlaceholderPrice(priceId: string): boolean {
  return !priceId || priceId.startsWith('price_REPLACE')
}

const keyMode = (key: string): 'live' | 'test' | null => (/_live_/.test(key) ? 'live' : /_test_/.test(key) ? 'test' : null)

export type PublishableKeyResult = { ok: true; key: string } | { ok: false; reason: 'missing' | 'mode_mismatch' }

/**
 * The browser's publishable key must come from the same Stripe account and mode as the server's secret key:
 * a test key cannot see a live PaymentIntent and Stripe Elements then fail to load.
 */
export function resolvePublishableKey(secretKey: string, publishableKey: string): PublishableKeyResult {
  if (!publishableKey) return { ok: false, reason: 'missing' }
  const sk = keyMode(secretKey)
  const pk = keyMode(publishableKey)
  if (sk && pk && sk !== pk) return { ok: false, reason: 'mode_mismatch' }
  return { ok: true, key: publishableKey }
}
