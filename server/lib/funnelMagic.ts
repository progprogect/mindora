import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, isNull, lt, or } from 'drizzle-orm'
import { db } from '../db/index.js'
import { users } from '../db/schema.js'
import { loadEnv } from '../env.js'
import { withLocalePrefix } from './localePath.js'
import { publicOriginFromEnv } from './funnelOrigin.js'
import { RECOVERY_TTL_MS } from './funnelToken.js'

/**
 * One-click sign-in link of the `/start` access emails. It only signs in: it is not a funnel token, so it cannot
 * charge the saved card. Valid for 5 days and until the account is signed in to for the first time after `iat`.
 */
export type MagicLogin = { userId: string; iat: number; lang: 'en' | 'ru' }

const sign = (payload: string) =>
  createHmac('sha256', loadEnv().SESSION_SECRET).update(`magic-login.${payload}`).digest('base64url')

export function signMagicToken(login: MagicLogin): string {
  const payload = Buffer.from(JSON.stringify(login), 'utf8').toString('base64url')
  return `${payload}.${sign(payload)}`
}

export function verifyMagicToken(token: string | undefined, now = Date.now()): MagicLogin | null {
  const [payload, signature] = (token ?? '').split('.')
  if (!payload || !signature) return null
  const a = Buffer.from(signature)
  const b = Buffer.from(sign(payload))
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const row = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as MagicLogin
    if (typeof row.userId !== 'string' || typeof row.iat !== 'number' || now >= row.iat + RECOVERY_TTL_MS) return null
    return { userId: row.userId, iat: row.iat, lang: row.lang === 'ru' ? 'ru' : 'en' }
  } catch {
    return null
  }
}

export function magicLink(login: MagicLogin): string {
  const path = withLocalePrefix(login.lang, `/account/magic?token=${encodeURIComponent(signMagicToken(login))}`)
  return `${publicOriginFromEnv()}${path}`
}

/** Takes the link's single use: false when the account has been signed in to since the link was issued. */
export async function claimMagicLogin(login: MagicLogin): Promise<boolean> {
  const claimed = await db
    .update(users)
    .set({ lastLoginAt: new Date() })
    .where(and(eq(users.id, login.userId), or(isNull(users.lastLoginAt), lt(users.lastLoginAt, new Date(login.iat)))))
    .returning({ id: users.id })
  return claimed.length > 0
}
