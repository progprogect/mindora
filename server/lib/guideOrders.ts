import { and, eq, isNull, lt, or, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '../db/index.js'
import { guideOrders } from '../db/schema.js'
import { publicOriginFromEnv } from './funnelOrigin.js'
import { GUIDE_FLOW, normalizeLang, parseItemsMetadata, type GuideId, type GuideLang } from './guideCart.js'
import { guideLinks, sendGuidesEmail } from './guideMail.js'

/** A webhook retry that arrives while the first delivery is still sending waits this long before taking over. */
const MAIL_CLAIM_MS = 2 * 60 * 1000
/** "Send the email again" button cooldown. */
export const RESEND_COOLDOWN_MS = 60 * 1000

export type PaidGuideOrder = {
  sessionId: string
  email: string | null
  lang: GuideLang
  items: GuideId[]
  amountCents: number
  utm: Record<string, string>
}

/** The session of an AI Creator Guides purchase that was actually paid, else null (any other funnel's session). */
export function readPaidGuideSession(session: Stripe.Checkout.Session): PaidGuideOrder | null {
  const metadata = session.metadata ?? {}
  if (metadata.flow !== GUIDE_FLOW) return null
  if (session.payment_status !== 'paid') return null
  const items = parseItemsMetadata(metadata.items)
  if (items.length === 0) return null
  const utm: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata)) if (key.startsWith('utm_') && value) utm[key] = value
  return {
    sessionId: session.id,
    email: session.customer_details?.email ?? session.customer_email ?? null,
    lang: normalizeLang(metadata.lang),
    items,
    amountCents: session.amount_total ?? 0,
    utm,
  }
}

async function upsertOrder(order: PaidGuideOrder): Promise<void> {
  await db
    .insert(guideOrders)
    .values({
      sessionId: order.sessionId,
      email: order.email,
      lang: order.lang,
      items: order.items.join(','),
      amountCents: order.amountCents,
      utm: order.utm,
    })
    .onConflictDoNothing({ target: guideOrders.sessionId })
}

async function sendOrderEmail(order: PaidGuideOrder): Promise<void> {
  if (!order.email) {
    console.warn('[guides] paid session without an email, nothing to send', order.sessionId)
    return
  }
  await sendGuidesEmail({
    to: order.email,
    lang: order.lang,
    links: guideLinks(publicOriginFromEnv(), order.sessionId, order.items),
  })
}

/**
 * Webhook side (`checkout.session.completed`): records the order and sends the delivery email exactly once.
 * The email is claimed in the database first, so Stripe's repeated deliveries and parallel instances cannot double-send.
 * A failed send releases the claim and throws, so the webhook answers 500 and Stripe retries it.
 */
export async function fulfillGuideOrder(session: Stripe.Checkout.Session): Promise<void> {
  const order = readPaidGuideSession(session)
  if (!order) return
  await upsertOrder(order)

  const claimed = await db
    .update(guideOrders)
    .set({ mailClaimAt: new Date() })
    .where(
      and(
        eq(guideOrders.sessionId, order.sessionId),
        isNull(guideOrders.mailSentAt),
        or(isNull(guideOrders.mailClaimAt), lt(guideOrders.mailClaimAt, new Date(Date.now() - MAIL_CLAIM_MS))),
      ),
    )
    .returning({ id: guideOrders.id })
  if (claimed.length === 0) return

  try {
    await sendOrderEmail(order)
  } catch (error) {
    await db.update(guideOrders).set({ mailClaimAt: null }).where(eq(guideOrders.sessionId, order.sessionId))
    throw error
  }
  await db.update(guideOrders).set({ mailSentAt: new Date() }).where(eq(guideOrders.sessionId, order.sessionId))
  console.log('[guides] email sent', order.sessionId, order.lang, order.items.join(','))
}

/**
 * "Send the email again" from the thank-you page. Not more often than once per `RESEND_COOLDOWN_MS` per order
 * (atomic in the database). Returns false while the cooldown runs.
 */
export async function resendGuideEmail(session: Stripe.Checkout.Session): Promise<boolean> {
  const order = readPaidGuideSession(session)
  if (!order) return false
  await upsertOrder(order)
  const taken = await db
    .update(guideOrders)
    .set({ resendAt: new Date() })
    .where(
      and(
        eq(guideOrders.sessionId, order.sessionId),
        or(isNull(guideOrders.resendAt), lt(guideOrders.resendAt, new Date(Date.now() - RESEND_COOLDOWN_MS))),
      ),
    )
    .returning({ id: guideOrders.id })
  if (taken.length === 0) return false
  try {
    await sendOrderEmail(order)
  } catch (error) {
    await db.update(guideOrders).set({ resendAt: null }).where(eq(guideOrders.sessionId, order.sessionId))
    throw error
  }
  await db
    .update(guideOrders)
    .set({ mailSentAt: sql`coalesce(${guideOrders.mailSentAt}, now())` })
    .where(eq(guideOrders.sessionId, order.sessionId))
  return true
}
