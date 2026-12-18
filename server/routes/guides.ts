import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { getMimeType } from 'hono/utils/mime'
import { z } from 'zod'
import { loadEnv } from '../env.js'
import {
  GUIDES,
  GUIDE_FLOW,
  STRIPE_LOCALE,
  guideFileName,
  isGuideId,
  normalizeItems,
  normalizeLang,
  parseItemsMetadata,
  priceCart,
  sanitizeUtm,
  type GuideLang,
} from '../lib/guideCart.js'
import { RESEND_COOLDOWN_MS, readPaidGuideSession, resendGuideEmail } from '../lib/guideOrders.js'
import { getStripe } from '../lib/stripe.js'

/** Public address of the landing: https://www.mindoraacademy.com/alik-ai-creator */
export const GUIDES_PAGE_PATH = '/alik-ai-creator'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function firstExisting(dirName: string, probe: string): string {
  const candidates = [path.resolve(process.cwd(), dirName), path.resolve(__dirname, '../..', dirName)]
  return candidates.find((dir) => existsSync(path.join(dir, probe))) ?? candidates[0]!
}

/** Landing, thank-you page and their images (public). */
const landingRoot = () => firstExisting('guides-landing', 'landing.html')
/** The PDFs. Never served as static files: only through `/api/guides/download` for a paid order. */
const pdfRoot = () => firstExisting('guides-private', 'EN')

/** Where Stripe sends the buyer back: the configured origin, else the host the request came to. */
function returnOrigin(c: Context): string {
  const configured = loadEnv().PUBLIC_ORIGIN.replace(/\/$/, '')
  return configured || new URL(c.req.url).origin
}

const checkoutSchema = z.object({
  items: z.array(z.string()).max(20),
  lang: z.string().optional(),
  utm: z.record(z.string(), z.string()).optional(),
})

const NOTE: Record<GuideLang, { desc: string; note: string }> = {
  ru: {
    desc: 'PDF-гайд · автор Алик Билялов · продавец Mindora Academy',
    note: 'Оплата проводится через компанию Scalion Ltd и сайт Mindora Academy. В банковской выписке вы увидите название MINDORA ACADEMY. Это единоразовое списание: подписки нет, повторных списаний не будет.',
  },
  en: {
    desc: 'PDF guide · by Alik Bilyalov · sold by Mindora Academy',
    note: 'Payment is processed by Scalion Ltd via the Mindora Academy website. Your bank statement will show MINDORA ACADEMY. This is a one-time charge: no subscription, no repeat charges.',
  },
  es: {
    desc: 'Guía en PDF · de Alik Bilyalov · vendida por Mindora Academy',
    note: 'El pago lo procesa Scalion Ltd a través del sitio web de Mindora Academy. En tu extracto bancario verás MINDORA ACADEMY. Es un cargo único: sin suscripción ni cargos repetidos.',
  },
  pt: {
    desc: 'Guia em PDF · de Alik Bilyalov · vendido pela Mindora Academy',
    note: 'O pagamento é processado pela Scalion Ltd por meio do site da Mindora Academy. No extrato do banco aparecerá MINDORA ACADEMY. É uma cobrança única: sem assinatura e sem novas cobranças.',
  },
}

async function retrieveGuideSession(sessionId: string) {
  if (!sessionId.startsWith('cs_') || sessionId.length > 255) return null
  try {
    return await getStripe().checkout.sessions.retrieve(sessionId)
  } catch {
    return null
  }
}

/** `/api/guides/*` */
export const guideRoutes = new Hono()

guideRoutes.post('/guides/checkout', async (c) => {
  const parsed = checkoutSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Invalid payload' }, 400)
  const lang = normalizeLang(parsed.data.lang)
  const ids = normalizeItems(parsed.data.items)
  if (ids.length === 0) return c.json({ error: 'empty cart' }, 400)

  const LU = lang.toUpperCase()
  const text = NOTE[lang]
  const origin = returnOrigin(c)

  const metadata: Record<string, string> = {
    flow: GUIDE_FLOW,
    lang,
    items: ids.join(','),
    ...sanitizeUtm(parsed.data.utm),
  }

  let session
  try {
    session = await getStripe().checkout.sessions.create({
    mode: 'payment', // one-time payment, never a subscription
    locale: STRIPE_LOCALE[lang],
    success_url: `${origin}${GUIDES_PAGE_PATH}/thanks?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}${GUIDES_PAGE_PATH}/`,
    line_items: priceCart(ids).map(({ id, unitAmount }) => ({
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: unitAmount,
        product_data: { name: `${GUIDES[id].name} — PDF (${LU})`, description: text.desc },
      },
    })),
    custom_text: { submit: { message: text.note } }, // note above the Pay button
    payment_intent_data: {
      description: `AI Creator Guides (${LU}) — Mindora Academy`,
      metadata,
    },
    metadata,
    })
  } catch (error) {
    console.error('[guides] checkout session failed', error)
    return c.json({ error: 'checkout_unavailable' }, 502)
  }
  if (!session.url) return c.json({ error: 'checkout_unavailable' }, 502)
  return c.json({ url: session.url })
})

/** Order data for the thank-you page. */
guideRoutes.get('/guides/order', async (c) => {
  const session = await retrieveGuideSession(c.req.query('session_id') ?? '')
  if (!session || session.metadata?.flow !== GUIDE_FLOW) return c.json({ error: 'not found' }, 404)
  const order = readPaidGuideSession(session)
  if (!order) return c.json({ status: session.status }, 402)
  return c.json({
    lang: order.lang,
    total: order.amountCents / 100,
    email: order.email,
    items: order.items.map((id) => ({
      id,
      name: GUIDES[id].name,
      url: `/api/guides/download?session_id=${encodeURIComponent(order.sessionId)}&id=${id}`,
    })),
  })
})

/** The PDF, in the language of the order. Only for a paid order and only for the guides in it. */
guideRoutes.get('/guides/download', async (c) => {
  const id = c.req.query('id') ?? ''
  if (!isGuideId(id)) return c.text('Not found', 404)
  const session = await retrieveGuideSession(c.req.query('session_id') ?? '')
  const order = session ? readPaidGuideSession(session) : null
  if (!order || !parseItemsMetadata(session?.metadata?.items).includes(id)) return c.text('Forbidden', 403)
  const file = path.join(pdfRoot(), guideFileName(id, order.lang))
  if (!existsSync(file)) return c.text('Not found', 404)
  const body = await readFile(file)
  c.header('Content-Type', 'application/pdf')
  c.header('Content-Disposition', `attachment; filename="${path.basename(file)}"`)
  c.header('Cache-Control', 'private, no-store')
  c.header('X-Robots-Tag', 'noindex')
  return c.body(new Uint8Array(body), 200)
})

/** "Send the email again": at most once a minute per order. */
guideRoutes.post('/guides/resend', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { session_id?: unknown } | null
  const session = await retrieveGuideSession(typeof body?.session_id === 'string' ? body.session_id : '')
  if (!session || !readPaidGuideSession(session)) return c.json({ error: 'forbidden' }, 403)
  try {
    const sent = await resendGuideEmail(session)
    if (!sent) {
      c.header('Retry-After', String(RESEND_COOLDOWN_MS / 1000))
      return c.json({ error: 'wait' }, 429)
    }
  } catch (error) {
    console.error('[guides] resend failed', error)
    return c.json({ error: 'mail' }, 500)
  }
  return c.json({ ok: true })
})

/** PostHog settings of the site (baked into the image at build, same ones the SPA uses); empty when not configured. */
function analyticsTag(): string {
  const posthogKey = process.env.VITE_POSTHOG_KEY ?? ''
  if (!posthogKey) return ''
  const config = { posthogKey, posthogHost: process.env.VITE_POSTHOG_HOST || 'https://us.i.posthog.com' }
  return `<script>window.GUIDES_ANALYTICS=${JSON.stringify(config).replace(/</g, '\\u003c')};</script>\n`
}

function htmlResponse(c: Context, html: string) {
  c.header('Content-Type', 'text/html; charset=utf-8')
  c.header('Cache-Control', 'no-cache')
  // After <head>, so the document keeps its doctype on the very first line.
  const tag = analyticsTag()
  return c.body(tag && html.includes('<head>') ? html.replace('<head>', `<head>\n${tag}`) : tag + html, 200)
}

/** Pages and images of the landing, before the SPA catch-all. */
export const guidePageRoutes = new Hono()

guidePageRoutes.get(`${GUIDES_PAGE_PATH}/*`, (c) => serveLanding(c))
guidePageRoutes.get(GUIDES_PAGE_PATH, (c) => serveLanding(c))

function serveLanding(c: Context) {
  const url = new URL(c.req.url)
  const rest = url.pathname.slice(GUIDES_PAGE_PATH.length) // '' | '/' | '/thanks' | '/img/x.jpg'

  // Without the trailing slash the relative image paths of the page would not resolve.
  if (rest === '') return c.redirect(`${GUIDES_PAGE_PATH}/${url.search}`, 301)
  if (rest === '/') return htmlResponse(c, readFileSync(path.join(landingRoot(), 'landing.html'), 'utf8'))
  if (rest === '/thanks' || rest === '/thanks/')
    return htmlResponse(c, readFileSync(path.join(landingRoot(), 'thanks.html'), 'utf8'))

  let rel: string
  try {
    rel = decodeURIComponent(rest)
  } catch {
    return c.text('Not found', 404)
  }
  const root = landingRoot()
  const abs = path.resolve(root, `.${rel}`)
  const inside = abs.startsWith(root + path.sep)
  // Only real files below the landing folder; the HTML sources themselves are served at their own addresses.
  if (!inside || /\.html?$/i.test(abs) || !existsSync(abs) || !statSync(abs).isFile()) return c.text('Not found', 404)
  return sendFile(c, abs)
}

/** Static file with `Range` support (the landing has videos: Safari and seeking need partial responses). */
function sendFile(c: Context, abs: string) {
  const size = statSync(abs).size
  c.header('Content-Type', getMimeType(abs) ?? 'application/octet-stream')
  c.header('Cache-Control', 'public, max-age=86400')
  c.header('Accept-Ranges', 'bytes')
  const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header('range') ?? '')
  let start = 0
  let end = size - 1
  let status: 200 | 206 = 200
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1])
      if (range[2]) end = Math.min(Number(range[2]), size - 1)
    } else {
      start = Math.max(size - Number(range[2]), 0) // suffix: the last N bytes
    }
    if (start > end || start >= size) {
      c.header('Content-Range', `bytes */${size}`)
      return c.body(null, 416)
    }
    status = 206
    c.header('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  c.header('Content-Length', String(end - start + 1))
  if (c.req.method === 'HEAD') return c.body(null, status)
  return c.body(Readable.toWeb(createReadStream(abs, { start, end })) as ReadableStream, status)
}
