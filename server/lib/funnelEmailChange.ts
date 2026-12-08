import { and, eq, gte, inArray } from 'drizzle-orm'
import type Stripe from 'stripe'
import { hasSku, ownsOffer } from 'successwise-app/purchases'
import { db } from '../db/index.js'
import { funnelConsents, profiles, purchases, sessions, subscriptions, upsellEvents, users } from '../db/schema.js'
import { sendExistingAccessEmail } from './funnelAccess.js'
import { cancelActivationEmails } from './funnelActivation.js'
import { ensureFunnelUser } from './funnelFulfillment.js'
import { isEntryFlow, type FunnelSession } from './funnelToken.js'
import { getStripe } from './stripe.js'
import { findBlockingSubscription, findUserIdByEmail, linkStripeCustomer } from './subscription.js'

/**
 * `/start` and the Claude quiz: the buyer confirmed (by code) another email than the one typed in Stripe, so they are signed in to another
 * account than the one that paid. Returns the account the funnel continues on.
 *
 * - Both accounts were created by this visit: the paid account takes the new email, the empty one is removed.
 * - Otherwise what this funnel bought moves to the signed-in account. What it already has is refunded (guide,
 *   upsells) or cancelled (the new trial). Only Stripe objects carrying this funnel session id are touched.
 */
export async function applyVerifiedEmail(session: FunnelSession, signedInId: string): Promise<string> {
  if (!isEntryFlow(session.flow) || session.step === 'onboard' || session.step === 'done') return signedInId
  const paidId = session.userId || (session.email ? await findUserIdByEmail(session.email) : null)
  if (!paidId || paidId === signedInId) return signedInId

  const [paid, signedIn] = await Promise.all([account(paidId), account(signedInId)])
  const customerId = paid?.profile?.stripeCustomerId
  if (!paid || !signedIn || !customerId) return signedInId

  const stripe = getStripe()
  const payments = (await stripe.paymentIntents.list({ customer: customerId, limit: 100 })).data.filter(
    (pi) => pi.status === 'succeeded' && (pi.metadata?.funnel_token_sid === session.sid || pi.metadata?.funnel_sid === session.sid),
  )
  const kitPayment = payments.find((pi) => pi.metadata?.funnel_token_sid === session.sid)
  // No kit payment of this session, or the kit has already left the account: nothing to move.
  if (!kitPayment || !(await hasSku(paidId, kitSkuOf(session)))) return signedInId
  const paidAt = new Date(kitPayment.created * 1000)

  const createdByThisVisit = paid.user.createdAt >= paidAt && !paid.user.lastLoginAt && signedIn.user.createdAt >= paidAt
  if (createdByThisVisit && (await isEmpty(signedInId, signedIn.profile?.stripeCustomerId))) {
    await renamePaidAccount(paidId, signedInId, signedIn.user.email)
    await updateCustomerEmail(customerId, signedIn.user.email)
    await cancelActivationEmails(paidId)
    return paidId
  }

  await moveFunnelPurchases({ session, paidId, signedIn, customerId, payments, kitPayment, paidAt })
  return signedInId
}

const kitSkuOf = (session: FunnelSession) => (session.kit === 'claudecert' ? 'kit-claudecert' : 'kit-guide')

async function account(userId: string) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1)
  if (!user) return null
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId)).limit(1)
  return { user, profile }
}

async function isEmpty(userId: string, stripeCustomerId?: string | null): Promise<boolean> {
  if (stripeCustomerId) return false
  const [bought] = await db.select({ id: purchases.id }).from(purchases).where(eq(purchases.userId, userId)).limit(1)
  const [sub] = await db.select({ id: subscriptions.id }).from(subscriptions).where(eq(subscriptions.userId, userId)).limit(1)
  return !bought && !sub
}

async function renamePaidAccount(paidId: string, emptyId: string, email: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.update(sessions).set({ userId: paidId }).where(eq(sessions.userId, emptyId))
    await tx.delete(users).where(eq(users.id, emptyId))
    // Signed in now: a link already sent to the mistyped address stops working.
    await tx.update(users).set({ email, lastLoginAt: new Date() }).where(eq(users.id, paidId))
    await tx.update(profiles).set({ email }).where(eq(profiles.userId, paidId))
  })
}

async function updateCustomerEmail(customerId: string, email: string): Promise<void> {
  try {
    await getStripe().customers.update(customerId, { email })
  } catch (error) {
    console.error('[funnel] Stripe customer email not updated', customerId, error)
  }
}

async function moveFunnelPurchases(input: {
  session: FunnelSession
  paidId: string
  signedIn: NonNullable<Awaited<ReturnType<typeof account>>>
  customerId: string
  payments: Stripe.PaymentIntent[]
  kitPayment: Stripe.PaymentIntent
  paidAt: Date
}): Promise<void> {
  const { session, paidId, signedIn, customerId, payments, kitPayment, paidAt } = input
  const stripe = getStripe()
  const toId = signedIn.user.id
  const email = signedIn.user.email
  const refund = (pi: Stripe.PaymentIntent) =>
    stripe.refunds.create({ payment_intent: pi.id }, { idempotencyKey: `email_change_refund_${pi.id}` })

  // Everything is decided on what the target account owned before the move; the database changes come last.
  const newSubs = (await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 20 })).data.filter(
    (sub) => sub.metadata?.funnel_sid === session.sid && sub.status !== 'canceled' && sub.status !== 'incomplete_expired',
  )
  const ownCustomer = signedIn.profile?.stripeCustomerId
  const alreadySubscribed = Boolean(ownCustomer && (await findBlockingSubscription(ownCustomer)))
  const alreadyHasKit = await hasSku(toId, kitSkuOf(session))
  const upsells = payments.filter((pi) => pi.id !== kitPayment.id && pi.metadata?.offerSlug)
  const owned: Stripe.PaymentIntent[] = []
  const moved: Stripe.PaymentIntent[] = []
  for (const pi of upsells) ((await ownsOffer(toId, pi.metadata.offerSlug!)) ? owned : moved).push(pi)

  if (alreadySubscribed) {
    for (const sub of newSubs) {
      await stripe.subscriptions.cancel(sub.id, undefined, { idempotencyKey: `email_change_cancel_${sub.id}` })
    }
  }
  if (alreadyHasKit) await refund(kitPayment)
  for (const pi of owned) await refund(pi)
  // A later refund by support must revoke the offer from the account that now has it.
  for (const pi of moved) await stripe.paymentIntents.update(pi.id, { metadata: { userId: toId } })

  const slugs = upsells.map((pi) => pi.metadata.offerSlug!)
  await db.transaction(async (tx) => {
    const rows = await tx
      .delete(purchases)
      .where(and(eq(purchases.userId, paidId), gte(purchases.createdAt, paidAt)))
      .returning({ sku: purchases.sku })
    if (rows.length) {
      await tx.insert(purchases).values(rows.map(({ sku }) => ({ userId: toId, sku }))).onConflictDoNothing()
    }
    await tx.update(funnelConsents).set({ userId: toId }).where(eq(funnelConsents.sid, session.sid))
    if (slugs.length) {
      await tx
        .update(upsellEvents)
        .set({ userId: toId })
        .where(and(eq(upsellEvents.userId, paidId), inArray(upsellEvents.offerSlug, slugs)))
    }
    if (newSubs.length) {
      await tx
        .delete(subscriptions)
        .where(and(eq(subscriptions.userId, paidId), inArray(subscriptions.stripeSubscriptionId, newSubs.map((s) => s.id))))
    }
    // The card of this purchase leaves the paid account; its emailed link stops working.
    await tx.update(profiles).set({ stripeCustomerId: null }).where(and(eq(profiles.userId, paidId), eq(profiles.stripeCustomerId, customerId)))
    await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, paidId))
  })

  if (!alreadySubscribed) {
    await ensureFunnelUser({ email, kit: session.kit, lang: session.lang, stripeCustomerId: customerId })
    if (newSubs[0]) await linkStripeCustomer(toId, customerId, newSubs[0])
  }
  await updateCustomerEmail(customerId, email)
  await cancelActivationEmails(paidId)
  if (alreadyHasKit) {
    await sendExistingAccessEmail({
      email,
      access: { userId: toId, name: signedIn.profile?.name ?? '', hasKit: true, hasSubscription: alreadySubscribed },
      kit: session.kit,
      flow: session.flow,
      lang: session.lang ?? 'en',
      amountCents: kitPayment.amount,
    })
  }
}
