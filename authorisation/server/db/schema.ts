import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    name: text('name'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Set on every sign-in: cancels the `/start` access emails and ends their one-click link. */
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  },
  (table) => [uniqueIndex('users_email_idx').on(table.email)],
)

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('sessions_token_hash_idx').on(table.tokenHash),
    index('sessions_user_id_idx').on(table.userId),
  ],
)

export const otpCodes = pgTable(
  'otp_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    codeHash: text('code_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('otp_codes_email_idx').on(table.email)],
)

export const profiles = pgTable(
  'profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull().default(''),
    email: text('email'),
    onboardingComplete: boolean('onboarding_complete').notNull().default(false),
    pacePreference: text('pace_preference'),
    focusCategory: text('focus_category'),
    funnelSource: text('funnel_source'),
    joinDate: timestamp('join_date', { withTimezone: true }).notNull().defaultNow(),
    planTier: text('plan_tier'),
    locale: text('locale').notNull().default('en'),
    quizAnswers: jsonb('quiz_answers'),
    quizRole: text('quiz_role'),
    stripeCustomerId: text('stripe_customer_id'),
    trialWelcomeEmailSentAt: timestamp('trial_welcome_email_sent_at', { withTimezone: true }),
  },
  (table) => [uniqueIndex('profiles_user_id_idx').on(table.userId)],
)

export const loginRateLimits = pgTable(
  'login_rate_limits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    failedCount: integer('failed_count').notNull().default(0),
    windowStartedAt: timestamp('window_started_at', { withTimezone: true }).notNull(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastFailedAt: timestamp('last_failed_at', { withTimezone: true }).notNull(),
  },
  (table) => [uniqueIndex('login_rate_limits_email_idx').on(table.email)],
)

export const upsellEvents = pgTable(
  'upsell_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    offerSlug: text('offer_slug').notNull(),
    action: text('action').notNull(),
    reason: text('reason'),
    source: text('source'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('upsell_events_user_offer_idx').on(table.userId, table.offerSlug),
    index('upsell_events_user_idx').on(table.userId),
  ],
)

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  status: text('status').notNull(),
  plan: text('plan'),
  renewsAt: timestamp('renews_at', { withTimezone: true }),
  stripeSubscriptionId: text('stripe_subscription_id'),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  cancelEmailSentAt: timestamp('cancel_email_sent_at', { withTimezone: true }),
  /** Set once when the person accepts the $19.99 cancel offer (the offer is shown only once). */
  retentionOfferUsedAt: timestamp('retention_offer_used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Cancel-flow analytics: opened, stayed on step 1, offer shown / accepted, cancelled, resumed (state: trial | active). */
export const subscriptionEvents = pgTable('subscription_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  subscriptionId: text('subscription_id'),
  event: text('event').notNull(),
  state: text('state'),
  priceBefore: integer('price_before'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const lessonProgress = pgTable(
  'lesson_progress',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    courseSlug: text('course_slug').notNull(),
    lessonSlug: text('lesson_slug').notNull(),
    status: text('status').notNull(),
    xp: integer('xp').notNull().default(0),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    openedAt: timestamp('opened_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('lesson_progress_user_course_lesson_idx').on(
      table.userId,
      table.courseSlug,
      table.lessonSlug,
    ),
    index('lesson_progress_user_idx').on(table.userId),
  ],
)

export const dailyStats = pgTable(
  'daily_stats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    streak: integer('streak').notNull().default(0),
    lastLessonDate: text('last_lesson_date'),
    xpTotal: integer('xp_total').notNull().default(0),
  },
  (table) => [uniqueIndex('daily_stats_user_id_idx').on(table.userId)],
)

export const badges = pgTable(
  'badges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    badgeId: text('badge_id').notNull(),
    earnedAt: timestamp('earned_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('badges_user_badge_idx').on(table.userId, table.badgeId),
    index('badges_user_idx').on(table.userId),
  ],
)

export const purchases = pgTable(
  'purchases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sku: text('sku').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('purchases_user_sku_idx').on(table.userId, table.sku),
    index('purchases_user_idx').on(table.userId),
  ],
)

export const wiseUsage = pgTable(
  'wise_usage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    day: text('day').notNull(),
    count: integer('count').notNull().default(0),
  },
  (table) => [uniqueIndex('wise_usage_user_day_idx').on(table.userId, table.day)],
)

export const wiseThreads = pgTable(
  'wise_threads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('Chat'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('wise_threads_user_idx').on(table.userId)],
)

export const wiseMessages = pgTable(
  'wise_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    threadId: uuid('thread_id')
      .notNull()
      .references(() => wiseThreads.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('wise_messages_thread_idx').on(table.threadId)],
)

/** Free guides & materials on the dashboard (not funnel upsells). */
export const materials = pgTable(
  'materials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    titleEn: text('title_en').notNull(),
    titleRu: text('title_ru').notNull(),
    descriptionEn: text('description_en'),
    descriptionRu: text('description_ru'),
    type: text('type').notNull().default('guide'),
    bodyEn: text('body_en'),
    bodyRu: text('body_ru'),
    fileEn: text('file_en'),
    fileRu: text('file_ru'),
    sort: integer('sort').notNull().default(0),
    isPublished: boolean('is_published').notNull().default(true),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('materials_slug_idx').on(table.slug),
    index('materials_published_sort_idx').on(table.isPublished, table.sort),
  ],
)
