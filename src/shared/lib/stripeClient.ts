import { useEffect, useState } from 'react'
import { loadStripe, type Stripe } from '@stripe/stripe-js'

/** Build-time key: only a fallback. The key normally comes from the server so it always matches the secret key. */
const BUILD_KEY = import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY as string | undefined

let stripePromise: Promise<Stripe | null> | null = null

async function fetchPublishableKey(): Promise<string> {
  try {
    const res = await fetch('/api/stripe/config', { credentials: 'include' })
    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as { publishableKey?: unknown }
      if (typeof data.publishableKey === 'string' && data.publishableKey) return data.publishableKey
    }
    // The server says the key is missing or does not match its mode: the build key would be just as wrong.
    if (res.status === 503) return ''
  } catch {
    // Network error: try the build key below.
  }
  return BUILD_KEY ?? ''
}

/** Stripe.js for the server's publishable key; `null` when Stripe is not available. Cached once it loaded. */
export function getStripe(): Promise<Stripe | null> {
  if (stripePromise) return stripePromise
  const loading = fetchPublishableKey()
    .then((key) => (key ? loadStripe(key) : null))
    .catch(() => null) // Stripe.js blocked or offline: report it as unavailable instead of hanging
  stripePromise = loading
  void loading.then((stripe) => {
    if (!stripe) stripePromise = null // allow a retry later
  })
  return loading
}

export type StripeStatus = 'loading' | 'ready' | 'unavailable'

export function useStripeStatus(): StripeStatus {
  const [status, setStatus] = useState<StripeStatus>('loading')
  useEffect(() => {
    let cancelled = false
    void getStripe().then((stripe) => {
      if (!cancelled) setStatus(stripe ? 'ready' : 'unavailable')
    })
    return () => {
      cancelled = true
    }
  }, [])
  return status
}
