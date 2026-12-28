import type { FunnelFlow, KitCheckoutKey } from './funnelToken.js'
import { variantSuffix, type FunnelPriceVariant } from './funnelVariant.js'

type KitProduct = {
  name: string
  description: string
  cancelPath: string
  funnelSource: string
}

const LANDING_PRODUCTS: Record<'starter' | 'guide', KitProduct> = {
  starter: {
    name: 'Mindora AI Starter Kit',
    description:
      '6 AI courses · 2,000+ prompts · templates · gift course + planner · lifetime access',
    cancelPath: '/start-kit',
    funnelSource: 'start-kit',
  },
  guide: {
    name: 'Mindora Claude AI Guide Kit',
    description:
      'Claude AI Guide · 2,000+ prompts · templates · 3 practical courses + gift course · lifetime access',
    cancelPath: '/start',
    funnelSource: 'start',
  },
}

/** `-long` quiz variants: one-time Checkout (original quiz routes use trial-intent). The Claude one is $4.99, see below. */
const QUIZ_PRODUCTS: Record<QuizKit, KitProduct> = {
  claudecert: {
    name: 'Mindora Claude AI Learning Plan',
    description:
      '7-day Claude AI mastery course · 50+ lessons & exercises · Certificate of Mastery · prompts & templates · one-time payment',
    cancelPath: '/quiz/claude-ai-certification-long',
    funnelSource: 'claude-ai-certification',
  },
  challenge: {
    name: 'Mindora 28-Day AI Plan',
    description:
      'Your personalised 28-day AI plan · 28 daily 10-min lessons · a new AI tool every day · certificate · one-time payment',
    cancelPath: '/quiz/28-day-ai-challenge-long',
    funnelSource: '28-day-ai-challenge',
  },
}

export type QuizKit = 'claudecert' | 'challenge'

/** Stripe Checkout line of the $4.99 Claude quiz (client's text, EN / RU). */
export function claudeCertProduct(lang: 'en' | 'ru') {
  return {
    ...QUIZ_PRODUCTS.claudecert,
    ...(lang === 'ru'
      ? {
          name: 'Mindora: план по Claude AI + сертификат',
          description:
            'Личный план обучения Claude AI · пошаговые уроки для начинающих, 15 мин в день · практика для работы, документов, почты и творческих проектов · сертификат мастерства · промпты и шаблоны · доступ навсегда · разовый платёж',
        }
      : {
          name: 'Mindora Claude AI Plan + Certificate',
          description:
            'Personal Claude AI learning plan · step-by-step lessons for beginners, 15 min a day · practice for work, documents, email and creative projects · Certificate of Mastery · prompts & templates · lifetime access · one-time payment',
        }),
    image: '/funnel-assets/claude-certificate.jpg',
  }
}

export function isQuizKit(value: unknown): value is QuizKit {
  return value === 'claudecert' || value === 'challenge'
}

export function landingProduct(kit: 'starter' | 'guide') {
  return LANDING_PRODUCTS[kit]
}

export function quizProduct(kit: QuizKit) {
  return QUIZ_PRODUCTS[kit]
}

/** Landing kits + `-long` quiz kits (webhook fulfill / skip-sub). */
export function kitProduct(kit: KitCheckoutKey) {
  return isQuizKit(kit) ? QUIZ_PRODUCTS[kit] : LANDING_PRODUCTS[kit]
}

/** Map landing `variant` / explicit `kit` to an active funnel kit (starter | guide only). */
export function resolveLandingKit(input: { kit?: string; variant?: string }): 'starter' | 'guide' | null {
  const kit = input.kit?.trim()
  if (kit) {
    if (kit === 'starter' || kit === 'guide') return kit
    return null
  }

  const variant = (input.variant ?? '').trim().toLowerCase()
  if (variant === 'guide-claude' || variant === 'guide') return 'guide'
  if (variant === 'starter' || variant === 'default' || variant === '') return 'starter'
  return null
}

/**
 * What a landing Checkout sells. The guide landing is always flow `start`: $4.99 on `/start`, $9 on
 * `/start-9-v2` (variant `nine_v2`). The other flows sell the Starter Kit, and only Sub Out and its copy have a price variant (`offer`).
 */
export function landingCheckoutTarget(input: {
  kit?: string
  variant?: string
  flow?: FunnelFlow
  priceVariant?: FunnelPriceVariant
}): { kit: 'starter' | 'guide'; flow?: FunnelFlow; priceVariant?: FunnelPriceVariant } | null {
  const { flow } = input
  const kit = flow ? (flow === 'start' ? 'guide' : 'starter') : resolveLandingKit(input)
  if (!kit) return null
  if (kit === 'guide') return { kit, flow: 'start', priceVariant: input.priceVariant === 'nine_v2' ? 'nine_v2' : 'offer' }
  // The $9 variant belongs to the guide kit alone: the Starter Kit is never sold at that price.
  if (input.priceVariant === 'nine_v2') return null
  const priceVariant = flow === 'sub_out' || flow === 'sub_out_new' ? input.priceVariant : undefined
  return { kit, flow, priceVariant }
}

/** `profiles.funnelSource` / Stripe `metadata.funnel` of the account-last Starter Kit funnels (A/B reporting). */
export function flowFunnelSource(flow: FunnelFlow, priceVariant?: FunnelPriceVariant): string {
  // `/start` keeps the reporting source it had before it got a flow.
  if (flow === 'start') {
    return priceVariant === 'nine_v2' ? 'start-9-v2' : LANDING_PRODUCTS.guide.funnelSource
  }
  if (flow === 'claude_cert') return QUIZ_PRODUCTS.claudecert.funnelSource
  // The `offer` price variant of the copy keeps the source of the running $4.99 ads.
  if (flow === 'sub_out_new') return priceVariant ? `start-kit-sub-out${variantSuffix(priceVariant)}` : 'start-kit-sub-out-new-offer'
  return `${flow === 'sub_in' ? 'start-kit-sub-in' : 'start-kit-sub-out'}${variantSuffix(priceVariant)}`
}

/** Landing the Checkout `cancel_url` returns to. */
export function flowCancelPath(flow: FunnelFlow, priceVariant?: FunnelPriceVariant): string {
  if (flow === 'start') {
    return priceVariant === 'nine_v2' ? '/start-9-v2' : LANDING_PRODUCTS.guide.cancelPath
  }
  if (flow === 'claude_cert') return QUIZ_PRODUCTS.claudecert.cancelPath
  if (flow === 'sub_out_new') return priceVariant ? `/start-kit-sub-out${variantSuffix(priceVariant)}` : '/start-kit-sub-out-new-offer'
  return `${flow === 'sub_in' ? '/start-kit-sub-in' : '/start-kit-sub-out'}${variantSuffix(priceVariant)}`
}
