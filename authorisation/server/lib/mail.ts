import { Resend } from 'resend'
import { loadEnv } from '../env.js'

const BRAND = 'MindoraAcademy.com'
const BRAND_NAME = 'MindoraAcademy'
const TLD = '.com'
const BRAND_HOST = 'mindoraacademy.com'
const DEFAULT_ORIGIN = 'https://www.mindoraacademy.com'
const BLUE = '#2563eb'
const DARK = '#0a0a0a'
const GREY = '#6b7280'
const FONT = "font-family:Arial,Helvetica,sans-serif;"

const PLAN_LABELS: Record<string, string> = {
  'claude-ai-certification': 'Claude AI Certification',
  '28-day-ai-challenge': '28-Day AI Challenge',
  'success-assessment': 'Success Assessment',
}

export type MailLocale = 'en' | 'ru'

/** One line of the receipt ("what was in this order"); `amount` is already formatted, e.g. "$0.00". */
export type ReceiptItem = { name: string; amount: string }

export type TrialReceipt = {
  to: string
  amountCents: number
  paidAt: Date
  locale?: MailLocale
  /** Optional order lines. Funnels without lines keep the plain amount/date receipt. */
  items?: ReceiptItem[]
}

function receiptItemsHtml(items: ReceiptItem[] | undefined, locale: MailLocale): string {
  if (!items?.length) return ''
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const rows = items
    .map(
      (item) => `<tr>
                  <td style="padding:10px 20px;font-size:15px;color:${DARK};border-top:1px solid #e5e7eb;">${esc(item.name)}</td>
                  <td align="right" style="padding:10px 20px;font-size:15px;font-weight:700;color:${DARK};border-top:1px solid #e5e7eb;">${esc(item.amount)}</td>
                </tr>`,
    )
    .join('')
  const title = locale === 'ru' ? 'СОСТАВ ЗАКАЗА' : 'ORDER SUMMARY'
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid #e5e7eb;border-radius:12px;">
                <tr>
                  <td colspan="2" style="padding:14px 20px 8px;"><p style="margin:0;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">${title}</p></td>
                </tr>
                ${rows}
              </table>`
}

function receiptItemsText(items: ReceiptItem[] | undefined, locale: MailLocale): string[] {
  if (!items?.length) return []
  return ['', locale === 'ru' ? 'СОСТАВ ЗАКАЗА' : 'ORDER SUMMARY', ...items.map((item) => `${item.name}  ${item.amount}`)]
}

export type CancellationEmail = {
  to: string
  accessUntil: Date
  locale?: MailLocale
}

export type TrialWelcomeEmail = {
  to: string
  planLabel: string
  locale?: MailLocale
}

export type TrialChargeReminderEmail = {
  to: string
  amountCents: number
  chargeAt: Date
  locale?: MailLocale
}

export function planLabelFromFunnel(funnel?: string | null): string {
  if (!funnel) return 'MindoraAcademy Pro'
  return PLAN_LABELS[funnel] ?? 'MindoraAcademy Pro'
}

export async function sendOtpEmail(email: string, token: string, locale: 'en' | 'ru' = 'en'): Promise<void> {
  const env = loadEnv()
  if (!env.AUTH_RESEND_KEY) {
    if (env.NODE_ENV === 'production') {
      throw new Error('AUTH_RESEND_KEY is not configured')
    }
    console.log(`[otp] ${email} → ${token}`)
    return
  }

  const resend = new Resend(env.AUTH_RESEND_KEY)
  const { error } = await resend.emails.send({
    from: env.AUTH_EMAIL,
    to: email,
    subject: locale === 'ru' ? 'Вход в MindoraAcademy.com' : 'Sign in to MindoraAcademy.com',
    text:
      locale === 'ru'
        ? `Ваш код подтверждения: ${token}\n\nКод действует 15 минут.`
        : `Your verification code is: ${token}\n\nThis code will expire in 15 minutes.`,
  })
  if (error) {
    throw new Error(JSON.stringify(error))
  }
}

export async function sendTrialReceiptEmail(receipt: TrialReceipt): Promise<void> {
  const env = loadEnv()
  const locale = resolveMailLocale(receipt.locale)
  const amount = formatUsd(receipt.amountCents)
  const date = formatLongDate(receipt.paidAt, locale)
  const origin = publicOrigin()
  const year = receipt.paidAt.getFullYear()
  const subject =
    locale === 'ru'
      ? `${BRAND} — Чек на ${amount}`
      : `${BRAND} — Your ${amount} receipt`

  if (!env.AUTH_RESEND_KEY) {
    if (env.NODE_ENV === 'production') {
      console.error(`[receipt] AUTH_RESEND_KEY missing; skipped ${receipt.to} → ${amount}`)
      return
    }
    console.log(`[receipt] ${receipt.to} → ${amount}`)
    return
  }

  const resend = new Resend(env.AUTH_RESEND_KEY)
  const { error } = await resend.emails.send({
    from: env.AUTH_EMAIL,
    to: receipt.to,
    subject,
    text: trialReceiptText({ amount, date, origin, year, locale, items: receipt.items }),
    html: brandedEmailHtml({
      origin,
      year,
      locale,
      innerHtml: trialReceiptInnerHtml({ amount, date, origin, locale, items: receipt.items }),
    }),
  })
  if (error) {
    throw new Error(JSON.stringify(error))
  }
}

export async function sendCancellationEmail(input: CancellationEmail): Promise<void> {
  const env = loadEnv()
  const locale = resolveMailLocale(input.locale)
  const origin = publicOrigin()
  const year = input.accessUntil.getFullYear()
  const accessUntil = formatLongDate(input.accessUntil, locale)
  const subject =
    locale === 'ru' ? `${BRAND} — Отмена подтверждена` : `${BRAND} — Cancellation confirmed`

  if (!env.AUTH_RESEND_KEY) {
    if (env.NODE_ENV === 'production') {
      console.error(`[cancel-mail] AUTH_RESEND_KEY missing; skipped ${input.to}`)
      return
    }
    console.log(`[cancel-mail] ${input.to} → access until ${accessUntil}`)
    return
  }

  const resend = new Resend(env.AUTH_RESEND_KEY)
  const { error } = await resend.emails.send({
    from: env.AUTH_EMAIL,
    to: input.to,
    subject,
    text: cancellationText({ origin, year, accessUntil, locale }),
    html: brandedEmailHtml({
      origin,
      year,
      locale,
      innerHtml: cancellationInnerHtml({ origin, accessUntil, locale }),
    }),
  })
  if (error) {
    throw new Error(JSON.stringify(error))
  }
}

/** Trial welcome emails are not sent (client decision, 2026-11-16). Templates kept so the email can be restored. */
export async function sendTrialWelcomeEmail(_input: TrialWelcomeEmail): Promise<void> {}

export type FunnelAccessEmail = {
  to: string
  /** One-time-code sign-in page, signed link (valid 5 days). */
  link: string
  /** `activate`: left the funnel before activating. `access`: bought again but already has access. */
  kind: 'activate' | 'access' | 'magic'
  locale?: MailLocale
  /** Amount of the second payment that will be refunded (`access`); defaults to the $1 kit. */
  amountCents?: number
}

/** Starter Kit Sub Out / Sub In: gets the buyer into the platform (email confirmation by code, then sign-in). */
export async function sendFunnelAccessEmail(input: FunnelAccessEmail): Promise<void> {
  const env = loadEnv()
  const locale = resolveMailLocale(input.locale)
  const origin = publicOrigin()
  const year = new Date().getFullYear()
  const copy = funnelAccessCopy(input.kind, locale, input.amountCents)

  if (!env.AUTH_RESEND_KEY) {
    if (env.NODE_ENV === 'production') {
      console.error(`[funnel-access-mail] AUTH_RESEND_KEY missing; skipped ${input.to}`)
      return
    }
    console.log(`[funnel-access-mail] ${input.to} (${input.kind}) → ${input.link}`)
    return
  }

  const resend = new Resend(env.AUTH_RESEND_KEY)
  const { error } = await resend.emails.send({
    from: env.AUTH_EMAIL,
    to: input.to,
    subject: input.kind === 'magic' ? copy.subject : `${BRAND} — ${copy.subject}`,
    text: [copy.title, '', copy.body, '', copy.step, '', `${copy.cta}:`, input.link, '', copy.expires, '', `— ${locale === 'ru' ? 'Команда' : 'The'} ${BRAND}`].join('\n'),
    html: brandedEmailHtml({
      origin,
      year,
      locale,
      innerHtml: `<tr>
            <td style="padding:8px 28px 0;">
              <h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;font-weight:800;color:${DARK};">${copy.title}</h1>
              <p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:${DARK};">${copy.body}</p>
              <p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:${DARK};">${copy.step}</p>
              <p style="margin:0 0 24px;text-align:center;">${ctaButton(input.link, copy.cta)}</p>
              <p style="margin:0 0 24px;font-size:13px;line-height:1.5;color:${GREY};">${copy.expires}</p>
            </td>
          </tr>`,
    }),
  })
  if (error) {
    throw new Error(JSON.stringify(error))
  }
}

function funnelAccessCopy(kind: FunnelAccessEmail['kind'], locale: MailLocale, amountCents?: number) {
  const paid = amountCents && amountCents !== 100 ? formatUsd(amountCents) : '$1'
  // `/start`: the link signs the buyer in at once.
  if (kind === 'magic') {
    return locale === 'ru'
      ? {
          subject: 'Ваш доступ готов — войти в Mindora Academy',
          title: 'Ваш доступ готов',
          body: 'Вы оплатили набор, но ещё не вошли в платформу. Всё купленное уже ждёт вас в аккаунте.',
          step: 'Нажмите кнопку — вход выполнится сразу, без кода и пароля.',
          cta: 'Войти в Mindora Academy',
          expires: 'Ссылка действует 5 дней и перестаёт работать после первого входа в аккаунт.',
        }
      : {
          subject: 'Your access is ready — sign in to Mindora Academy',
          title: 'Your access is ready',
          body: 'You paid for the kit but have not signed in yet. Everything you bought is already waiting in your account.',
          step: 'Tap the button and you are in — no code, no password.',
          cta: 'Sign in to Mindora Academy',
          expires: 'This link is valid for 5 days and stops working after you sign in.',
        }
  }
  if (locale === 'ru') {
    return kind === 'access'
      ? {
          subject: 'У вас уже есть доступ',
          title: 'У вас уже есть доступ к Mindora Academy',
          body: `Мы заметили повторную оплату набора. Он уже есть в вашем аккаунте, поэтому платёж в ${paid} будет возвращён автоматически.`,
          step: 'Чтобы войти, нажмите кнопку: мы попросим подтвердить email кодом из письма.',
          cta: 'Войти в Mindora Academy',
          expires: 'Ссылка действует 5 дней.',
        }
      : {
          subject: 'Завершите вход в Mindora Academy',
          title: 'Ваш аккаунт готов — осталось подтвердить email',
          body: 'Вы оплатили набор, но ещё не вошли в платформу. Весь купленный доступ уже ждёт вас в аккаунте.',
          step: 'Нажмите кнопку, подтвердите email кодом из письма — и вы внутри.',
          cta: 'Подтвердить email и войти',
          expires: 'Ссылка действует 5 дней.',
        }
  }
  return kind === 'access'
    ? {
        subject: 'You already have access',
        title: 'You already have access to Mindora Academy',
        body: `We noticed a second payment for the kit. It is already in your account, so the ${paid} payment will be refunded automatically.`,
        step: 'Tap the button to sign in. We will ask you to confirm your email with a code.',
        cta: 'Sign in to Mindora Academy',
        expires: 'This link is valid for 5 days.',
      }
    : {
        subject: 'Finish signing in to Mindora Academy',
        title: 'Your account is ready — just confirm your email',
        body: 'You paid for the kit but have not signed in to the platform yet. Everything you bought is already waiting in your account.',
        step: 'Tap the button, confirm your email with the code we send, and you are in.',
        cta: 'Confirm email and sign in',
        expires: 'This link is valid for 5 days.',
      }
}

/** Trial-end charge reminders are not sent. */
export async function sendTrialChargeReminderEmail(_input: TrialChargeReminderEmail): Promise<void> {}

function publicOrigin(): string {
  const origin = loadEnv().PUBLIC_ORIGIN.replace(/\/$/, '')
  return origin || DEFAULT_ORIGIN
}

/** A $1 receipt keeps its original wording; any other amount (price variants) names the real amount. */
function receiptHeading(amount: string, locale: MailLocale): string {
  if (amount === '$1.00') return locale === 'ru' ? 'Ваш чек на один доллар' : 'Your $1 receipt'
  return locale === 'ru' ? `Ваш чек на ${amount}` : `Your ${amount} receipt`
}

function receiptIntroLead(amount: string, locale: MailLocale): string {
  if (amount === '$1.00') {
    return locale === 'ru' ? 'Это чек на один доллар: ' : 'This is your receipt for one dollar: '
  }
  return locale === 'ru' ? `Это чек на ${amount}: ` : `This is your receipt for ${amount}: `
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}

function resolveMailLocale(locale?: MailLocale): MailLocale {
  return locale === 'ru' ? 'ru' : 'en'
}

function formatLongDate(date: Date, locale: MailLocale): string {
  const intlLocale = locale === 'ru' ? 'ru-RU' : 'en-GB'
  return new Intl.DateTimeFormat(intlLocale, { day: 'numeric', month: 'long', year: 'numeric' }).format(date)
}

function chatUrl(origin: string, locale: MailLocale): string {
  return `${origin}/${locale}/support?chat=open`
}

function loginUrl(origin: string, locale: MailLocale): string {
  return `${origin}/${locale}/login`
}

function ctaButton(href: string, label: string): string {
  return `<a href="${href}" style="display:inline-block;background:${BLUE};color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;padding:14px 28px;border-radius:999px;">${label}</a>`
}

function brandedEmailHtml({
  origin,
  year,
  locale,
  innerHtml,
}: {
  origin: string
  year: number
  locale: MailLocale
  innerHtml: string
}): string {
  const chat = chatUrl(origin, locale)
  const htmlLang = locale === 'ru' ? 'ru' : 'en'
  const helpBanner =
    locale === 'ru'
      ? 'Нужна помощь? Круглосуточная поддержка в чате'
      : 'Need help? 24/7 Live Chat Support'
  const mayaBlurb =
    locale === 'ru'
      ? `Нужна помощь? Спросите Maya в Центре поддержки — ответ за несколько минут, 24/7. <a href="${chat}" style="color:${BLUE};font-weight:600;">Открыть чат</a>`
      : `Need a hand? Ask Maya in the Support Centre — answers in minutes, 24/7. <a href="${chat}" style="color:${BLUE};font-weight:600;">Open live chat</a>`
  const serviceNotice =
    locale === 'ru'
      ? `Вы получили это письмо, потому что у вас есть аккаунт ${BRAND}. Это сервисное сообщение об аккаунте или платеже.`
      : `You received this email because you have a ${BRAND} account. This is a service message about your account or payment.`
  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<body style="margin:0;padding:0;background:#f3f4f6;${FONT}">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="padding:16px 28px;background:#0a0a0a;text-align:center;">
              <a href="${chat}" style="color:#ffffff;font-size:13px;font-weight:600;text-decoration:none;">${helpBanner}</a>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 28px 8px;text-align:center;">
              <span style="font-size:20px;font-weight:800;letter-spacing:-0.02em;color:${DARK};">${BRAND_NAME}</span><span style="font-size:20px;font-weight:800;letter-spacing:-0.02em;color:${BLUE};">${TLD}</span>
            </td>
          </tr>
          ${innerHtml}
          <tr>
            <td style="padding:0 28px 28px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eff6ff;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <p style="margin:0;font-size:14px;line-height:1.5;color:${DARK};">${mayaBlurb}</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:0 28px 28px;">
              <p style="margin:0 0 8px;font-size:12px;line-height:1.5;color:${GREY};">${serviceNotice}</p>
              <p style="margin:0;font-size:12px;color:${GREY};">© ${year} ${BRAND} · ${BRAND_HOST}</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
}

function trialReceiptInnerHtml({
  amount,
  date,
  origin,
  locale,
  items,
}: {
  amount: string
  date: string
  origin: string
  locale: MailLocale
  items?: ReceiptItem[]
}): string {
  const chat = chatUrl(origin, locale)
  if (locale === 'ru') {
    return `<tr>
            <td style="padding:8px 28px 0;">
              <h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;font-weight:800;color:${DARK};">${receiptHeading(amount, 'ru')}</h1>
              <p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:${DARK};">Здравствуйте</p>
              <p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:${DARK};">Спасибо за покупку! ${receiptIntroLead(amount, 'ru')}Claude AI Guide · 1 000+ промптов · шаблоны · 3 практических курса + курс в подарок · пожизненный доступ.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid #e5e7eb;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">СУММА ОПЛАТЫ</p>
                    <p style="margin:0;font-size:22px;font-weight:800;color:${DARK};">${amount}</p>
                  </td>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">ДАТА</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">${date}</p>
                  </td>
                </tr>
              </table>
              ${receiptItemsHtml(items, locale)}
              <p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:${DARK};">Вопросы по этому списанию? <a href="${chat}" style="color:${BLUE};font-weight:600;">Напишите в чат 24/7</a>. Или ответьте на это письмо.</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:${DARK};">— Команда ${BRAND}</p>
            </td>
          </tr>`
  }
  return `<tr>
            <td style="padding:8px 28px 0;">
              <h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;font-weight:800;color:${DARK};">${receiptHeading(amount, 'en')}</h1>
              <p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:${DARK};">Hi there</p>
              <p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:${DARK};">Thank you for your purchase! ${receiptIntroLead(amount, 'en')}Claude AI Guide · 1,000+ prompts · templates · 3 practical courses + gift course · lifetime access.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid #e5e7eb;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">AMOUNT PAID</p>
                    <p style="margin:0;font-size:22px;font-weight:800;color:${DARK};">${amount}</p>
                  </td>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">DATE</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">${date}</p>
                  </td>
                </tr>
              </table>
              ${receiptItemsHtml(items, locale)}
              <p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:${DARK};">Questions about this charge? <a href="${chat}" style="color:${BLUE};font-weight:600;">Chat live here 24/7</a>. Alternatively reply to this email.</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:${DARK};">— The ${BRAND} Team</p>
            </td>
          </tr>`
}

function trialReceiptText({
  amount,
  date,
  origin,
  year,
  locale,
  items,
}: {
  amount: string
  date: string
  origin: string
  year: number
  locale: MailLocale
  items?: ReceiptItem[]
}): string {
  const chat = chatUrl(origin, locale)
  if (locale === 'ru') {
    return [
      'Нужна помощь? Круглосуточная поддержка в чате',
      chat,
      '',
      BRAND,
      '',
      receiptHeading(amount, 'ru'),
      '',
      'Здравствуйте',
      '',
      `Спасибо за покупку! ${receiptIntroLead(amount, 'ru')}Claude AI Guide · 1 000+ промптов · шаблоны · 3 практических курса + курс в подарок · пожизненный доступ.`,
      '',
      `СУММА ОПЛАТЫ  ${amount}`,
      `ДАТА          ${date}`,
      ...receiptItemsText(items, locale),
      '',
      'Вопросы по этому списанию? Напишите в чат 24/7:',
      chat,
      '',
      'Или ответьте на это письмо.',
      '',
      `— Команда ${BRAND}`,
      '',
      'Нужна помощь? Спросите Maya в Центре поддержки — ответ за несколько минут, 24/7.',
      chat,
      '',
      `Вы получили это письмо, потому что у вас есть аккаунт ${BRAND}. Это сервисное сообщение об аккаунте или платеже.`,
      '',
      `© ${year} ${BRAND} · ${BRAND_HOST}`,
    ].join('\n')
  }
  return [
    `Need help? 24/7 Live Chat Support`,
    chat,
    '',
    BRAND,
    '',
    receiptHeading(amount, 'en'),
    '',
    'Hi there',
    '',
    `Thank you for your purchase! ${receiptIntroLead(amount, 'en')}Claude AI Guide · 1,000+ prompts · templates · 3 practical courses + gift course · lifetime access.`,
    '',
    `AMOUNT PAID  ${amount}`,
    `DATE         ${date}`,
    ...receiptItemsText(items, locale),
    '',
    'Questions about this charge? Chat live here 24/7:',
    chat,
    '',
    'Alternatively reply to this email.',
    '',
    `— The ${BRAND} Team`,
    '',
    'Need a hand? Ask Maya in the Support Centre — answers in minutes, 24/7.',
    chat,
    '',
    `You received this email because you have a ${BRAND} account. This is a service message about your account or payment.`,
    '',
    `© ${year} ${BRAND} · ${BRAND_HOST}`,
  ].join('\n')
}

function cancellationInnerHtml({
  origin,
  accessUntil,
  locale,
}: {
  origin: string
  accessUntil: string
  locale: MailLocale
}): string {
  const login = loginUrl(origin, locale)
  const support = `${origin}/support`
  if (locale === 'ru') {
    return `<tr>
            <td style="padding:8px 28px 0;">
              <h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;font-weight:800;color:${DARK};">Отмена подтверждена</h1>
              <p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:${DARK};">Подтверждаем, что ваша подписка ${BRAND} отменена. От вас больше ничего не требуется.</p>
              <p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:${DARK};">Ваш прогресс, серии и значки сохранены навсегда — они будут ждать вас, если вы решите вернуться.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid #e5e7eb;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">ПОЛНЫЙ ДОСТУП ДО</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">${accessUntil}</p>
                  </td>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">ПОСЛЕ ЭТОЙ ДАТЫ</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">Списаний больше не будет</p>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 24px;text-align:center;">${ctaButton(login, 'Оформить подписку снова')}</p>
              <p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:${DARK};">Нам важно понять, почему вы уходите — ответьте на это письмо или зайдите на <a href="${support}" style="color:${BLUE};font-weight:600;">${BRAND_HOST}/support</a>.</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:${DARK};">— Команда ${BRAND}</p>
            </td>
          </tr>`
  }
  return `<tr>
            <td style="padding:8px 28px 0;">
              <h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;font-weight:800;color:${DARK};">Cancellation confirmed</h1>
              <p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:${DARK};">This confirms your ${BRAND} subscription has been cancelled. Nothing further is needed from you.</p>
              <p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:${DARK};">Your progress, streaks and badges are saved permanently — they'll be waiting if you decide to come back.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid #e5e7eb;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">FULL ACCESS UNTIL</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">${accessUntil}</p>
                  </td>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">AFTER THAT DATE</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">No further charges will be taken</p>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 24px;text-align:center;">${ctaButton(login, 'Resubscribe any time')}</p>
              <p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:${DARK};">We'd genuinely like to know why you're leaving — reply to this email or visit <a href="${support}" style="color:${BLUE};font-weight:600;">${BRAND_HOST}/support</a>.</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:${DARK};">— The ${BRAND} Team</p>
            </td>
          </tr>`
}

function cancellationText({
  origin,
  year,
  accessUntil,
  locale,
}: {
  origin: string
  year: number
  accessUntil: string
  locale: MailLocale
}): string {
  const chat = chatUrl(origin, locale)
  const login = loginUrl(origin, locale)
  if (locale === 'ru') {
    return [
      'Нужна помощь? Круглосуточная поддержка в чате',
      chat,
      '',
      BRAND,
      '',
      'Отмена подтверждена',
      '',
      `Подтверждаем, что ваша подписка ${BRAND} отменена. От вас больше ничего не требуется.`,
      '',
      'Ваш прогресс, серии и значки сохранены навсегда — они будут ждать вас, если вы решите вернуться.',
      '',
      `ПОЛНЫЙ ДОСТУП ДО  ${accessUntil}`,
      'ПОСЛЕ ЭТОЙ ДАТЫ   Списаний больше не будет',
      '',
      'Оформить подписку снова:',
      login,
      '',
      `Нам важно понять, почему вы уходите — ответьте на это письмо или зайдите на ${BRAND_HOST}/support.`,
      '',
      `— Команда ${BRAND}`,
      '',
      'Нужна помощь? Спросите Maya в Центре поддержки — ответ за несколько минут, 24/7.',
      chat,
      '',
      `Вы получили это письмо, потому что у вас есть аккаунт ${BRAND}. Это сервисное сообщение об аккаунте или платеже.`,
      '',
      `© ${year} ${BRAND} · ${BRAND_HOST}`,
    ].join('\n')
  }
  return [
    `Need help? 24/7 Live Chat Support`,
    chat,
    '',
    BRAND,
    '',
    'Cancellation confirmed',
    '',
    `This confirms your ${BRAND} subscription has been cancelled. Nothing further is needed from you.`,
    '',
    "Your progress, streaks and badges are saved permanently — they'll be waiting if you decide to come back.",
    '',
    `FULL ACCESS UNTIL  ${accessUntil}`,
    'AFTER THAT DATE    No further charges will be taken',
    '',
    'Resubscribe any time:',
    login,
    '',
    `We'd genuinely like to know why you're leaving — reply to this email or visit ${BRAND_HOST}/support.`,
    '',
    `— The ${BRAND} Team`,
    '',
    'Need a hand? Ask Maya in the Support Centre — answers in minutes, 24/7.',
    chat,
    '',
    `You received this email because you have a ${BRAND} account. This is a service message about your account or payment.`,
    '',
    `© ${year} ${BRAND} · ${BRAND_HOST}`,
  ].join('\n')
}

function trialWelcomeInnerHtml({
  origin,
  planLabel,
  locale,
}: {
  origin: string
  planLabel: string
  locale: MailLocale
}): string {
  const login = loginUrl(origin, locale)
  if (locale === 'ru') {
    return `<tr>
            <td style="padding:8px 28px 0;">
              <h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;font-weight:800;color:${DARK};">Ваш 3-дневный пробный период начался</h1>
              <p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:${DARK};">Вы сделали первый шаг к изменениям в жизни. Ваш аккаунт готов и ждёт вас.</p>
              <p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:${DARK};">Пароль запоминать не нужно. Введите email на странице входа — мы пришлём одноразовый код.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid #e5e7eb;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">ВАШ ПЛАН</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">${planLabel}</p>
                  </td>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">ДЛИТЕЛЬНОСТЬ ПРОБНОГО ПЕРИОДА</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">3 дня</p>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 24px;text-align:center;">${ctaButton(login, 'Войти в MindoraAcademy')}</p>
              <p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:${DARK};">Три первых шага: пройдите Success Assessment, начните первый урок и изучите категории курсов, чтобы найти то, что вам нужнее всего.</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:${DARK};">— Команда ${BRAND}</p>
            </td>
          </tr>`
  }
  return `<tr>
            <td style="padding:8px 28px 0;">
              <h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;font-weight:800;color:${DARK};">Your 3-day trial has started</h1>
              <p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:${DARK};">You've just taken the first step toward transforming your life. Your account is ready and waiting.</p>
              <p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:${DARK};">There's no password to remember. Enter your email on the login page and we'll send you a one-time code.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid #e5e7eb;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">YOUR PLAN</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">${planLabel}</p>
                  </td>
                  <td style="padding:16px 20px;width:50%;">
                    <p style="margin:0 0 4px;font-size:11px;letter-spacing:0.08em;font-weight:700;color:${GREY};">TRIAL LENGTH</p>
                    <p style="margin:0;font-size:16px;font-weight:700;color:${DARK};">3 days</p>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 24px;text-align:center;">${ctaButton(login, 'Log in to MindoraAcademy')}</p>
              <p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:${DARK};">The first three things to do: complete the Success Assessment, start your first lesson, and explore the course categories to find what you need most.</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:${DARK};">— The ${BRAND} Team</p>
            </td>
          </tr>`
}

function trialWelcomeText({
  origin,
  year,
  planLabel,
  locale,
}: {
  origin: string
  year: number
  planLabel: string
  locale: MailLocale
}): string {
  const chat = chatUrl(origin, locale)
  const login = loginUrl(origin, locale)
  if (locale === 'ru') {
    return [
      'Нужна помощь? Круглосуточная поддержка в чате',
      chat,
      '',
      BRAND,
      '',
      'Ваш 3-дневный пробный период начался',
      '',
      'Вы сделали первый шаг к изменениям в жизни. Ваш аккаунт готов и ждёт вас.',
      '',
      'Пароль запоминать не нужно. Введите email на странице входа — мы пришлём одноразовый код.',
      '',
      `ВАШ ПЛАН                    ${planLabel}`,
      'ДЛИТЕЛЬНОСТЬ ПРОБНОГО ПЕРИОДА  3 дня',
      '',
      'Войти в MindoraAcademy:',
      login,
      '',
      'Три первых шага: пройдите Success Assessment, начните первый урок и изучите категории курсов, чтобы найти то, что вам нужнее всего.',
      '',
      `— Команда ${BRAND}`,
      '',
      'Нужна помощь? Спросите Maya в Центре поддержки — ответ за несколько минут, 24/7.',
      chat,
      '',
      `Вы получили это письмо, потому что у вас есть аккаунт ${BRAND}. Это сервисное сообщение об аккаунте или платеже.`,
      '',
      `© ${year} ${BRAND} · ${BRAND_HOST}`,
    ].join('\n')
  }
  return [
    `Need help? 24/7 Live Chat Support`,
    chat,
    '',
    BRAND,
    '',
    'Your 3-day trial has started',
    '',
    "You've just taken the first step toward transforming your life. Your account is ready and waiting.",
    '',
    "There's no password to remember. Enter your email on the login page and we'll send you a one-time code.",
    '',
    `YOUR PLAN     ${planLabel}`,
    'TRIAL LENGTH  3 days',
    '',
    'Log in to MindoraAcademy:',
    login,
    '',
    'The first three things to do: complete the Success Assessment, start your first lesson, and explore the course categories to find what you need most.',
    '',
    `— The ${BRAND} Team`,
    '',
    'Need a hand? Ask Maya in the Support Centre — answers in minutes, 24/7.',
    chat,
    '',
    `You received this email because you have a ${BRAND} account. This is a service message about your account or payment.`,
    '',
    `© ${year} ${BRAND} · ${BRAND_HOST}`,
  ].join('\n')
}

export type SubscriptionNoticeEmail = {
  to: string
  locale?: MailLocale
  /** `retention`: stayed for $19.99/month. `resumed`: cancellation lifted. */
  kind: 'retention' | 'resumed'
  /** New monthly price in cents (`retention`). */
  priceCents?: number
  /** Next charge date (or the end of the free period). */
  nextChargeAt?: Date | null
}

function subscriptionNoticeCopy(input: SubscriptionNoticeEmail, locale: MailLocale) {
  const price = formatUsd(input.priceCents ?? 1999)
  const next = input.nextChargeAt ? formatLongDate(input.nextChargeAt, locale) : null
  if (input.kind === 'retention') {
    return locale === 'ru'
      ? {
          subject: `${BRAND} — Вы остаётесь за ${price} в месяц`,
          title: 'Отлично, вы остаётесь!',
          lines: [
            `Теперь ваша подписка ${BRAND} стоит ${price} в месяц, и эта цена сохраняется на все следующие месяцы, пока подписка активна.`,
            next
              ? `Следующее списание ${next} будет ${price}. Уже оплаченный период не меняется.`
              : `Следующие списания будут по ${price}. Уже оплаченный период не меняется.`,
          ],
          cta: 'Продолжить обучение',
        }
      : {
          subject: `${BRAND} — You're staying for ${price} a month`,
          title: "Great, you're staying!",
          lines: [
            `Your ${BRAND} subscription is now ${price} a month, and that price stays for every following month while the subscription is active.`,
            next
              ? `Your next charge on ${next} will be ${price}. The period you already paid for does not change.`
              : `Your next charges will be ${price}. The period you already paid for does not change.`,
          ],
          cta: 'Continue learning',
        }
  }
  return locale === 'ru'
    ? {
        subject: `${BRAND} — Подписка возобновлена`,
        title: 'Подписка возобновлена',
        lines: [
          `Отмена снята: ваша подписка ${BRAND} продолжается как раньше.`,
          next ? `Следующее списание: ${next}.` : 'Подписка будет продлеваться автоматически.',
        ],
        cta: 'Продолжить обучение',
      }
    : {
        subject: `${BRAND} — Subscription resumed`,
        title: 'Subscription resumed',
        lines: [
          `Your cancellation has been lifted: your ${BRAND} subscription continues as before.`,
          next ? `Your next charge: ${next}.` : 'Your subscription will renew automatically.',
        ],
        cta: 'Continue learning',
      }
}

/** Subject, plain text and HTML of the "stay for $19.99" / "resumed" confirmation (pure: no sending). */
export function renderSubscriptionNoticeEmail(input: SubscriptionNoticeEmail): { subject: string; text: string; html: string } {
  const locale = resolveMailLocale(input.locale)
  const origin = publicOrigin()
  const year = new Date().getFullYear()
  const copy = subscriptionNoticeCopy(input, locale)
  const login = loginUrl(origin, locale)
  const innerHtml = `<tr>
            <td style="padding:8px 28px 0;">
              <h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;font-weight:800;color:${DARK};">${copy.title}</h1>
              ${copy.lines.map((l) => `<p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:${DARK};">${l}</p>`).join('\n              ')}
              <p style="margin:12px 0 24px;text-align:center;">${ctaButton(login, copy.cta)}</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:${DARK};">— ${locale === 'ru' ? `Команда ${BRAND}` : `The ${BRAND} Team`}</p>
            </td>
          </tr>`
  return {
    subject: copy.subject,
    text: [copy.title, '', ...copy.lines, '', login, '', `© ${year} ${BRAND} · ${BRAND_HOST}`].join('\n'),
    html: brandedEmailHtml({ origin, year, locale, innerHtml }),
  }
}

/** Confirmation after "stay for $19.99" or "resume". A mail failure never rolls back the Stripe change. */
export async function sendSubscriptionNoticeEmail(input: SubscriptionNoticeEmail): Promise<void> {
  const env = loadEnv()

  if (!env.AUTH_RESEND_KEY) {
    if (env.NODE_ENV === 'production') {
      console.error(`[subscription-mail] AUTH_RESEND_KEY missing; skipped ${input.to} (${input.kind})`)
      return
    }
    console.log(`[subscription-mail] ${input.to} → ${input.kind}`)
    return
  }

  const mail = renderSubscriptionNoticeEmail(input)
  const resend = new Resend(env.AUTH_RESEND_KEY)
  const { error } = await resend.emails.send({
    from: env.AUTH_EMAIL,
    to: input.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  })
  if (error) {
    throw new Error(JSON.stringify(error))
  }
}
