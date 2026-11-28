import { loadEnv } from '../env.js'
import { isPlaceholderPrice } from './stripe.js'

/** Membership plan — HTML (`monthly_*`) and plan-doc (`main` | `downsell`) both accepted. */
export type FunnelPlan = 'main' | 'downsell'

export type FunnelUpsellProduct = 'mindora_coach' | 'prompt_library' | 'planners_bundle'

export type FunnelUpsellOffer = {
  product: FunnelUpsellProduct
  state: 'offer' | 'downsell'
  offerSlug: string
  amountCents: number
  checkoutName: string
}

const PLAN_ALIASES: Record<string, FunnelPlan> = {
  main: 'main',
  downsell: 'downsell',
  monthly_4999: 'main',
  monthly_2999: 'downsell',
  monthly_6900: 'main',
}

const UPSELL_BY_PRODUCT: Record<
  FunnelUpsellProduct,
  { offerSlug: string; checkoutName: string; offerCents: number; downsellCents?: number }
> = {
  mindora_coach: {
    offerSlug: 'mindora-ai-coach',
    checkoutName: 'Mindora AI Coach',
    offerCents: 2895,
    downsellCents: 1495,
  },
  prompt_library: {
    offerSlug: 'ultimate-prompt-library-oto',
    checkoutName: 'Prompt Library',
    offerCents: 1497,
  },
  planners_bundle: {
    offerSlug: 'planner-bundle',
    checkoutName: 'All 10 planners',
    offerCents: 895,
  },
}

export function normalizeFunnelPlan(raw: string): FunnelPlan | null {
  return PLAN_ALIASES[raw.trim()] ?? null
}

export function isFunnelUpsellProduct(value: string): value is FunnelUpsellProduct {
  return value in UPSELL_BY_PRODUCT
}

export function resolveMembershipPriceId(plan: FunnelPlan, flow?: string): string | null {
  const env = loadEnv()
  if (flow === NEW_FLOW && plan === 'main') {
    // No fallback to the $49.99 price: a missing $69 price refuses the subscription instead of billing the wrong amount.
    const id = env.STRIPE_MONTHLY_6900_PRICE_ID.trim()
    return id && !isPlaceholderPrice(id) ? id : null
  }
  const primary =
    plan === 'main'
      ? env.STRIPE_MONTHLY_4999_PRICE_ID || env.STRIPE_MONTHLY_PRICE_ID
      : env.STRIPE_MONTHLY_2999_PRICE_ID || env.STRIPE_MONTHLY_PRICE_ID
  if (!primary || isPlaceholderPrice(primary)) return null
  return primary
}

export function membershipAmountCents(plan: FunnelPlan, flow?: string): number {
  if (flow === NEW_FLOW && plan === 'main') return NEW_FLOW_MEMBERSHIP_MAIN_CENTS
  return plan === 'main' ? 4999 : 2999
}

export type FunnelUpsellState = 'offer' | 'downsell'

/** Own prices of the `sub_out_new` funnel (full copy of Sub Out): $69 membership, new upsell amounts. */
const NEW_FLOW = 'sub_out_new'
const NEW_FLOW_UPSELL_CENTS: Record<FunnelUpsellProduct, { offerCents: number; downsellCents?: number }> = {
  mindora_coach: { offerCents: 3200, downsellCents: 1600 },
  prompt_library: { offerCents: 1797 },
  planners_bundle: { offerCents: 1195 },
}
export const NEW_FLOW_MEMBERSHIP_MAIN_CENTS = 6900

/**
 * The amount always comes from this table, never from the request. Only the coach has a downsell;
 * a `downsell` request for any other product is rejected.
 */
export function resolveFunnelUpsell(
  product: string,
  state: FunnelUpsellState,
  flow?: string,
): FunnelUpsellOffer | null {
  if (!isFunnelUpsellProduct(product)) return null
  const def = UPSELL_BY_PRODUCT[product]
  const amounts = flow === NEW_FLOW ? NEW_FLOW_UPSELL_CENTS[product] : def
  const cents = state === 'downsell' ? amounts.downsellCents : amounts.offerCents
  if (cents == null) return null
  return {
    product,
    state,
    offerSlug: def.offerSlug,
    amountCents: cents,
    checkoutName: def.checkoutName,
  }
}

/**
 * Idempotency: token sid + product + state (double click / refresh must not charge twice; a declined offer
 * must not block the coach downsell). Stripe replays the first result of a key, failures included, for 24h,
 * so every retry after a failed payment needs a new key: `attempt` is the number of failed attempts so far.
 */
export function funnelChargeIdempotencyKey(
  sid: string,
  product: string,
  state: FunnelUpsellState,
  attempt = 0,
): string {
  const base = `funnel_ch_${sid}_${product}_${state}`
  return (attempt > 0 ? `${base}_a${attempt}` : base).slice(0, 255)
}

export function funnelSubscribeIdempotencyKey(sid: string, plan: FunnelPlan): string {
  return `funnel_sub_${sid}_${plan}`.slice(0, 255)
}
