import { randomBytes } from 'node:crypto'
import { z } from 'zod'

const EnvSchema = z.object({
  NODE_ENV: z.preprocess((value) => {
    if (value === 'production' || value === 'test' || value === 'development') return value
    if (value === 'prod') return 'production'
    if (value === undefined || value === '') return 'development'
    return 'production'
  }, z.enum(['development', 'production', 'test'])),
  PORT: z.preprocess(
    (value) => (value === undefined || value === '' ? 3000 : value),
    z.coerce.number().int().positive(),
  ),
  DATABASE_URL: z.string().optional().default(''),
  SESSION_SECRET: z.string().optional().default(''),
  STRIPE_SECRET_KEY: z.string().optional().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(''),
  /** Publishable key for funnel HTML 3DS (handleNextAction). Falls back to VITE_ at runtime. */
  STRIPE_PUBLISHABLE_KEY: z.string().optional().default(''),
  STRIPE_MONTHLY_PRICE_ID: z.string().optional().default(''),
  /** Funnel membership main ($49.99/mo). Falls back to STRIPE_MONTHLY_PRICE_ID. */
  STRIPE_MONTHLY_4999_PRICE_ID: z.string().optional().default(''),
  /** Funnel membership downsell ($29.99/mo). Falls back to STRIPE_MONTHLY_PRICE_ID. */
  STRIPE_MONTHLY_2999_PRICE_ID: z.string().optional().default(''),
  /** Funnel `sub_out_new` membership main ($69/mo). No fallback: a wrong price must never be billed as $69. */
  STRIPE_MONTHLY_6900_PRICE_ID: z.string().optional().default(''),
  /** Retention offer: Mindora Academy PRO at $19.99/mo, shown once on cancel. No fallback. */
  /** `/start` membership downsell ($39.99/mo). No fallback. */
  STRIPE_MONTHLY_3999_PRICE_ID: z.string().optional().default(''),
  STRIPE_MONTHLY_1999_PRICE_ID: z.string().optional().default(''),
  STRIPE_QUARTERLY_PRICE_ID: z.string().optional().default(''),
  STRIPE_ANNUAL_PRICE_ID: z.string().optional().default(''),
  STRIPE_SIX_MONTH_PRICE_ID: z.string().optional().default(''),
  STRIPE_TWELVE_MONTH_PRICE_ID: z.string().optional().default(''),
  AUTH_RESEND_KEY: z.string().optional().default(''),
  AUTH_EMAIL: z.string().optional().default('MindoraAcademy.com <support@mindoraacademy.com>'),
  META_PIXEL_ID: z.string().optional().default(''),
  META_ACCESS_TOKEN: z.string().optional().default(''),
  MARKETING_DIST: z.string().optional().default(''),
  PUBLIC_ORIGIN: z.string().optional().default(''),
  OPENAI_API_KEY: z.string().optional().default(''),
  ANTHROPIC_API_KEY: z.string().optional().default(''),
  MINDORA_MODEL: z.string().optional().default(''),
  WISE_MODEL: z.string().optional().default(''),
})

export type Env = z.infer<typeof EnvSchema>

let cached: Env | undefined

export function loadEnv(): Env {
  if (cached) return cached
  const parsed = EnvSchema.safeParse(process.env)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
    throw new Error(`Invalid environment: ${issues}`)
  }
  const data = parsed.data
  if (data.SESSION_SECRET.length < 16) {
    console.warn(
      '[env] SESSION_SECRET missing or shorter than 16 chars; using an ephemeral secret. Set SESSION_SECRET in Railway Variables so sessions survive restarts.',
    )
    data.SESSION_SECRET = randomBytes(32).toString('hex')
  }
  if (!data.DATABASE_URL) {
    console.warn(
      '[env] DATABASE_URL is not set. Add Postgres and set DATABASE_URL=${{Postgres.DATABASE_URL}} (private) on the service.',
    )
  }
  cached = data
  return cached
}
