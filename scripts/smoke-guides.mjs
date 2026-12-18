#!/usr/bin/env node
/**
 * Smoke test of the AI Creator Guides landing (`/alik-ai-creator`).
 *
 *   node scripts/smoke-guides.mjs [baseUrl] [--with-checkout]
 *
 * Default base URL: http://localhost:3000. Read-only by default: it only fetches pages and probes the API.
 * `--with-checkout` also creates one Stripe Checkout Session and requires it to be a TEST session (`cs_test_`),
 * so it is safe to run against a server using a test key and refuses to pass against a live key.
 * It never pays and never sends an email. Exit code 1 if any check fails.
 */
const args = process.argv.slice(2)
const withCheckout = args.includes('--with-checkout')
const base = (args.find((a) => !a.startsWith('--')) ?? 'http://localhost:3000').replace(/\/$/, '')
const PAGE = '/alik-ai-creator'

let failed = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  → ${detail}`}`)
  if (!ok) failed++
}

async function get(path, init = {}) {
  return fetch(base + path, { redirect: 'manual', ...init })
}

// ---- pages and redirects
{
  const r = await get(`${PAGE}?lang=ru&utm_medium=bio`)
  const loc = r.headers.get('location') ?? ''
  check('no trailing slash → 301 to slash, query kept', r.status === 301 && loc.endsWith(`${PAGE}/?lang=ru&utm_medium=bio`), `${r.status} ${loc}`)
}
{
  const r = await get(`${PAGE}/`)
  const html = await r.text()
  check('landing 200 html', r.status === 200 && (r.headers.get('content-type') ?? '').includes('text/html'), String(r.status))
  check('landing starts with a doctype (standards mode)', /^\s*<!doctype html>/i.test(html))
  check('landing has a mobile viewport meta', /<meta[^>]+name="viewport"[^>]+width=device-width/i.test(html))
  check('landing has checkout API wired', html.includes("CHECKOUT_API = '/api/guides/checkout'"))
  check('landing loads analytics + GTM', html.includes('/alik-ai-creator/analytics.js') && html.includes('googletagmanager.com/gtm.js'))
}
{
  const r = await get(`${PAGE}/thanks`)
  const html = await r.text()
  check('thanks page has doctype and viewport', /^\s*<!doctype html>/i.test(html) && /name="viewport"/.test(html))
  check('thanks page 200, uses /api/guides/*', r.status === 200 && html.includes('/api/guides/order') && html.includes('/api/guides/resend'), String(r.status))
}

// ---- static files
for (const file of ['analytics.js', 'img/os.jpg']) {
  const r = await get(`${PAGE}/${file}`)
  check(`static ${file}`, r.status === 200, String(r.status))
}
{
  const r = await get(`${PAGE}/vid/car.mp4`, { headers: { range: 'bytes=0-99' } })
  check('video Range → 206 partial', r.status === 206 && r.headers.get('content-length') === '100', `${r.status} ${r.headers.get('content-length')}`)
  await r.arrayBuffer()
}
check('landing.html source not served as a file', (await get(`${PAGE}/landing.html`)).status === 404)
check('path traversal blocked', (await get(`${PAGE}/%2e%2e/package.json`)).status === 404)

// ---- PDFs are private
for (const p of ['/guides-private/EN/AI_CREATOR_OS_EN.pdf', `${PAGE}/guides/EN/AI_CREATOR_OS_EN.pdf`, `${PAGE}/%2e%2e/guides-private/EN/AI_CREATOR_OS_EN.pdf`]) {
  const r = await get(p)
  check(`PDF not reachable at ${p}`, r.status === 404, String(r.status))
}

// ---- API guards
{
  const r = await get('/api/guides/download?session_id=cs_test_fake&id=os')
  check('download without a paid order → 403', r.status === 403, String(r.status))
}
check('download unknown guide → 404', (await get('/api/guides/download?id=hack')).status === 404)
check('order of unknown session → 404', (await get('/api/guides/order?session_id=cs_test_nope')).status === 404)
{
  const r = await get('/api/guides/resend', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: 'cs_test_nope' }) })
  check('resend for unpaid/unknown session → 403', r.status === 403, String(r.status))
}
{
  const r = await get('/api/guides/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: ['bogus'], lang: 'ru' }) })
  check('checkout with no valid guides → 400', r.status === 400, String(r.status))
}

// ---- the rest of the site is unaffected
{
  const r = await get('/api/health')
  check('/api/health 200', r.status === 200, String(r.status))
}
{
  const r = await get('/start')
  check('/start funnel still redirects to a locale', r.status === 302 && (r.headers.get('location') ?? '').includes('/start'), `${r.status} ${r.headers.get('location')}`)
}

// ---- optional: real Stripe session (test mode only)
if (withCheckout) {
  const r = await get('/api/guides/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: ['os', 'video'], lang: 'es', utm: { utm_source: 'smoke', utm_medium: 'test', evil: 'x' } }),
  })
  const body = await r.json().catch(() => ({}))
  const url = String(body.url ?? '')
  check('checkout creates a Stripe session', r.status === 200 && url.startsWith('https://checkout.stripe.com/'), `${r.status} ${url.slice(0, 40)}`)
  check('session is TEST mode (cs_test_)', url.includes('/cs_test_'), url.includes('/cs_live_') ? 'LIVE key in use!' : 'unexpected url')
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll smoke checks passed')
process.exit(failed ? 1 : 0)
