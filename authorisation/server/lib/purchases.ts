import { and, eq } from 'drizzle-orm'
import { db } from '../db/index.js'
import { purchases } from '../db/schema.js'

export const PLANNER_IDS = [
  'lets-get-productive',
  'deep-focus-at-work',
  'distraction-free',
  'overcoming-lazy-days',
  'personal-growth',
  'self-reflection-journal',
  'dream-bigger',
  'live-with-purpose',
  'find-your-passion',
  'financial-discipline',
] as const

export type PlannerId = (typeof PLANNER_IDS)[number]

export function isPlannerId(id: string): id is PlannerId {
  return (PLANNER_IDS as readonly string[]).includes(id)
}

function ownsPlannerBundle(owned: Set<string>) {
  return owned.has('planner-bundle') || owned.has('planner-bundle-library')
}

const PLANNER_CHECKOUT_NAMES: Record<PlannerId, string> = {
  'lets-get-productive': "Let's Get Productive Planner",
  'deep-focus-at-work': 'Deep Focus at Work Planner',
  'distraction-free': 'Distraction Free Planner',
  'overcoming-lazy-days': 'Overcoming Lazy Days Planner',
  'personal-growth': 'Personal Growth Planner',
  'self-reflection-journal': 'Self Reflection Journal',
  'dream-bigger': 'Dream Bigger Planner',
  'live-with-purpose': 'Live With Purpose Planner',
  'find-your-passion': 'Find Your Passion Workbook',
  'financial-discipline': 'Financial Discipline Planner',
}

export const COACH_SKU = 'mindora-ai-coach'
export const COACH_SKU_ALIAS = 'wise-ai-coach'
const COACH_SKUS = [COACH_SKU, COACH_SKU_ALIAS] as const

/**
 * One-time $1 funnel kits — permanent access, independent of subscription.
 * `kit-claudecert` / `kit-challenge` are retired (quizzes use trial-intent again) but kept
 * so any already-recorded purchases continue to unlock courses.
 */
export const KIT_SKUS = ['kit-starter', 'kit-guide', 'kit-claudecert', 'kit-challenge'] as const
export type KitSku = (typeof KIT_SKUS)[number]

export function isKitSku(sku: string): sku is KitSku {
  return (KIT_SKUS as readonly string[]).includes(sku)
}

export function kitSkuForKit(kit: string): KitSku | null {
  if (kit === 'starter') return 'kit-starter'
  if (kit === 'guide') return 'kit-guide'
  if (kit === 'claudecert') return 'kit-claudecert'
  if (kit === 'challenge') return 'kit-challenge'
  return null
}

export function skusForKit(kit: string): string[] {
  const kitSku = kitSkuForKit(kit)
  if (!kitSku) return []
  // Starter kit includes the Let's Get Productive planner (README).
  if (kit === 'starter') return [kitSku, 'planner-lets-get-productive']
  return [kitSku]
}

export async function hasAnyKit(userId: string): Promise<boolean> {
  const rows = await listPurchases(userId)
  return rows.some((row) => isKitSku(row.sku))
}

export function isCoachOffer(offerSlug: string) {
  return offerSlug === COACH_SKU || offerSlug === COACH_SKU_ALIAS
}

export function offerSlugsForLookup(offerSlug: string): string[] {
  if (isCoachOffer(offerSlug)) return [...COACH_SKUS]
  return [offerSlug]
}

export function offerAmountCents(offerSlug: string): number | null {
  if (isKitSku(offerSlug)) return 100
  if (offerSlug === 'planner-bundle') return 495
  if (offerSlug === 'planner-bundle-library') return 1180
  if (offerSlug === 'ultimate-prompt-library-oto') return 997
  if (offerSlug === 'ultimate-prompt-library') return 1995
  if (isCoachOffer(offerSlug)) return 1995
  if (offerSlug.startsWith('planner-')) return 295
  return null
}

export function offerCheckoutName(offerSlug: string): string {
  if (offerSlug === 'kit-starter') return 'Mindora AI Starter Kit'
  if (offerSlug === 'kit-guide') return 'Mindora Claude AI Guide Kit'
  if (offerSlug === 'kit-claudecert') return 'Mindora Claude AI Learning Plan'
  if (offerSlug === 'kit-challenge') return 'Mindora 28-Day AI Plan'
  if (offerSlug === 'ultimate-prompt-library' || offerSlug === 'ultimate-prompt-library-oto') {
    return 'Prompt Library'
  }
  if (offerSlug === 'planner-bundle' || offerSlug === 'planner-bundle-library') return 'All 10 planners'
  if (isCoachOffer(offerSlug)) return 'Mindora AI Coach'
  if (offerSlug.startsWith('planner-')) {
    const id = offerSlug.slice('planner-'.length)
    if (isPlannerId(id)) return PLANNER_CHECKOUT_NAMES[id]
    return 'Planner PDF'
  }
  return 'Add-on'
}

export function skusForOffer(offerSlug: string): string[] {
  if (offerSlug === 'planner-bundle' || offerSlug === 'planner-bundle-library') {
    return ['planner-bundle', ...PLANNER_IDS.map((id) => `planner-${id}`)]
  }
  if (offerSlug === 'ultimate-prompt-library-oto') return ['ultimate-prompt-library']
  // Sold on 28-29 Dec 2026 in `/start-9-v2` (page removed): kept so that a refund still closes what was bought.
  if (offerSlug === 'claude-work-bundle') return ['ultimate-prompt-library', ...skusForOffer('planner-bundle')]
  // Its last page: the same bundle and the AI coach together.
  if (offerSlug === 'claude-work-bundle-coach') return [...skusForOffer('claude-work-bundle'), COACH_SKU]
  if (isCoachOffer(offerSlug)) return [...COACH_SKUS]
  if (offerSlug.startsWith('kit-')) {
    const kit = offerSlug.slice('kit-'.length)
    return skusForKit(kit)
  }
  return [offerSlug]
}

export async function recordKitPurchase(userId: string, kit: string) {
  for (const sku of skusForKit(kit)) {
    await recordPurchase(userId, sku)
  }
}

export async function ownsOffer(userId: string, offerSlug: string) {
  const skus = skusForOffer(offerSlug)
  for (const sku of skus) {
    if (!(await hasSku(userId, sku))) return false
  }
  return skus.length > 0
}

export async function listPurchases(userId: string) {
  return db.select().from(purchases).where(eq(purchases.userId, userId))
}

export async function hasSku(userId: string, sku: string) {
  const rows = await db.select().from(purchases).where(eq(purchases.userId, userId))
  const owned = new Set(rows.map((row) => row.sku))
  if (owned.has(sku)) return true
  if (isCoachOffer(sku) && (owned.has(COACH_SKU) || owned.has(COACH_SKU_ALIAS))) return true
  if (sku.startsWith('planner-') && ownsPlannerBundle(owned)) return true
  return false
}

export async function recordPurchase(userId: string, offerSlug: string) {
  const skus = isCoachOffer(offerSlug) ? [COACH_SKU] : skusForOffer(offerSlug)
  for (const sku of skus) {
    try {
      await db.insert(purchases).values({ userId, sku })
    } catch {
      // unique — already owned
    }
  }
}

/**
 * Revoke SKUs granted by an offer refund. Never removes kit SKUs or SKUs
 * still owed by an owned kit (e.g. starter's Let's Get Productive planner).
 */
export async function revokeOfferPurchase(userId: string, offerSlug: string): Promise<string[]> {
  const toRemove = new Set(skusForOffer(offerSlug))
  for (const sku of KIT_SKUS) toRemove.delete(sku)

  const owned = await listPurchases(userId)
  for (const row of owned) {
    if (!isKitSku(row.sku)) continue
    const kit = row.sku.slice('kit-'.length)
    for (const keep of skusForKit(kit)) toRemove.delete(keep)
  }

  const removed: string[] = []
  for (const sku of toRemove) {
    const deleted = await db
      .delete(purchases)
      .where(and(eq(purchases.userId, userId), eq(purchases.sku, sku)))
      .returning({ sku: purchases.sku })
    if (deleted[0]) removed.push(deleted[0].sku)
  }
  return removed
}
