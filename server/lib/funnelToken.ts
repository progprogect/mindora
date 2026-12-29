import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { loadEnv } from '../env.js'
import { DEFAULT_LOCALE, withLocalePrefix, type AppLocale } from './localePath.js'
import { isFunnelPriceVariant, variantSuffix, type FunnelPriceVariant } from './funnelVariant.js'

/** Funnel session cookie + signed token TTL (~2 hours per README). */
export const FUNNEL_TTL_MS = 2 * 60 * 60 * 1000
export const FUNNEL_COOKIE = 'mindora_funnel'

/**
 * Active $1 Entry Product funnels: HTML landings (starter, guide) and the `-long` quiz
 * variants (claudecert, challenge). The original quiz routes keep the trial-intent flow.
 */
export const FUNNEL_KITS = ['starter', 'guide', 'claudecert', 'challenge'] as const
export type FunnelKit = (typeof FUNNEL_KITS)[number]
export type KitCheckoutKey = FunnelKit

/**
 * Starter Kit "account last" funnels (registration after the upsells). `kit` stays `starter`;
 * the flow only changes the step order, the landing URL and the Checkout shape.
 * - sub_out: $1 payment, Mindora Academy page, 3 upsells, account activation.
 * - sub_in:  one subscription Checkout ($1 kit + Academy trial), 3 upsells, account activation.
 * - start:   `/start` (kit `guide`, not Starter Kit): $4.99 payment, then the same steps as sub_out.
 *            `/start-9-v2` is the same flow with the price variant `nine_v2` ($9). It sells the bundle on the
 *            `upsell_prompts` step, has no planners step and ends with one more offer, see `NINE_V2_STEPS`.
 * - claude_cert: `/quiz/claude-ai-certification-long` (kit `claudecert`): $4.99 payment, then the same steps as start.
 */
export const FUNNEL_FLOWS = ['sub_out', 'sub_in', 'sub_out_new', 'start', 'claude_cert'] as const
export type FunnelFlow = (typeof FUNNEL_FLOWS)[number]

/** Lifetime of the emailed "activate your account" link (decision: 5 days). */
export const RECOVERY_TTL_MS = 5 * 24 * 60 * 60 * 1000

export const FUNNEL_STEPS = [
  'verify',
  'membership',
  'upsell_prompts',
  'upsell_planners',
  'upsell_coach',
  'onboard',
  'done',
] as const
/** `upsell_last` exists only in `/start-9-v2`. */
export type FunnelStep = (typeof FUNNEL_STEPS)[number] | 'upsell_last'

const FLOW_STEPS: Record<FunnelFlow, readonly FunnelStep[]> = {
  sub_out: ['membership', 'upsell_prompts', 'upsell_planners', 'upsell_coach', 'verify', 'onboard', 'done'],
  // Full copy of sub_out with its own prices (landing /start-kit-sub-out-new-offer).
  sub_out_new: ['membership', 'upsell_prompts', 'upsell_planners', 'upsell_coach', 'verify', 'onboard', 'done'],
  start: ['membership', 'upsell_prompts', 'upsell_planners', 'upsell_coach', 'verify', 'onboard', 'done'],
  claude_cert: ['membership', 'upsell_prompts', 'upsell_planners', 'upsell_coach', 'verify', 'onboard', 'done'],
  sub_in: ['upsell_prompts', 'upsell_planners', 'upsell_coach', 'verify', 'onboard', 'done'],
}

/** `/start-9-v2`: two upsells, then `upsell_last` offers whatever is not bought yet; skipped when nothing is left. */
const NINE_V2_STEPS: readonly FunnelStep[] = ['membership', 'upsell_prompts', 'upsell_coach', 'upsell_last', 'verify', 'onboard', 'done']

/**
 * The $4.99 entry funnels with their own product (`/start` and the Claude quiz): magic-link emails, owned upsells are
 * skipped, another email confirmed on verify moves the purchase, and the daily time of onboarding is saved.
 */
export function isEntryFlow(flow: unknown): flow is 'start' | 'claude_cert' {
  return flow === 'start' || flow === 'claude_cert'
}

/** Step order for a flow; funnels without a flow keep the original `FUNNEL_STEPS` order. */
export function stepOrder(flow?: FunnelFlow, priceVariant?: FunnelPriceVariant): readonly FunnelStep[] {
  if (flow === 'start' && priceVariant === 'nine_v2') return NINE_V2_STEPS
  return flow ? FLOW_STEPS[flow] : FUNNEL_STEPS
}

export type FunnelSession = {
  v: 1
  sid: string
  kit: FunnelKit
  step: FunnelStep
  exp: number
  userId?: string
  email?: string
  name?: string
  quizSessionId?: string
  lang?: 'en' | 'ru'
  /** Set for the Starter Kit Sub Out / Sub In funnels; absent for every other funnel. */
  flow?: FunnelFlow
  /** Price variant of the funnel (e.g. `offer` = $4.99); absent for the original $1 funnel. Survives every step. */
  priceVariant?: FunnelPriceVariant
  /** Emailed activation link: lives `RECOVERY_TTL_MS`, only opens `/account/verify`. */
  recovery?: true
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url')
}

function fromB64url(value: string): Buffer {
  return Buffer.from(value, 'base64url')
}

function signPayload(payloadB64: string): string {
  return createHmac('sha256', loadEnv().SESSION_SECRET).update(payloadB64).digest('base64url')
}

export function isFunnelKit(value: unknown): value is FunnelKit {
  return typeof value === 'string' && (FUNNEL_KITS as readonly string[]).includes(value)
}

export function isKitCheckoutKey(value: unknown): value is KitCheckoutKey {
  return isFunnelKit(value)
}

export function isFunnelFlow(value: unknown): value is FunnelFlow {
  return typeof value === 'string' && (FUNNEL_FLOWS as readonly string[]).includes(value)
}

export function isFunnelStep(value: unknown): value is FunnelStep {
  return value === 'upsell_last' || (typeof value === 'string' && (FUNNEL_STEPS as readonly string[]).includes(value))
}

export function stepIndex(step: FunnelStep, flow?: FunnelFlow, priceVariant?: FunnelPriceVariant): number {
  return stepOrder(flow, priceVariant).indexOf(step)
}

export function createFunnelSession(
  input: Omit<FunnelSession, 'v' | 'sid' | 'exp' | 'step'> & { step?: FunnelStep; sid?: string },
): FunnelSession {
  return {
    v: 1,
    sid: input.sid ?? randomBytes(16).toString('hex'),
    kit: input.kit,
    step: input.step ?? 'verify',
    exp: Date.now() + FUNNEL_TTL_MS,
    userId: input.userId,
    email: input.email,
    name: input.name,
    quizSessionId: input.quizSessionId,
    lang: input.lang,
    flow: input.flow,
    ...(input.priceVariant ? { priceVariant: input.priceVariant } : {}),
  }
}

/** Long-lived session for the "activate your account" email: opens `/account/verify` for an existing user. */
export function createRecoverySession(input: {
  kit: FunnelKit
  flow?: FunnelFlow
  priceVariant?: FunnelPriceVariant
  email: string
  name?: string
  userId?: string
  lang?: 'en' | 'ru'
}): FunnelSession {
  const session = createFunnelSession({ ...input, step: 'verify' })
  return { ...session, recovery: true, exp: Date.now() + RECOVERY_TTL_MS }
}

export function signFunnelToken(session: FunnelSession): string {
  const payloadB64 = b64url(Buffer.from(JSON.stringify(session), 'utf8'))
  return `${payloadB64}.${signPayload(payloadB64)}`
}

export function verifyFunnelToken(token: string | undefined | null): FunnelSession | null {
  if (!token || typeof token !== 'string') return null
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  const payloadB64 = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  if (!payloadB64 || !sig) return null
  const expected = signPayload(payloadB64)
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(fromB64url(payloadB64).toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const row = parsed as Record<string, unknown>
  if (row.v !== 1) return null
  if (typeof row.sid !== 'string' || !row.sid) return null
  if (!isFunnelKit(row.kit)) return null
  if (!isFunnelStep(row.step)) return null
  if (typeof row.exp !== 'number' || row.exp <= Date.now()) return null
  const flow = isFunnelFlow(row.flow) ? row.flow : undefined
  const priceVariant = flow && isFunnelPriceVariant(row.priceVariant) ? row.priceVariant : undefined
  if (!stepOrder(flow, priceVariant).includes(row.step)) return null
  const session: FunnelSession = {
    v: 1,
    sid: row.sid,
    kit: row.kit,
    step: row.step,
    exp: row.exp,
  }
  if (typeof row.userId === 'string') session.userId = row.userId
  if (typeof row.email === 'string') session.email = row.email
  if (typeof row.name === 'string') session.name = row.name
  if (typeof row.quizSessionId === 'string') session.quizSessionId = row.quizSessionId
  if (row.lang === 'en' || row.lang === 'ru') session.lang = row.lang
  if (flow) session.flow = flow
  if (priceVariant) session.priceVariant = priceVariant
  if (row.recovery === true) session.recovery = true
  return session
}

/** Move session forward; never moves backward. Extends TTL. */
export function advanceFunnelSession(session: FunnelSession, next: FunnelStep): FunnelSession {
  const current = stepIndex(session.step, session.flow, session.priceVariant)
  const target = stepIndex(next, session.flow, session.priceVariant)
  // A recovery link is single-purpose: once the visitor is verified it becomes a normal 2-hour session.
  const { recovery: _recovery, ...rest } = session
  return {
    ...rest,
    step: target > current ? next : session.step,
    exp: Date.now() + FUNNEL_TTL_MS,
  }
}

function bareUrlForFunnelStep(step: FunnelStep, kit: FunnelKit): string {
  switch (step) {
    case 'verify':
      return '/account/verify'
    case 'membership':
      return '/account/membership'
    case 'upsell_coach':
      return '/account/upsell?step=coach'
    case 'upsell_prompts':
      return '/account/upsell?step=prompts'
    case 'upsell_planners':
      return '/account/upsell?step=planners'
    case 'upsell_last':
      return '/account/upsell?step=last'
    case 'onboard':
      return '/account/onboard'
    case 'done':
      return '/app/dashboard'
    default:
      return `/start${kit === 'starter' ? '-kit' : ''}`
  }
}

export function urlForFunnelStep(
  step: FunnelStep,
  kit: FunnelKit,
  locale: AppLocale = DEFAULT_LOCALE,
): string {
  return withLocalePrefix(locale, bareUrlForFunnelStep(step, kit))
}

export function stepFromUpsellQuery(step: string | undefined): FunnelStep | null {
  if (step === 'coach') return 'upsell_coach'
  if (step === 'prompts') return 'upsell_prompts'
  if (step === 'planners') return 'upsell_planners'
  if (step === 'last') return 'upsell_last'
  return null
}

export function nextUrlAfter(
  step: FunnelStep,
  kit: FunnelKit,
  locale: AppLocale = DEFAULT_LOCALE,
  flow?: FunnelFlow,
  priceVariant?: FunnelPriceVariant,
): string {
  const order = stepOrder(flow, priceVariant)
  const i = Math.max(order.indexOf(step), 0)
  const next = order[Math.min(i + 1, order.length - 1)]!
  return urlForFunnelStep(next, kit, locale)
}

/** Landing page of a flow (where an expired funnel session is sent back to). */
export function flowLandingPath(flow: FunnelFlow, priceVariant?: FunnelPriceVariant): string {
  if (flow === 'start') return priceVariant === 'nine_v2' ? '/start-9-v2' : '/start'
  if (flow === 'claude_cert') return '/quiz/claude-ai-certification-long'
  if (flow === 'sub_out_new') return priceVariant ? `/start-kit-sub-out${variantSuffix(priceVariant)}` : '/start-kit-sub-out-new-offer'
  return `${flow === 'sub_in' ? '/start-kit-sub-in' : '/start-kit-sub-out'}${variantSuffix(priceVariant)}`
}

/** Step number shown in the funnel header (checkout is step 1) and the total, per flow. */
export function flowProgress(flow: FunnelFlow, priceVariant?: FunnelPriceVariant): { total: number; accountStep: number } {
  const total = flow === 'sub_in' || priceVariant === 'nine_v2' ? 5 : 6
  return { total, accountStep: total }
}
