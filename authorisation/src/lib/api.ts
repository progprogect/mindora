import { en, ru } from '@/i18n/messages'
import { readStoredLocale, type Locale } from '@/i18n/locale'

export type CurrentUser = {
  name: string
  email: string
  onboardingComplete: boolean
  pacePreference?: string
  focusCategory?: string
  funnelSource?: string
  joinDate?: number
  planTier?: string
  locale?: 'en' | 'ru'
  streakCount: number
  xp: number
  lastActivityDate?: string | null
}

export type ChargeResult = {
  success: boolean
  alreadyPurchased?: boolean
  reason?: string
  error?: string
  code?: string
  checkoutUrl?: string
}

export class ApiError extends Error {
  status: number
  code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'include',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const data: unknown = await response.json().catch(() => ({}))
  if (!response.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Request failed (${response.status})`
    const code =
      data && typeof data === 'object' && 'code' in data && typeof (data as { code: unknown }).code === 'string'
        ? (data as { code: string }).code
        : undefined
    throw new ApiError(message, response.status, code)
  }
  return data as T
}

export function apiErrorMessage(error: unknown, t: (key: string) => string, fallback: string) {
  if (error instanceof ApiError && error.code) return t(`errors.${error.code}`)
  return fallback
}

export function chargeErrorMessage(
  result: { error?: string; code?: string },
  t: (key: string) => string,
  fallback: string,
) {
  if (result.code) return t(`errors.${result.code}`)
  return fallback
}

export async function fetchCurrentUser(): Promise<CurrentUser | null> {
  const response = await fetch('/api/me', { credentials: 'include' })
  if (response.status === 401) return null
  const data: unknown = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ApiError('Failed to load session', response.status)
  }
  return data as CurrentUser
}

export async function sendOtp(email: string, locale?: 'en' | 'ru') {
  await apiJson<{ ok: true }>('/api/auth/otp/send', {
    method: 'POST',
    body: JSON.stringify({ email, locale }),
  })
}

export async function saveLocale(locale: 'en' | 'ru') {
  await apiJson<{ ok: true }>('/api/me/locale', {
    method: 'PATCH',
    body: JSON.stringify({ locale }),
  })
}

export async function verifyOtp(email: string, code: string) {
  await apiJson<{ ok: true }>('/api/auth/otp/verify', {
    method: 'POST',
    body: JSON.stringify({ email, code }),
  })
}

export async function signOut() {
  await apiJson<{ ok: true }>('/api/auth/signout', { method: 'POST', body: '{}' })
}

export async function completeProfile(args: {
  name: string
  planTier: string
  quizAnswers?: unknown
  quizRole?: string
  funnelSource?: string
}) {
  return apiJson<{ id?: string }>('/api/me', {
    method: 'PATCH',
    body: JSON.stringify(args),
  })
}

export async function completeOnboarding(args: { pacePreference: string; focusCategory: string }) {
  return apiJson<{ id?: string }>('/api/me/onboard', {
    method: 'POST',
    body: JSON.stringify(args),
  })
}

export async function updateFunnelSource(args: { funnelSource: string; focusCategory?: string }) {
  return apiJson<{ id?: string | null }>('/api/me/funnel-source', {
    method: 'PATCH',
    body: JSON.stringify(args),
  })
}

export async function syncEmailAfterSetup(args: { oldEmail: string; newEmail: string; funnel?: string }) {
  return apiJson<{ ok: true }>('/api/me/sync-email', {
    method: 'POST',
    body: JSON.stringify(args),
  })
}

export async function fetchUpsellStatus(offerSlug: string) {
  return apiJson<{ status: string }>(`/api/upsell/${encodeURIComponent(offerSlug)}`)
}

export async function fetchHasSavedCard() {
  return apiJson<boolean>('/api/upsell/has-card')
}

export async function recordUpsellEvent(args: {
  offerSlug: string
  action: string
  reason?: string
  source?: string
}) {
  return apiJson<{ id?: string }>('/api/upsell/event', {
    method: 'POST',
    body: JSON.stringify(args),
  })
}

export async function recordUpsellFailure(args: { offerSlug: string; reason: string; source?: string }) {
  return recordUpsellEvent({
    offerSlug: args.offerSlug,
    action: 'failed',
    reason: args.reason,
    source: args.source,
  })
}

export async function chargeUpsell(args: { offerSlug: string; attribution?: unknown; returnPath?: string }) {
  return apiJson<ChargeResult>('/api/upsell/charge', {
    method: 'POST',
    body: JSON.stringify({
      offerSlug: args.offerSlug,
      attribution: args.attribution,
      returnPath: args.returnPath ?? checkoutReturnPath(),
    }),
  })
}

export function checkoutReturnPath() {
  const url = new URL(window.location.href)
  url.searchParams.delete('session_id')
  url.searchParams.delete('upsell')
  return `${url.pathname}${url.search}`
}

export async function completeUpsellCheckout(sessionId: string) {
  return apiJson<{ success: boolean; offerSlug?: string; reason?: string; error?: string }>(
    `/api/upsell/complete?session_id=${encodeURIComponent(sessionId)}`,
  )
}

/** Charge saved card, or redirect to Stripe Checkout when `checkoutUrl` is returned. */
export async function buyOffer(args: { offerSlug: string; attribution?: unknown }): Promise<ChargeResult> {
  const result = await chargeUpsell(args)
  if (result.checkoutUrl) {
    window.onbeforeunload = null
    window.location.assign(result.checkoutUrl)
  }
  return result
}

/** Setup OTO: switch trial/monthly Stripe Price to $59.99/year. Does not use charge. */
export async function switchToAnnual(): Promise<ChargeResult> {
  return apiJson<ChargeResult>('/api/upsell/switch-annual', {
    method: 'POST',
    body: '{}',
  })
}

function upsellMessage(locale: Locale, key: 'app.common.upsellSavedCardNote' | 'app.common.upsellStripeNote') {
  const table = locale === 'ru' ? ru : en
  return table[key]
}

export function upsellPaymentNote(hasSavedCard: boolean | undefined, locale?: Locale) {
  const loc = locale ?? readStoredLocale()
  if (hasSavedCard === true) return upsellMessage(loc, 'app.common.upsellSavedCardNote')
  return upsellMessage(loc, 'app.common.upsellStripeNote')
}

export async function fetchPromptVaultKey() {
  return apiJson<{ key: 'prompt-vault' | null }>('/api/upsell/prompt-vault-key')
}

export type ProgressPayload = {
  lessons: Array<{
    courseId: string
    lessonSlug: string
    status: string
    xpEarned: number
    completedAt: number | null
  }>
  badges: Array<{ badgeId: string; earnedAt: number }>
  user: { xp: number; streakCount: number; lastActivityDate: string | null }
  lastOpened: { courseId: string; lessonSlug: string } | null
}

export async function fetchProgress() {
  const data = await apiJson<ProgressPayload>('/api/progress')
  return { ...data, lastOpened: data.lastOpened ?? null, lessons: data.lessons ?? [] }
}

export async function openLesson(args: { courseSlug: string; lessonSlug: string }) {
  return apiJson<{ lastOpened: { courseId: string; lessonSlug: string } }>('/api/progress/open', {
    method: 'POST',
    body: JSON.stringify(args),
  })
}

export async function completeLesson(args: {
  courseSlug: string
  lessonSlug: string
  xpValue: number
  correct?: number
  total?: number
  localDate?: string
  moduleLessonSlugs?: string[]
  totalLessons?: number
}) {
  return apiJson<{
    alreadyCompleted: boolean
    xpEarned: number
    newBadges: string[]
    newStreak: number
    dailyBonusApplied: boolean
    stats: { xp: number; streakCount: number; lastActivityDate: string | null }
  }>('/api/progress/complete', { method: 'POST', body: JSON.stringify(args) })
}

export type SubscriptionDto = {
  status: string
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
  cancellable: boolean
  isYearly?: boolean
  /** `trial` while trialing, `active` when paid, `other` otherwise. */
  state?: 'trial' | 'active' | 'other'
  /** End of the free period (unix seconds). */
  trialEnd?: number | null
  /** Recurring amount in cents: what the next charge will be. */
  priceCents?: number | null
  /** Whether the $19.99 cancel offer may be shown. */
  retentionOffer?: 'available' | 'used' | 'unavailable'
} | null

export async function fetchSubscription() {
  return apiJson<SubscriptionDto>('/api/me/subscription')
}

export async function openBillingPortal() {
  return apiJson<{ url: string }>('/api/me/subscription/portal', {
    method: 'POST',
    body: JSON.stringify({ returnUrl: `${window.location.origin}/app/profile` }),
  })
}

export async function cancelSubscription() {
  return apiJson<{ immediate: boolean }>('/api/me/subscription/cancel', {
    method: 'POST',
    body: '{}',
  })
}

/** Price of the cancel retention offer, in cents (the server applies the real Stripe price). */
export const RETENTION_PRICE_CENTS = 1999

export async function acceptRetentionOffer() {
  return apiJson<{ alreadyApplied: boolean; subscription: NonNullable<SubscriptionDto> }>(
    '/api/me/subscription/retention-accept',
    { method: 'POST', body: '{}' },
  )
}

export async function resumeSubscription() {
  return apiJson<{ resumed: boolean; subscription: NonNullable<SubscriptionDto> }>('/api/me/subscription/resume', {
    method: 'POST',
    body: '{}',
  })
}

/** Cancel-flow analytics (state and price are taken from the subscription on the server). */
export function reportCancelEvent(event: 'cancel_flow_opened' | 'cancel_step1_stay' | 'retention_offer_shown') {
  void apiJson('/api/me/subscription/event', { method: 'POST', body: JSON.stringify({ event }) }).catch(() => undefined)
}

export async function updateName(name: string) {
  return apiJson<{ ok: true; name: string }>('/api/me/name', {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
}

export async function updatePreferences(args: { pacePreference?: string; focusCategory?: string }) {
  return apiJson<{ id?: string | null }>('/api/me/preferences', {
    method: 'PATCH',
    body: JSON.stringify(args),
  })
}

export async function fetchPurchases() {
  return apiJson<{ purchases: Array<{ sku: string; createdAt: number; amountCents: number | null }> }>(
    '/api/purchases',
  )
}

export type MaterialListItem = {
  slug: string
  title: string
  description: string | null
  type: string
  publishedAt: number | null
  hasFile: boolean
  localeFallback: boolean
}

export type MaterialDetail = MaterialListItem & {
  body: string | null
  fileUrl: string | null
}

export async function fetchMaterials(locale?: 'en' | 'ru') {
  const q = locale ? `?locale=${locale}` : ''
  return apiJson<{ materials: MaterialListItem[]; total: number; locale: 'en' | 'ru' }>(`/api/materials${q}`)
}

export async function fetchMaterial(slug: string, locale?: 'en' | 'ru') {
  const q = locale ? `?locale=${locale}` : ''
  return apiJson<{ material: MaterialDetail; locale: 'en' | 'ru' }>(
    `/api/materials/${encodeURIComponent(slug)}${q}`,
  )
}

export async function fetchMindoraUsage() {
  return apiJson<{ used: number; limit: number; unlocked: boolean }>('/api/mindora/usage')
}

export async function fetchMindoraThreads() {
  return apiJson<{
    threads: Array<{
      id: string
      title: string
      updatedAt: number
      lastMessageAt: number
      preview: string
      messageCount: number
      createdAt: number
    }>
  }>('/api/mindora/threads')
}

export async function fetchMindoraThread(id: string) {
  return apiJson<{
    id: string
    title: string
    messages: Array<{ id: string; role: string; content: string; createdAt: number }>
  }>(`/api/mindora/threads/${id}`)
}

export async function sendMindoraMessage(args: { text: string; threadId?: string; localDate?: string; locale?: 'en' | 'ru' }) {
  const response = await fetch('/api/mindora/messages', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  const data = (await response.json().catch(() => ({}))) as {
    locked?: boolean
    quota?: { used: number; limit: number; unlocked: boolean }
    threadId?: string
    reply?: string
    error?: string
    code?: string
  }
  if (response.status === 402) return { locked: true as const, quota: data.quota }
  if (!response.ok) throw new ApiError(data.error || 'Mindora failed', response.status, data.code)
  return data
}
