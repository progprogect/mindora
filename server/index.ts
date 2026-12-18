import './loadDotenv.js'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { createLmsRoutes } from 'successwise-app/lms-api'
import { runMigrations } from './db/migrate.js'
import { loadEnv } from './env.js'
import { startActivationEmailPoller } from './lib/funnelActivation.js'
import { startTrialReminderPoller } from './lib/funnelReminders.js'
import { checkoutRoutes } from './routes/checkout.js'
import { funnelBillingRoutes } from './routes/funnelBilling.js'
import { funnelPageRoutes, maybeServeFunnelOnboard } from './routes/funnelPages.js'
import { guidePageRoutes, guideRoutes } from './routes/guides.js'
import { healthRoutes } from './routes/health.js'
import { leadRoutes } from './routes/leads.js'
import { metaRoutes } from './routes/meta.js'
import { productRoutes } from './routes/products.js'
import { stripeWebhookHandler } from './routes/stripeWebhook.js'
import { withLocaleAwareFetch } from './lib/localeFetch.js'
import { localeContextMiddleware } from './middleware/locale.js'
import { createSpaGateway } from './spa/gateway.js'

const env = loadEnv()

export const app = new Hono()

app.use('*', logger())
app.use('*', localeContextMiddleware)
if (env.NODE_ENV !== 'production') {
  app.use(
    '*',
    cors({
      origin: (origin) => origin,
      credentials: true,
    }),
  )
}

app.post('/stripe/webhook', stripeWebhookHandler)

const api = new Hono()
api.route('/', healthRoutes)
api.route('/', createLmsRoutes())
api.route('/', leadRoutes)
api.route('/', productRoutes)
api.route('/', checkoutRoutes)
api.route('/', guideRoutes)
api.route('/', funnelBillingRoutes)
api.route('/', metaRoutes)
app.route('/api', api)

// HTML funnels (inject window.FUNNEL) — before SPA catch-all.
app.route('/', funnelPageRoutes)
// AI Creator Guides landing (`/alik-ai-creator`) — before the SPA catch-all.
app.route('/', guidePageRoutes)
app.use('/account/onboard', maybeServeFunnelOnboard)

function marketingDistPath(): string {
  if (env.MARKETING_DIST) return env.MARKETING_DIST
  const fallback = path.resolve(process.cwd(), 'dist')
  return existsSync(path.join(fallback, 'index.html')) ? fallback : ''
}

const marketing = marketingDistPath()
if (marketing) {
  app.all('*', createSpaGateway({ marketing }))
  console.log(`[spa] marketing=${marketing}`)
} else if (env.NODE_ENV === 'production') {
  console.warn('[spa] marketing dist not found; static gateway disabled')
}

async function main() {
  // Bind first so Railway healthchecks do not kill the process during migrations.
  serve({ fetch: withLocaleAwareFetch(app.fetch.bind(app)), port: env.PORT, hostname: '0.0.0.0' }, (info) => {
    console.log(`[api] listening on ${info.address}:${info.port}`)
  })
  if (!env.DATABASE_URL) return
  try {
    await runMigrations()
    console.log('[api] migrations applied')
    startTrialReminderPoller()
    startActivationEmailPoller()
  } catch (error: unknown) {
    console.error('[api] migrations failed; SPA is up, API needs a reachable Postgres', error)
  }
}

main().catch((error: unknown) => {
  console.error('[api] failed to start', error)
  process.exit(1)
})
