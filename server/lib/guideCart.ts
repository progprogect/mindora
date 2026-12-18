/**
 * AI Creator Guides (`/alik-ai-creator`): catalog, cart pricing and languages.
 * The server always prices the cart itself; the browser's numbers are never trusted.
 * Keep GUIDES / TIERS / BUNDLE_ALL in step with `guides-landing/landing.html` (PRICES, TIERS, BUNDLE_ALL).
 */

export const GUIDE_FLOW = 'ai_creator_guides'

export const GUIDE_IDS = ['toolkit', 'os', 'realism', 'cinematic', 'video'] as const
export type GuideId = (typeof GUIDE_IDS)[number]

export const GUIDE_LANGS = ['ru', 'en', 'es', 'pt'] as const
export type GuideLang = (typeof GUIDE_LANGS)[number]

export const GUIDES: Record<GuideId, { name: string; file: string; priceCents: number }> = {
  toolkit: { name: 'AI Creator Toolkit', file: 'AI_CREATOR_TOOLKIT', priceCents: 999 },
  os: { name: 'AI Creator OS', file: 'AI_CREATOR_OS', priceCents: 1999 },
  realism: { name: 'Ultimate Realism', file: 'ULTIMATE_REALISM', priceCents: 2999 },
  cinematic: { name: 'Cinematic Imagery', file: 'CINEMATIC_IMAGERY', priceCents: 2999 },
  video: { name: 'AI Video Production', file: 'AI_VIDEO_PRODUCTION', priceCents: 3999 },
}

/** Discount on the whole cart by number of guides. All five cost the fixed bundle price. */
export const TIERS: Record<number, number> = { 2: 0.1, 3: 0.2, 4: 0.25 }
export const BUNDLE_ALL_CENTS = 7999

export const STRIPE_LOCALE: Record<GuideLang, 'ru' | 'en' | 'es' | 'pt-BR'> = {
  ru: 'ru',
  en: 'en',
  es: 'es',
  pt: 'pt-BR',
}

export function isGuideId(value: unknown): value is GuideId {
  return typeof value === 'string' && (GUIDE_IDS as readonly string[]).includes(value)
}

export function isGuideLang(value: unknown): value is GuideLang {
  return typeof value === 'string' && (GUIDE_LANGS as readonly string[]).includes(value)
}

/** Unknown or missing language falls back to English. */
export function normalizeLang(value: unknown): GuideLang {
  return isGuideLang(value) ? value : 'en'
}

/** Valid, de-duplicated guide ids in the order sent; anything unknown is dropped. */
export function normalizeItems(value: unknown): GuideId[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<GuideId>()
  for (const id of value) if (isGuideId(id)) seen.add(id)
  return [...seen]
}

export function cartTotalCents(ids: readonly GuideId[]): number {
  const n = ids.length
  if (n === 0) return 0
  if (n === GUIDE_IDS.length) return BUNDLE_ALL_CENTS
  const subCents = ids.reduce((sum, id) => sum + GUIDES[id].priceCents, 0)
  return Math.round(subCents * (1 - (TIERS[n] ?? 0)))
}

/** One line per guide; the discount is spread over the lines so they add up exactly to the cart total. */
export function priceCart(ids: readonly GuideId[]): { id: GuideId; unitAmount: number }[] {
  const n = ids.length
  if (n === 0) return []
  const total = cartTotalCents(ids)
  const sub = ids.reduce((sum, id) => sum + GUIDES[id].priceCents, 0)
  let acc = 0
  return ids.map((id, i) => {
    const cents = i === n - 1 ? total - acc : Math.round((GUIDES[id].priceCents * total) / sub)
    acc += cents
    return { id, unitAmount: cents }
  })
}

/** `metadata.items` is a comma list of ids. Unknown ids are ignored. */
export function parseItemsMetadata(raw: string | undefined | null): GuideId[] {
  return normalizeItems((raw ?? '').split(',').filter(Boolean))
}

/** `guides-private/<LANG>/<FILE>_<LANG>.pdf` */
export function guideFileName(id: GuideId, lang: GuideLang): string {
  const LU = lang.toUpperCase()
  return `${LU}/${GUIDES[id].file}_${LU}.pdf`
}

const UTM_KEY = /^utm_[a-z_]{1,30}$/
/** Stripe allows 50 metadata keys and 500 characters per value; a link must never be able to break checkout. */
export const MAX_UTM_KEYS = 10

/** Only `utm_*` labels, at most `MAX_UTM_KEYS` of them, values cut to 500 characters. */
export function sanitizeUtm(utm: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(utm ?? {})) {
    if (Object.keys(out).length >= MAX_UTM_KEYS) break
    if (UTM_KEY.test(key) && value) out[key] = value.slice(0, 500)
  }
  return out
}
