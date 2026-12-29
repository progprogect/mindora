import { loadEnv } from '../env.js'
import { isEntryFlow } from './funnelToken.js'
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
  monthly_3999: 'downsell',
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
  const own = ownPriceEnv(plan, flow)
  if (own) {
    // No fallback to another price: a missing one refuses the subscription instead of billing the wrong amount.
    const id = env[own].trim()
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
  if (usesNewPrices(flow) && plan === 'main') return NEW_FLOW_MEMBERSHIP_MAIN_CENTS
  if (isEntryFlow(flow)) return START_MEMBERSHIP_DOWNSELL_CENTS
  return plan === 'main' ? 4999 : 2999
}

/** Env var of a price that belongs to this flow alone; `null` = the shared membership prices. */
export function ownPriceEnv(plan: FunnelPlan, flow?: string) {
  if (usesNewPrices(flow) && plan === 'main') return 'STRIPE_MONTHLY_6900_PRICE_ID' as const
  if (isEntryFlow(flow)) return 'STRIPE_MONTHLY_3999_PRICE_ID' as const
  return null
}

/** `start` and `claude_cert` share the $69 membership and the upsell amounts of `sub_out_new`; `start` overrides two of them, see `START_UPSELL_CENTS`. */
function usesNewPrices(flow?: string): boolean {
  return flow === NEW_FLOW || isEntryFlow(flow)
}

export type FunnelUpsellState = 'offer' | 'downsell'

/** Own prices of the `sub_out_new` funnel (full copy of Sub Out): $69 membership, new upsell amounts. */
const NEW_FLOW = 'sub_out_new'
const NEW_FLOW_UPSELL_CENTS: Record<FunnelUpsellProduct, { offerCents: number; downsellCents?: number }> = {
  mindora_coach: { offerCents: 3200, downsellCents: 1600 },
  prompt_library: { offerCents: 1797 },
  planners_bundle: { offerCents: 1195 },
}
/** `/start` alone: prompts and planners at their own amounts, the coach as in `sub_out_new`. The upsell page shows these numbers too. */
const START_UPSELL_CENTS: typeof NEW_FLOW_UPSELL_CENTS = {
  ...NEW_FLOW_UPSELL_CENTS,
  prompt_library: { offerCents: 2999 },
  planners_bundle: { offerCents: 1999 },
}
export const NEW_FLOW_MEMBERSHIP_MAIN_CENTS = 6900
export const START_MEMBERSHIP_DOWNSELL_CENTS = 3999

/** What `/start` shows differently on the shared upsell page: display only, the charged amounts are the tables above. */
export const START_UPSELL_COPY = {
  was: { coach: '59.95', prompts: '39.95', planners: '29.50' },
  /** Prices that differ from the shared page, taken from the charged amounts so the two cannot drift apart. */
  prices: {
    prompts: (START_UPSELL_CENTS.prompt_library.offerCents / 100).toFixed(2),
    planners: (START_UPSELL_CENTS.planners_bundle.offerCents / 100).toFixed(2),
  },
  plannersH1: '10 planners are better than two',
  /** [text of the shared page, text for `/start`] */
  plannersCompare: [
    ['Buy 4 later', 'Buy 2 later'],
    ['$15.80', '$5.90'],
    ['for 4 planners', 'for 2 planners'],
  ],
  plannersEach: ['$3.95 each', '$2.95 each'],
  /** Upsell button texts (English; only «Confirm Payment» has an RU translation in i18n.js); the shared page falls back to «Add to order →». */
  buttons: {
    prompts: 'Confirm Payment',
    planners: 'Unlock My Planners',
    coach: 'Unlock My AI Coach',
  },
}

/** The Claude quiz buyer gets no planner and no counted prompt pack, so the upsell texts must not claim either. */
export const CLAUDE_CERT_UPSELL_COPY = {
  was: START_UPSELL_COPY.was,
  plannersH1: 'Add all 10 planners',
  plannersCompare: [] as string[][],
  plannersEach: START_UPSELL_COPY.plannersEach,
  /** The quiz funnels keep their own texts, independent of `/start`. */
  buttons: {
    prompts: 'Unlock My Prompt Library (27,000+ Prompts)',
    planners: 'Unlock My Planners',
    coach: 'Unlock My AI Coach',
  },
  noCompare: true,
  promptsH1: 'Add the full library: 28,000+ prompts',
  promptsLead:
    'The full library covers sales emails, content calendars, business plans, study notes, job applications — 28,000+ tested prompts you copy, paste and get results from in seconds.',
  promptsIncluded: 'One payment, yours to keep',
}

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
  const amounts = flow === 'start' ? START_UPSELL_CENTS[product] : usesNewPrices(flow) ? NEW_FLOW_UPSELL_CENTS[product] : def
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
