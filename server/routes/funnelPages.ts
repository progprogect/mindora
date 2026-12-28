import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from 'hono'
import type Stripe from 'stripe'
import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { loadEnv } from '../env.js'
import { getRequestLocale } from '../lib/localeContext.js'
import { findKnownName } from '../lib/funnelAccess.js'
import { getStripe } from '../lib/stripe.js'
import { findUserIdByEmail } from '../lib/subscription.js'
import { fulfillCentPaymentIntent, fulfillKitCheckoutSession } from './stripeWebhook.js'
import { CENT_QUIZ_PATH, isCentPaymentIntent, isPaymentIntentId } from '../lib/centPayment.js'
import { withLocalePrefix, type AppLocale } from '../lib/localePath.js'
import { isFunnelPriceVariant, kitPricing, pricePayload, type FunnelPriceVariant } from '../lib/funnelVariant.js'
import { type FunnelUpsellProduct, nineV2LastOffer, resolveFunnelUpsell, START_UPSELL_COPY, CLAUDE_CERT_UPSELL_COPY } from '../lib/funnelOffers.js'
import { ownsOffer } from 'successwise-app/purchases'
import { cancelActivationEmails, cancelFirstActivationEmail } from '../lib/funnelActivation.js'
import { claimMagicLogin, verifyMagicToken } from '../lib/funnelMagic.js'
import { createSession, setSessionCookie } from 'successwise-app/session'
import {
  advanceFunnelSession,
  createFunnelSession,
  FUNNEL_COOKIE,
  FUNNEL_TTL_MS,
  flowLandingPath,
  flowProgress,
  isEntryFlow,
  isFunnelFlow,
  isFunnelKit,
  type FunnelFlow,
  type FunnelKit,
  type FunnelSession,
  type FunnelStep,
  nextUrlAfter,
  signFunnelToken,
  stepFromUpsellQuery,
  stepIndex,
  stepOrder,
  urlForFunnelStep,
  verifyFunnelToken,
} from '../lib/funnelToken.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function funnelPagesRoot(): string {
  const candidates = [
    path.resolve(process.cwd(), 'funnel-pages'),
    path.resolve(__dirname, '../../funnel-pages'),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'verify.html'))) return dir
  }
  return candidates[0]!
}

function cookieOpts() {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax' as const,
    secure: loadEnv().NODE_ENV === 'production',
    maxAge: Math.floor(FUNNEL_TTL_MS / 1000),
  }
}

/**
 * Outlives the 2-hour funnel session so an expired Claude quiz buyer goes back to the quiz, not to `/start`.
 * It only picks that redirect: it carries no identity and unlocks nothing.
 */
const FLOW_HINT_COOKIE = 'mindora_funnel_flow'
const FLOW_HINT_MAX_AGE = 30 * 24 * 60 * 60

export function setFunnelCookie(c: Context, token: string) {
  setCookie(c, FUNNEL_COOKIE, token, cookieOpts())
  const flow = verifyFunnelToken(token)?.flow
  if (flow === 'claude_cert') setCookie(c, FLOW_HINT_COOKIE, flow, { ...cookieOpts(), maxAge: FLOW_HINT_MAX_AGE })
  // The visitor moved on to another funnel: forget the quiz.
  else {
    if (getCookie(c, FLOW_HINT_COOKIE)) deleteCookie(c, FLOW_HINT_COOKIE, cookieOpts())
    if (getCookie(c, CENT_ENTRY_COOKIE)) deleteCookie(c, CENT_ENTRY_COOKIE, cookieOpts())
  }
}

/** Marks a buyer who entered through `-long-cent`, so an expired session returns to that quiz and not to `-long`. */
const CENT_ENTRY_COOKIE = 'mindora_funnel_cent'

export function setCentEntryCookie(c: Context) {
  setCookie(c, CENT_ENTRY_COOKIE, '1', { ...cookieOpts(), maxAge: FLOW_HINT_MAX_AGE })
  setCookie(c, FLOW_HINT_COOKIE, 'claude_cert', { ...cookieOpts(), maxAge: FLOW_HINT_MAX_AGE })
}

function hintedFlow(c: Context): FunnelFlow | undefined {
  return getCookie(c, FLOW_HINT_COOKIE) === 'claude_cert' ? 'claude_cert' : undefined
}

export function clearFunnelCookie(c: Context) {
  deleteCookie(c, FUNNEL_COOKIE, cookieOpts())
}

/**
 * Sub Out has no email field on the landing: the buyer types it on Stripe. Once the return from Checkout is fulfilled,
 * the account exists and its email / user id are added to the session for the rest of THIS request, so the page gets a
 * token that already knows the user (the billing routes refuse a token without one: `funnel_user_missing`).
 */
const sessionPatches = new WeakMap<Request, Partial<FunnelSession>>()

/**
 * `/start-9-v2` only: the upsells stay reachable until the account is set up: a skipped one can still be bought, a bought one
 * only shows what was bought. It has two upsells, the bundle on the `prompts` step and the coach, then the `last` page.
 * Every other funnel keeps its behaviour.
 */
function isStartNine(session: FunnelSession | null | undefined): session is FunnelSession {
  return session?.flow === 'start' && session.priceVariant === 'nine_v2'
}

/** `/start` and `/start-9-v2`: the membership page closes once the buyer has left it. The Claude quiz shares the page, not this rule. */
function closesMembership(session: FunnelSession | null | undefined): session is FunnelSession {
  return session?.flow === 'start'
}

/** The address after payment keeps its first token (step `membership`); the cookie knows that the buyer has moved on. */
function isStaleMembershipToken(fromQuery: string | undefined, fromCookie: string | undefined): boolean {
  const asked = verifyFunnelToken(fromQuery)
  if (!closesMembership(asked) || asked.step !== 'membership') return false
  const known = verifyFunnelToken(fromCookie)
  return known?.sid === asked.sid && known.step !== 'membership'
}

/** Is this an upsell the $9 buyer has already passed and may look at again? The session keeps its later step. */
function isPassedUpsell(session: FunnelSession, requested: FunnelStep): boolean {
  if (!isStartNine(session) || session.recovery || !requested.startsWith('upsell_')) return false
  if (session.step !== 'verify' && !session.step.startsWith('upsell_')) return false
  return stepIndex(requested, session.flow, session.priceVariant) < stepIndex(session.step, session.flow, session.priceVariant)
}

/** Back button from the browser's page cache: ask the server again instead of showing the page as it was before the choice. */
const RELOAD_FROM_CACHE = "<script>addEventListener('pageshow',function(e){if(e.persisted)location.reload()});</script>"

function readSession(c: Context): { session: FunnelSession; token: string } | null {
  const fromCookie = getCookie(c, FUNNEL_COOKIE)
  const queryToken = c.req.query('token')
  const fromQuery = isStaleMembershipToken(queryToken, fromCookie) ? undefined : queryToken
  const raw = fromQuery || fromCookie
  const verified = verifyFunnelToken(raw)
  if (!verified || !raw) return null
  const patch = sessionPatches.get(c.req.raw)
  const session = patch ? { ...verified, ...patch } : verified
  return { session, token: fromQuery || patch ? signFunnelToken(session) : raw }
}

/** Fills the `{{price}}`, `{{oldTotal}}`, `{{savings}}`, `{{off}}` placeholders of a price-aware page for its price variant. */
export function applyPriceTokens(html: string, variant?: FunnelPriceVariant): string {
  if (!html.includes('{{')) return html
  const pricing = kitPricing(variant)
  return html
    .replaceAll('{{price}}', pricing.display)
    .replaceAll('{{oldTotal}}', pricing.oldTotal)
    .replaceAll('{{savings}}', pricing.savings)
    .replaceAll('{{off}}', pricing.off)
}

function injectFunnel(html: string, funnel: Record<string, unknown>): string {
  const variant = isFunnelPriceVariant(funnel.priceVariant) ? funnel.priceVariant : undefined
  html = applyPriceTokens(html, variant)
  const json = JSON.stringify(funnel).replace(/</g, '\\u003c')
  const tag = `<script>window.FUNNEL=${json};</script>`
  if (html.includes('<head>')) return html.replace('<head>', `<head>\n${tag}`)
  return `${tag}\n${html}`
}

function day8Iso(): string {
  return new Date(Date.now() + 3 * 864e5).toISOString()
}

function loadPage(name: string): string {
  const file = path.join(funnelPagesRoot(), name)
  return readFileSync(file, 'utf8')
}

function htmlResponse(c: Context, body: string) {
  c.header('Content-Type', 'text/html; charset=utf-8')
  c.header('Cache-Control', 'no-store')
  return c.body(body, 200)
}

function previewAllowed(c: Context): boolean {
  if (c.req.query('preview') !== '1') return false
  return loadEnv().NODE_ENV !== 'production'
}

/** Keep preview/kit/lang on funnel links so local ?preview=1 chains stay open. */
function withPreviewQuery(c: Context, path: string): string {
  if (!previewAllowed(c)) return path
  const u = new URL(path, 'http://local.invalid')
  u.searchParams.set('preview', '1')
  const kit = c.req.query('kit')
  if (kit && !u.searchParams.has('kit')) u.searchParams.set('kit', kit)
  const lang = c.req.query('lang')
  if (lang && !u.searchParams.has('lang')) u.searchParams.set('lang', lang)
  const flow = c.req.query('flow')
  if (flow && !u.searchParams.has('flow')) u.searchParams.set('flow', flow)
  return `${u.pathname}${u.search}`
}

function stripePublishableKey(): string {
  const env = loadEnv()
  return env.STRIPE_PUBLISHABLE_KEY || process.env.VITE_STRIPE_PUBLISHABLE_KEY || ''
}

/**
 * The URL the visitor is on wins: `session.lang` is only the starting language picked at checkout,
 * so a switch on an upsell page must not bounce the next step back to the old language.
 */
function funnelLocale(c: Context, _session?: FunnelSession): AppLocale {
  return getRequestLocale(c)
}

/** Keep the signed session's language in step with the page language (emails, Stripe, reminders follow it). */
function syncSessionLang(c: Context, session: FunnelSession): FunnelSession {
  const locale = getRequestLocale(c)
  return session.lang === locale ? session : { ...session, lang: locale }
}

function funnelPayload(
  c: Context,
  session: FunnelSession,
  token: string,
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  const locale = funnelLocale(c, session)
  return {
    token,
    kit: session.kit,
    locale,
    preview: false,
    nextUrl: nextUrlAfter(session.step === 'done' ? 'onboard' : session.step, session.kit, locale, session.flow, session.priceVariant),
    day8: day8Iso(),
    dashboardUrl: withLocalePrefix(locale, '/app/dashboard'),
    email: session.email ?? '',
    name: session.name ?? '',
    stripePublishableKey: stripePublishableKey(),
    ...flowPayload(session.flow, session.priceVariant),
    ...extras,
  }
}

/** Header progress for the "account last" funnels: the pages show "Step N of total" from these. */
function flowPayload(flow: FunnelFlow | undefined, priceVariant?: FunnelPriceVariant): Record<string, unknown> {
  if (!flow) return {}
  return { flow, accountLast: true, stepTotal: flowProgress(flow, priceVariant).total, ...pricePayload(priceVariant) }
}

/** Where the signed-in-to-nothing visitor goes when the funnel session is missing or expired. */
function landingFor(flow: FunnelFlow | undefined, priceVariant?: FunnelPriceVariant, cent = false): string {
  if (flow === 'claude_cert' && cent) return CENT_QUIZ_PATH
  return flow ? flowLandingPath(flow, priceVariant) : '/start'
}

function redirectToCurrent(c: Context, session: FunnelSession) {
  const locale = funnelLocale(c, session)
  if (session.step === 'done') return c.redirect(withLocalePrefix(locale, '/app/dashboard'), 302)
  return c.redirect(urlForFunnelStep(session.step, session.kit, locale), 302)
}

function requestedFlow(c: Context): FunnelFlow | undefined {
  const raw = c.req.query('flow')
  return isFunnelFlow(raw) ? raw : undefined
}

/** Preview / dev only: price variant asked in the query (`?price_variant=offer`). */
function requestedPriceVariant(c: Context): FunnelPriceVariant | undefined {
  const raw = c.req.query('price_variant')
  return isFunnelPriceVariant(raw) ? raw : undefined
}

function previewKit(flow: FunnelFlow | undefined): FunnelKit {
  if (flow === 'claude_cert') return 'claudecert'
  return flow && flow !== 'start' ? 'starter' : 'guide'
}

/** Requested page step vs session progress — skip already finished steps. */
function guardStep(c: Context, session: FunnelSession, requested: FunnelStep): Response | null {
  if (session.step === 'done') {
    return c.redirect(withLocalePrefix(funnelLocale(c, session), '/app/dashboard'), 302)
  }
  const have = stepIndex(session.step, session.flow, session.priceVariant)
  const want = stepIndex(requested, session.flow, session.priceVariant)
  if (isPassedUpsell(session, requested)) return null
  // A page that is not part of this flow (e.g. /account/membership in Sub In) sends the visitor to their current step.
  if (want < 0 || want < have) return redirectToCurrent(c, session)
  return null
}

type PageFile = string | ((flow: FunnelFlow | undefined, priceVariant?: FunnelPriceVariant) => string)

function resolvePageFile(pageFile: PageFile, flow: FunnelFlow | undefined, priceVariant?: FunnelPriceVariant): string {
  return typeof pageFile === 'string' ? pageFile : pageFile(flow, priceVariant)
}

/** `/start-9-v2` has 5 steps; the header of the shared membership page is drawn for 6. */
function loadFlowPage(pageFile: PageFile, flow: FunnelFlow | undefined, priceVariant?: FunnelPriceVariant): string {
  const html = loadPage(resolvePageFile(pageFile, flow, priceVariant))
  if (flow !== 'start' || priceVariant !== 'nine_v2') return html
  return html
    .replace('<span class="steplabel">Step 2/6</span>', '<span class="steplabel">Step 2/5</span>')
    .replace('aria-label="Step 2 of 6"', 'aria-label="Step 2 of 5"')
    .replace('<li>3</li><li>4</li><li>5</li><li>6</li>', '<li>3</li><li>4</li><li>5</li>')
}

function serveAccountPage(
  c: Context,
  pageFile: PageFile,
  requested: FunnelStep,
  extras: (session: FunnelSession) => Record<string, unknown> = () => ({}),
) {
  if (previewAllowed(c)) {
    const flow = requestedFlow(c)
    const priceVariant = flow ? requestedPriceVariant(c) : undefined
    const kit = (c.req.query('kit') as FunnelKit) || previewKit(flow)
    const locale = funnelLocale(c)
    const previewExtras = extras(createFunnelSession({ kit, step: requested, flow, priceVariant }))
    const nextFromExtras =
      typeof previewExtras.nextUrl === 'string'
        ? previewExtras.nextUrl
        : nextUrlAfter(requested, kit, locale, flow, priceVariant)
    const html = injectFunnel(loadFlowPage(pageFile, flow, priceVariant), {
      token: 'PREVIEW',
      kit,
      locale,
      preview: true,
      day8: day8Iso(),
      dashboardUrl: withLocalePrefix(locale, '/app/dashboard'),
      email: c.req.query('email') || 'preview@mindoraacademy.com',
      name: c.req.query('name') || '',
      stripePublishableKey: stripePublishableKey(),
      ...flowPayload(flow, priceVariant),
      ...previewExtras,
      nextUrl: withPreviewQuery(c, nextFromExtras),
    })
    return htmlResponse(c, html)
  }

  const found = readSession(c)
  if (!found) return c.redirect(withLocalePrefix(funnelLocale(c), landingFor(requestedFlow(c) ?? hintedFlow(c), undefined, getCookie(c, CENT_ENTRY_COOKIE) === '1')), 302)

  let session = syncSessionLang(c, found.session)
  const blocked = guardStep(c, session, requested)
  if (blocked) return blocked
  const startNine = isStartNine(session)
  if (closesMembership(session) && session.step === 'membership' && requested !== 'membership') {
    session = advanceFunnelSession(session, 'upsell_prompts')
  }

  // Refresh cookie when token arrived via query (Stripe success_url).
  const token = signFunnelToken(session)
  setFunnelCookie(c, token)

  const payload = funnelPayload(c, session, token, extras(session))
  let html = injectFunnel(loadFlowPage(pageFile, session.flow, session.priceVariant), payload)
  if ((startNine && requested !== 'verify') || (closesMembership(session) && requested === 'membership')) html = html.replace('<head>', `<head>\n${RELOAD_FROM_CACHE}`)
  return htmlResponse(c, html)
}

export const funnelPageRoutes = new Hono()

/** Dev-only: mint a funnel session and redirect into the path (smoke / local QA). */
funnelPageRoutes.get('/dev/funnel-enter', (c) => {
  if (loadEnv().NODE_ENV === 'production') return c.text('Not found', 404)
  const kitRaw = c.req.query('kit') || 'guide'
  const kit = isFunnelKit(kitRaw) ? kitRaw : 'guide'
  const stepRaw = c.req.query('step') || 'verify'
  const step = (
    [
      'verify',
      'membership',
      'upsell_coach',
      'upsell_prompts',
      'upsell_planners',
      'upsell_last',
      'onboard',
      'done',
    ] as const
  ).includes(stepRaw as FunnelStep)
    ? (stepRaw as FunnelStep)
    : 'verify'
  const { token } = mintFunnelToken(kit, {
    step,
    flow: requestedFlow(c),
    priceVariant: requestedFlow(c) ? requestedPriceVariant(c) : undefined,
    email: c.req.query('email') || 'dev@mindoraacademy.com',
    name: c.req.query('name') || 'Dev User',
  })
  setFunnelCookie(c, token)
  const locale = funnelLocale(c)
  const dest = urlForFunnelStep(step, kit, locale)
  const sep = dest.includes('?') ? '&' : '?'
  return c.redirect(`${dest}${sep}token=${encodeURIComponent(token)}`, 302)
})

funnelPageRoutes.get('/start', (c) => {
  const locale = getRequestLocale(c)
  const html = injectFunnel(loadPage('landing-guides.html'), {
    kit: 'guide',
    flow: 'start',
    locale,
    preview: false,
    ...pricePayload('offer'),
  })
  return htmlResponse(c, html)
})

/** Copy of `/start` with a $9 entry and two upsells, see the price variant `nine_v2`: own landing and reporting source. */
funnelPageRoutes.get('/start-9-v2', (c) => {
  const html = injectFunnel(loadPage('landing-start-9-v2.html'), {
    kit: 'guide',
    flow: 'start',
    locale: getRequestLocale(c),
    preview: false,
    ...pricePayload('nine_v2'),
  })
  return htmlResponse(c, html)
})

funnelPageRoutes.get('/start-kit', (c) => {
  const locale = getRequestLocale(c)
  const html = injectFunnel(loadPage('landing.html'), {
    kit: 'starter',
    locale,
    preview: false,
  })
  return htmlResponse(c, html)
})

funnelPageRoutes.get('/start-kit-sub-out', (c) => {
  const html = injectFunnel(loadPage('landing-sub-out.html'), {
    kit: 'starter',
    flow: 'sub_out',
    locale: getRequestLocale(c),
    preview: false,
    ...pricePayload(),
  })
  return htmlResponse(c, html)
})

/**
 * Sub Out at $4.99 (split test, running ads): the kit is $4.99 (price variant `offer`), the membership and upsells use the
 * `sub_out_new` prices ($69 and the new upsell amounts). Sessions minted earlier as `sub_out` + `offer` still finish on the old pages.
 */
funnelPageRoutes.get('/start-kit-sub-out-offer', (c) => {
  const html = injectFunnel(loadPage('landing-sub-out-new.html'), {
    kit: 'starter',
    flow: 'sub_out_new',
    locale: getRequestLocale(c),
    preview: false,
    ...pricePayload('offer'),
  })
  return htmlResponse(c, html)
})

/**
 * Sub Out copy with its own prices ($69 membership, new upsell amounts): own landing, membership and upsell pages and
 * its own funnel flow `sub_out_new`. The kit stays $1. Not a price variant of `/start-kit-sub-out`.
 */
funnelPageRoutes.get('/start-kit-sub-out-new-offer', (c) => {
  const html = injectFunnel(loadPage('landing-sub-out-new.html'), {
    kit: 'starter',
    flow: 'sub_out_new',
    locale: getRequestLocale(c),
    preview: false,
    ...pricePayload(),
  })
  return htmlResponse(c, html)
})

funnelPageRoutes.get('/start-kit-sub-in', (c) => {
  const html = injectFunnel(loadPage('landing-sub-in.html'), {
    kit: 'starter',
    flow: 'sub_in',
    locale: getRequestLocale(c),
    preview: false,
  })
  return htmlResponse(c, html)
})

/**
 * Safety net for a late or missing `checkout.session.completed` webhook: on return from Stripe Checkout,
 * fulfil the kit purchase here so `/account/membership` finds the Stripe customer and saved card.
 * Idempotent — `fulfillKitCheckoutSession` skips payments that were already processed.
 */
async function fulfillCheckoutReturn(c: Context): Promise<void> {
  const sessionId = c.req.query('session_id')
  if (!sessionId || previewAllowed(c)) return
  const found = readSession(c)
  if (!found) return
  try {
    // `-long-cent` pays a PaymentIntent (no Checkout Session): its id travels in `session_id` for the GTM trigger.
    if (isPaymentIntentId(sessionId)) {
      const intent = await getStripe().paymentIntents.retrieve(sessionId)
      const intentMeta = (intent.metadata as Record<string, string> | null) ?? {}
      if (intent.status !== 'succeeded' || !isCentPaymentIntent(intentMeta)) return
      if (intentMeta.funnel_sid !== found.session.sid) return
      const synthetic = await fulfillCentPaymentIntent(intent)
      await bindSessionToBuyer(c, found.session, synthetic, intentMeta)
      return
    }
    const checkout = await getStripe().checkout.sessions.retrieve(sessionId)
    const metadata = (checkout.metadata as Record<string, string> | null) ?? {}
    // Both funnels pay in `payment` mode; `subscription` is kept for Sub In Checkouts created before the switch.
    const paid = checkout.payment_status === 'paid' || checkout.payment_status === 'no_payment_required'
    if ((checkout.mode !== 'payment' && checkout.mode !== 'subscription') || !paid) return
    if (metadata.funnel_sid !== found.session.sid) return
    await fulfillKitCheckoutSession(checkout, metadata)
    await bindSessionToBuyer(c, found.session, checkout, metadata)
  } catch (error) {
    // The webhook may still fulfil it; never block the verify page on this.
    console.error('[funnel] checkout return fulfilment failed', sessionId, error)
  }
}

/** Adds the buyer's email / name / user id (from the paid Checkout) to a funnel session that does not have them yet. */
async function bindSessionToBuyer(
  c: Context,
  session: FunnelSession,
  checkout: Stripe.Checkout.Session,
  metadata: Record<string, string>,
): Promise<void> {
  if (session.email && session.userId) return
  const email = (
    session.email ||
    metadata.email ||
    checkout.customer_details?.email ||
    checkout.customer_email ||
    ''
  )
    .trim()
    .toLowerCase()
  if (!email) return
  const patch: Partial<FunnelSession> = { email }
  const name = session.name || metadata.name?.trim() || checkout.customer_details?.name?.trim()
  if (name) patch.name = name
  const userId = session.userId || (await findUserIdByEmail(email).catch(() => null)) || undefined
  if (userId) patch.userId = userId
  sessionPatches.set(c.req.raw, patch)
}

/**
 * `/start` access email. The GET only posts itself, so a mail scanner that opens links does not use up the sign-in.
 */
funnelPageRoutes.get('/account/magic', (c) => {
  const token = c.req.query('token') ?? ''
  const login = verifyMagicToken(token)
  if (!login) return c.redirect(withLocalePrefix(funnelLocale(c), '/login'), 302)
  const label = login.lang === 'ru' ? 'Войти в Mindora Academy' : 'Sign in to Mindora Academy'
  const action = withLocalePrefix(login.lang, '/account/magic')
  // `token` passed the signature check: base64url and one dot only.
  return htmlResponse(
    c,
    `<!doctype html><html lang="${login.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Mindora Academy</title></head>
<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh">
<form method="post" action="${action}"><input type="hidden" name="token" value="${token}"><button style="font:inherit;padding:14px 24px">${label}</button></form>
<script>document.forms[0].submit()</script></body></html>`,
  )
})

funnelPageRoutes.post('/account/magic', async (c) => {
  const body = await c.req.parseBody()
  const login = verifyMagicToken(typeof body.token === 'string' ? body.token : undefined)
  if (!login || !(await claimMagicLogin(login))) {
    return c.redirect(withLocalePrefix(funnelLocale(c), '/login'), 303)
  }
  const session = await createSession(login.userId)
  setSessionCookie(c, session.token, session.expiresAt)
  await cancelActivationEmails(login.userId).catch((error) => console.error('[funnel] cancel emails failed', error))
  return c.redirect(withLocalePrefix(login.lang, '/app/dashboard'), 303)
})

funnelPageRoutes.get('/account/verify', async (c) => {
  await fulfillCheckoutReturn(c)
  const reached = readSession(c)?.session
  if (isEntryFlow(reached?.flow) && reached && !reached.recovery && !previewAllowed(c)) {
    await cancelFirstActivationEmail(reached.sid).catch((error) => console.error('[funnel] cancel email failed', error))
  }
  // The emailed activation link carries no name; take it from the account so the page does not ask for it again.
  const sessionForName = readSession(c)?.session
  let knownName = sessionForName?.name ?? ''
  if (!knownName && sessionForName?.flow && sessionForName.email) {
    knownName = await findKnownName(sessionForName.email).catch(() => '')
  }
  return serveAccountPage(c, 'verify.html', 'verify', (session) => ({
    // "Account last" flows verify at the very end, then onboard; the other funnels verify first, then membership.
    nextUrl: withLocalePrefix(funnelLocale(c, session), session.flow ? '/account/onboard' : '/account/membership'),
    email: session.email ?? c.req.query('email') ?? '',
    name: session.name || knownName,
  }))
})

funnelPageRoutes.get('/account/membership', async (c) => {
  // Sub Out lands here straight from Stripe: make sure the account and the saved card exist before the trial is started.
  await fulfillCheckoutReturn(c)
  return serveAccountPage(
    c,
    (flow) =>
      flow === 'sub_out_new' || isEntryFlow(flow)
        ? 'membership-sub-out-new.html'
        : flow === 'sub_out'
          ? 'membership-sub-out.html'
          : 'membership.html',
    'membership',
    (session) => ({
      nextUrl: withLocalePrefix(funnelLocale(c, session), '/account/upsell?step=prompts'),
      day8: day8Iso(),
    }),
  )
})

const UPSELL_OF_STEP: Partial<Record<FunnelStep, FunnelUpsellProduct>> = {
  upsell_prompts: 'prompt_library',
  upsell_planners: 'planners_bundle',
  upsell_coach: 'mindora_coach',
}

const NINE_V2_UPSELL_OF_STEP: typeof UPSELL_OF_STEP = {
  upsell_prompts: 'claude_bundle',
  upsell_coach: 'mindora_coach',
  upsell_last: 'claude_all',
}

async function ownsUpsell(session: FunnelSession, requested: FunnelStep): Promise<boolean> {
  const product = (isStartNine(session) ? NINE_V2_UPSELL_OF_STEP : UPSELL_OF_STEP)[requested]
  const offer = product ? resolveFunnelUpsell(product, 'offer', session.flow, session.priceVariant) : null
  if (!offer) return false
  try {
    const userId = session.userId || (session.email ? await findUserIdByEmail(session.email) : null)
    return Boolean(userId && (await ownsOffer(userId, offer.offerSlug)))
  } catch (error) {
    // The charge endpoint still refuses a second purchase; never block the page on this.
    console.error('[funnel] upsell ownership check failed', error)
    return false
  }
}

/** `/start` and the Claude quiz: an upsell the account already owns is not shown, the visitor goes straight to the next step. */
async function skipOwnedUpsell(c: Context, requested: FunnelStep): Promise<Response | null> {
  const session = previewAllowed(c) ? undefined : readSession(c)?.session
  if (!session || !isEntryFlow(session.flow) || session.recovery || guardStep(c, session, requested)) return null
  if (isPassedUpsell(session, requested) || !(await ownsUpsell(session, requested))) return null
  const order = stepOrder(session.flow, session.priceVariant)
  const next = order[order.indexOf(requested) + 1]!
  const { session: moved } = bumpFunnelCookie(c, session, next)
  return c.redirect(urlForFunnelStep(moved.step, moved.kit, funnelLocale(c, session)), 302)
}

funnelPageRoutes.get('/account/upsell', async (c) => {
  // Sub In lands here straight from Stripe (step=prompts&session_id=...): fulfil if the webhook is late.
  await fulfillCheckoutReturn(c)
  const q = c.req.query('step') || 'prompts'
  const requested = stepFromUpsellQuery(q)
  if (!requested) {
    return c.redirect(withLocalePrefix(funnelLocale(c), '/account/upsell?step=prompts'), 302)
  }

  // `/start-9-v2` has no planners page: they are in the bundle.
  const previewed = previewAllowed(c)
    ? { flow: requestedFlow(c), priceVariant: requestedPriceVariant(c) }
    : readSession(c)?.session
  const twoUpsells = previewed?.flow === 'start' && previewed.priceVariant === 'nine_v2'
  if (requested === 'upsell_planners' && twoUpsells) {
    return c.redirect(withPreviewQuery(c, withLocalePrefix(funnelLocale(c), '/account/upsell?step=coach')), 302)
  }

  const skip = await skipOwnedUpsell(c, requested)
  if (skip) return skip
  const seen = previewAllowed(c) ? undefined : readSession(c)?.session
  const upsellOwned = Boolean(seen && isPassedUpsell(seen, requested) && (await ownsUpsell(seen, requested)))
  // `/start-9-v2` ends with what is not bought yet; every other funnel has no such page.
  if (requested === 'upsell_last' && !twoUpsells) {
    return c.redirect(withPreviewQuery(c, withLocalePrefix(funnelLocale(c), '/account/upsell?step=prompts')), 302)
  }
  const owned = {
    bundle: seen && twoUpsells ? await ownsUpsell(seen, 'upsell_prompts') : c.req.query('last') === 'coach',
    coach: seen && twoUpsells ? await ownsUpsell(seen, 'upsell_coach') : c.req.query('last') === 'bundle',
  }

  const upsellPage: PageFile = (flow, priceVariant) =>
    flow === 'start' && priceVariant === 'nine_v2'
      ? 'upsell-start-9-v2.html'
      : flow === 'sub_out_new' || isEntryFlow(flow)
        ? 'upsell-new.html'
        : 'upsell.html'
  return serveAccountPage(c, upsellPage, requested, (session) => {
    const locale = funnelLocale(c, session)
    const next =
      requested === 'upsell_prompts'
        ? isStartNine(session)
          ? '/account/upsell?step=coach'
          : '/account/upsell?step=planners'
        : requested === 'upsell_planners'
          ? '/account/upsell?step=coach'
          : isStartNine(session) && requested === 'upsell_coach' && !(owned.bundle && owned.coach)
            ? '/account/upsell?step=last'
            : session.flow
              ? '/account/verify'
              : '/account/onboard'
    return {
      nextUrl: withLocalePrefix(locale, next),
      kit: session.kit,
      ...(upsellOwned ? { upsellOwned } : {}),
      ...(requested === 'upsell_last' ? { lastOffer: nineV2LastOffer(owned) } : {}),
      ...(session.flow === 'start' && !isStartNine(session) ? { upsellCopy: START_UPSELL_COPY } : {}),
      ...(session.flow === 'claude_cert' ? { upsellCopy: CLAUDE_CERT_UPSELL_COPY } : {}),
    }
  })
})

/**
 * Funnel HTML onboard when a funnel session exists.
 * Otherwise fall through to the React LMS onboard in the SPA.
 */
export async function maybeServeFunnelOnboard(c: Context, next: () => Promise<void | Response>) {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next()

  if (previewAllowed(c)) {
    const flow = requestedFlow(c)
    const kit = (c.req.query('kit') as FunnelKit) || previewKit(flow)
    const locale = funnelLocale(c)
    const html = injectFunnel(loadPage('onboard.html'), {
      token: 'PREVIEW',
      kit,
      locale,
      preview: true,
      ...flowPayload(flow, flow ? requestedPriceVariant(c) : undefined),
      dashboardUrl: withLocalePrefix(locale, '/app/dashboard'),
    })
    return htmlResponse(c, html)
  }

  const found = readSession(c)
  if (!found) return next()

  const session = syncSessionLang(c, found.session)
  const blocked = guardStep(c, session, 'onboard')
  if (blocked) return blocked

  const token = signFunnelToken(session)
  setFunnelCookie(c, token)
  const locale = funnelLocale(c, session)
  const html = injectFunnel(
    loadPage('onboard.html'),
    funnelPayload(c, session, token, {
      nextUrl: withLocalePrefix(locale, '/app/dashboard'),
      dashboardUrl: withLocalePrefix(locale, '/app/dashboard'),
    }),
  )
  return htmlResponse(c, html)
}

/** Dev/helper: mint a funnel token (used later by checkout webhook; useful for smoke tests). */
export function mintFunnelToken(kit: FunnelKit, extras: Partial<FunnelSession> = {}) {
  const session = createFunnelSession({ kit, ...extras })
  return { session, token: signFunnelToken(session) }
}

export function bumpFunnelCookie(c: Context, session: FunnelSession, next: FunnelStep) {
  const updated = advanceFunnelSession(session, next)
  const token = signFunnelToken(updated)
  setFunnelCookie(c, token)
  return { session: updated, token }
}
