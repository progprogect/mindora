import { and, eq, isNull, sql } from 'drizzle-orm'
import { sendFunnelAccessEmail } from 'successwise-app/mail'
import { db } from '../db/index.js'
import { funnelActivationEmails, users } from '../db/schema.js'
import { recoveryLink } from './funnelAccess.js'
import { magicLink } from './funnelMagic.js'
import { isEntryFlow, isFunnelFlow, isFunnelKit } from './funnelToken.js'

/** The visitor has this long after the Checkout to reach the platform before the link is emailed. */
export const ACTIVATION_DELAY_MS = 10 * 60 * 1000
/** `/start` and the Claude quiz: 15 minutes after payment, then 24 hours after payment. */
export const START_EMAIL_DELAYS_MS = [15 * 60 * 1000, 24 * 60 * 60 * 1000]
const POLL_INTERVAL_MS = 60 * 1000
const MAX_ATTEMPTS = 3
const BATCH = 20

/** Queue the sign-in email(s) of a purchase. One row per funnel session and number: a repeated webhook is a no-op. */
export async function scheduleActivationEmail(input: {
  userId: string
  email: string
  sid: string
  kit: string
  flow?: string
  locale: 'en' | 'ru'
  delayMs?: number
}): Promise<void> {
  const delays = isEntryFlow(input.flow) ? START_EMAIL_DELAYS_MS : [input.delayMs ?? ACTIVATION_DELAY_MS]
  await db
    .insert(funnelActivationEmails)
    .values(
      delays.map((delay, i) => ({
        userId: input.userId,
        email: input.email,
        sid: input.sid,
        seq: i + 1,
        kit: input.kit,
        flow: input.flow ?? null,
        locale: input.locale,
        sendAt: new Date(Date.now() + delay),
      })),
    )
    .onConflictDoNothing({ target: [funnelActivationEmails.sid, funnelActivationEmails.seq] })
}

/** `/start`: the buyer reached `/account/verify`, so the 15-minute email is not needed (the 24 h one waits for a sign-in). */
export async function cancelFirstActivationEmail(sid: string): Promise<void> {
  await db
    .update(funnelActivationEmails)
    .set({ cancelledAt: new Date() })
    .where(
      and(
        eq(funnelActivationEmails.sid, sid),
        eq(funnelActivationEmails.seq, 1),
        isNull(funnelActivationEmails.sentAt),
        isNull(funnelActivationEmails.cancelledAt),
      ),
    )
}

/** Signed in (any way) since the row was queued. */
async function signedInSince(userId: string, since: Date): Promise<boolean> {
  const [user] = await db.select({ at: users.lastLoginAt }).from(users).where(eq(users.id, userId)).limit(1)
  return Boolean(user?.at && user.at >= since)
}

/** The visitor finished /account/verify: drop every unsent activation email for the account. */
export async function cancelActivationEmails(userId: string): Promise<void> {
  await db
    .update(funnelActivationEmails)
    .set({ cancelledAt: new Date() })
    .where(
      and(
        eq(funnelActivationEmails.userId, userId),
        isNull(funnelActivationEmails.sentAt),
        isNull(funnelActivationEmails.cancelledAt),
      ),
    )
}

/**
 * Claim due rows atomically (`FOR UPDATE SKIP LOCKED`) so two app instances never send the same email, then send.
 * A failed send releases the row for a retry, up to `MAX_ATTEMPTS`.
 */
export async function processDueActivationEmails(): Promise<number> {
  const claimed = await db.execute<{
    id: string
    user_id: string
    email: string
    kit: string
    flow: string | null
    locale: string
    attempts: number
    created_at: string | Date
  }>(sql`
    UPDATE funnel_activation_emails
    SET sent_at = now(), attempts = attempts + 1
    WHERE id IN (
      SELECT id FROM funnel_activation_emails
      WHERE sent_at IS NULL AND cancelled_at IS NULL AND attempts < ${MAX_ATTEMPTS} AND send_at <= now()
      ORDER BY send_at
      LIMIT ${BATCH}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, user_id, email, kit, flow, locale, attempts, created_at
  `)

  let sent = 0
  for (const row of claimed.rows) {
    const lang = row.locale === 'ru' ? 'ru' : 'en'
    try {
      if (!isFunnelKit(row.kit)) throw new Error(`unknown kit ${row.kit}`)
      const queuedAt = new Date(row.created_at)
      if (isEntryFlow(row.flow) && (await signedInSince(row.user_id, queuedAt))) {
        await db
          .update(funnelActivationEmails)
          .set({ sentAt: null, cancelledAt: new Date() })
          .where(eq(funnelActivationEmails.id, row.id))
        continue
      }
      await sendFunnelAccessEmail({
        to: row.email,
        kind: isEntryFlow(row.flow) ? 'magic' : 'activate',
        locale: lang,
        link:
          isEntryFlow(row.flow)
            ? // Both emails of a purchase are queued together, so they carry the same link.
              magicLink({ userId: row.user_id, iat: queuedAt.getTime(), lang })
            : recoveryLink({
                kit: row.kit,
                flow: isFunnelFlow(row.flow) ? row.flow : undefined,
                email: row.email,
                userId: row.user_id,
                lang,
              }),
      })
      sent += 1
    } catch (error) {
      console.error('[funnel-activation] send failed', row.id, error)
      await db
        .update(funnelActivationEmails)
        .set({ sentAt: null })
        .where(eq(funnelActivationEmails.id, row.id))
    }
  }
  return sent
}

export function startActivationEmailPoller(): void {
  const tick = () => {
    processDueActivationEmails().catch((error) => console.error('[funnel-activation] poll failed', error))
  }
  tick()
  const timer = setInterval(tick, POLL_INTERVAL_MS)
  timer.unref()
}
