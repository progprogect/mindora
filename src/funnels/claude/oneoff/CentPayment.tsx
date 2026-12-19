import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Elements, ExpressCheckoutElement, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js'
import type { StripeExpressCheckoutElementConfirmEvent, StripeExpressCheckoutElementReadyEvent } from '@stripe/stripe-js'
import { withLocale } from '../../../../authorisation/src/i18n/locale'
import { useI18n } from '../../../../authorisation/src/i18n/I18nProvider'
import { ROUTES } from '@/marketing/data/nav'
import { useCreateQuizPaymentIntent } from '@/shared/lib/backend'
import { getCheckoutSessionKey } from '@/shared/lib/checkoutSession'
import { getStripe, useStripeStatus } from '@/shared/lib/stripeClient'
import { trackEvent } from '@/shared/lib/tracking'
import { CERT_PAYMENT_COPY } from './ClaudeCertPayment'

/**
 * `/quiz/claude-ai-certification-long-cent`: price block ($0.18 a day), sticky button and the on-page payment window
 * (Stripe Express Checkout for Apple Pay / Google Pay, Payment Element for the card). No redirect to Stripe Checkout.
 */
export const CENT_PRICE = { total: 4.99, old: 29.99, days: 28 } as const
const perDay = (value: number) => `$${(value / CENT_PRICE.days).toFixed(2)}`
export const CENT_VARIANT = 'cent'
const TIMER_KEY = 'mindora_cent_offer_deadline'
const TIMER_SECONDS = 10 * 60

const COPY = {
  en: {
    timer: 'Start with 83% off',
    heading: 'Start with',
    headingEm: '83% off as an intro offer!',
    intro: 'Intro offer',
    plan: '28-Day Claude AI Plan',
    save: 'Save 83%',
    perDay: 'per day',
    cta: 'Get my plan',
    secure: '🔒 Secure payment',
    instant: 'Instant access',
    modalTitle: 'Complete your order',
    modalSub: 'Fast & secure payment with',
    tabOne: 'One click',
    tabCard: 'Card',
    confirm: 'Confirm payment',
    processing: 'Processing…',
    safe: 'Secure and reliable payment',
    note: 'One-time charge of $4.99 · Mindora Academy',
    close: 'Close',
    loading: 'Loading secure payment…',
    error: 'Something went wrong. Please try again.',
    loadError: 'Could not load the secure payment form. Please reload the page and try again.',
    or: 'or',
    terms: 'Terms',
    privacy: 'Privacy',
    refunds: 'Refunds',
  },
  ru: {
    timer: 'Начните со скидкой 83%',
    heading: 'Начните со',
    headingEm: 'скидкой 83% в рамках вводного предложения!',
    intro: 'Вводное предложение',
    plan: '28-дневный план по Claude AI',
    save: 'Скидка 83%',
    perDay: 'в день',
    cta: 'Получить мой план',
    secure: '🔒 Безопасная оплата',
    instant: 'Мгновенный доступ',
    modalTitle: 'Завершите оформление заказа',
    modalSub: 'Быстрая и безопасная оплата с помощью',
    tabOne: 'Один клик',
    tabCard: 'Карта',
    confirm: 'Подтвердить оплату',
    processing: 'Обработка…',
    safe: 'Безопасная и надёжная оплата',
    note: 'Разовое списание $4.99 · Mindora Academy',
    close: 'Закрыть',
    loading: 'Загружаем безопасную оплату…',
    error: 'Не удалось выполнить оплату. Попробуйте ещё раз.',
    loadError: 'Не удалось загрузить форму безопасной оплаты. Обновите страницу и попробуйте ещё раз.',
    or: 'или',
    terms: 'Условия',
    privacy: 'Конфиденциальность',
    refunds: 'Возвраты',
  },
} as const

type Copy = (typeof COPY)['en'] | (typeof COPY)['ru']

/** 10-minute offer timer; survives a reload within the browser session. */
function useOfferTimer(): string {
  const [left, setLeft] = useState(TIMER_SECONDS)
  useEffect(() => {
    let deadline = Date.now() + TIMER_SECONDS * 1000
    try {
      const saved = Number(window.sessionStorage.getItem(TIMER_KEY))
      if (saved > 0) deadline = saved
      else window.sessionStorage.setItem(TIMER_KEY, String(deadline))
    } catch {
      // Private mode: the timer simply restarts on reload.
    }
    const tick = () => setLeft(Math.max(0, Math.round((deadline - Date.now()) / 1000)))
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [])
  const mm = String(Math.floor(left / 60)).padStart(2, '0')
  const ss = String(left % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

type Intent = { clientSecret: string; returnUrl: string }

export function useCentPayment(email: string, name?: string | null) {
  const { locale } = useI18n()
  const createIntent = useCreateQuizPaymentIntent()
  const [open, setOpen] = useState(false)
  const [intent, setIntent] = useState<Intent | null>(null)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)

  const start = async () => {
    setOpen(true)
    if (intent || inFlight.current) return
    inFlight.current = true
    setFailed(false)
    trackEvent('CheckoutStarted', { funnel: 'claude-ai-certification', variant: CENT_VARIANT })
    try {
      const res = await createIntent({
        quiz: 'claudecert',
        variant: CENT_VARIANT,
        quiz_session_id: getCheckoutSessionKey(),
        name: name?.trim() || undefined,
        email: email.trim(),
        lang: locale === 'ru' ? 'ru' : 'en',
        utm: window.location.search || undefined,
      })
      setIntent({ clientSecret: res.client_secret, returnUrl: res.return_url })
    } catch {
      setFailed(true)
    } finally {
      inFlight.current = false
    }
  }

  return { open, intent, failed, start: () => void start(), close: () => setOpen(false) }
}

type CentPayment = ReturnType<typeof useCentPayment>

export function CentPriceBlock({ payment }: { payment: CentPayment }) {
  const { locale } = useI18n()
  const copy = COPY[locale === 'ru' ? 'ru' : 'en']
  const certCopy = CERT_PAYMENT_COPY[locale === 'ru' ? 'ru' : 'en']
  const timer = useOfferTimer()
  return (
    <div className="mx-auto max-w-lg px-4 pb-8">
      <div className="mb-4 flex items-center justify-center gap-3 rounded-xl bg-sw-blue-light px-4 py-3 font-semibold text-sw-dark">
        <span>{copy.timer}</span>
        <b className="rounded-lg bg-sw-blue px-2.5 py-1 text-lg text-sw-white tabular-nums">{timer}</b>
      </div>
      <h2 className="mb-5 text-center text-2xl leading-tight font-extrabold text-sw-dark">
        {copy.heading} <span className="text-sw-blue">{copy.headingEm}</span>
      </h2>
      <ul className="mb-6 space-y-3">
        {certCopy.checklist.map((item) => (
          <li key={item} className="flex items-start gap-2 text-[15px] text-sw-dark">
            <span className="font-bold text-sw-success">✓</span>
            <span>{item}</span>
          </li>
        ))}
      </ul>
      <div className="-mb-5 rounded-t-3xl bg-sw-blue-light px-3 pt-2.5 pb-8 text-center text-sm font-extrabold text-sw-blue">
        ✓ {copy.intro}
      </div>
      <div
        id="cent-plan"
        className="relative flex items-center gap-3 overflow-hidden rounded-2xl p-4 text-white shadow-lg"
        style={{ background: 'var(--claude-blue-deep, hsl(16 85% 42%))' }}
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-white text-sm font-black text-sw-blue">✓</span>
        <div className="min-w-0 flex-1">
          <b className="block text-lg leading-tight font-extrabold">
            {copy.plan}{' '}
            <i className="ml-1 rounded-full bg-white/20 px-2 py-0.5 text-xs font-bold not-italic">{copy.save}</i>
          </b>
          <span className="text-sm opacity-90">
            <s>${CENT_PRICE.old}</s> → ${CENT_PRICE.total}
          </span>
        </div>
        <div className="flex shrink-0 flex-col items-center rounded-xl bg-white/15 px-3 py-2 text-center">
          <s className="text-xs opacity-80">{perDay(CENT_PRICE.old)}</s>
          <strong className="text-3xl leading-none font-extrabold">{perDay(CENT_PRICE.total)}</strong>
          <small className="text-[11px] opacity-90">{copy.perDay}</small>
        </div>
      </div>
      <button
        type="button"
        onClick={payment.start}
        className="mt-6 w-full cursor-pointer rounded-full bg-sw-blue py-4 text-lg font-extrabold text-sw-white shadow-lg transition-all hover:bg-sw-blue-hover active:scale-[0.98]"
      >
        {copy.cta}
      </button>
      <p className="mt-4 text-center text-sm text-sw-grey">
        {copy.secure} · {copy.instant}
      </p>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-sw-grey">
        <Link to={withLocale(locale, ROUTES.terms)} className="hover:text-sw-dark">
          {copy.terms}
        </Link>
        <Link to={withLocale(locale, ROUTES.privacy)} className="hover:text-sw-dark">
          {copy.privacy}
        </Link>
        <Link to={withLocale(locale, ROUTES.refund)} className="hover:text-sw-dark">
          {copy.refunds}
        </Link>
      </div>
      <CentPaymentModal payment={payment} />
    </div>
  )
}

/** Fixed bottom button: only scrolls to the plan card, hidden while the card is on screen. */
export function CentStickyCta() {
  const { locale } = useI18n()
  const copy = COPY[locale === 'ru' ? 'ru' : 'en']
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    const target = document.getElementById('cent-plan')
    if (!target || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setVisible(!entry?.isIntersecting))
    observer.observe(target)
    return () => observer.disconnect()
  }, [])
  if (!visible) return null
  return (
    <div className="fixed inset-x-0 bottom-0 z-40 border-t border-sw-grey-border bg-sw-white/95 px-4 py-3 backdrop-blur">
      <button
        type="button"
        onClick={() => document.getElementById('cent-plan')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
        className="mx-auto block w-full max-w-lg cursor-pointer rounded-full bg-sw-blue py-3.5 text-base font-extrabold text-sw-white shadow-lg transition-all hover:bg-sw-blue-hover active:scale-[0.98]"
      >
        {copy.cta}
      </button>
    </div>
  )
}

function CentPaymentModal({ payment }: { payment: CentPayment }) {
  const { locale } = useI18n()
  const copy = COPY[locale === 'ru' ? 'ru' : 'en']
  const { open, intent, failed, close } = payment
  const stripeStatus = useStripeStatus()

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && close()
    document.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
    }
  }, [open, close])

  if (!open) return null
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={copy.modalTitle}
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <div className="max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-sw-white shadow-2xl sm:rounded-3xl">
        <div className="relative border-b border-sw-grey-border px-14 py-5 text-center">
          <button
            type="button"
            onClick={close}
            aria-label={copy.close}
            className="absolute top-1/2 left-4 grid size-9 -translate-y-1/2 cursor-pointer place-items-center rounded-full text-sw-dark hover:bg-sw-grey-light"
          >
            ✕
          </button>
          <b className="text-lg text-sw-dark">{copy.modalTitle}</b>
        </div>
        <div className="p-5">
          {failed || stripeStatus === 'unavailable' ? (
            <p role="alert" className="py-8 text-center text-sm font-medium text-red-600">
              {copy.loadError}
            </p>
          ) : !intent || stripeStatus !== 'ready' ? (
            <p className="py-8 text-center text-sm text-sw-grey">{copy.loading}</p>
          ) : (
            <Elements
              stripe={getStripe()}
              options={{
                clientSecret: intent.clientSecret,
                locale: locale === 'ru' ? 'ru' : 'en',
                appearance: {
                  theme: 'stripe',
                  variables: { colorPrimary: '#f0701e', fontFamily: 'Manrope, system-ui, sans-serif', borderRadius: '12px' },
                },
              }}
            >
              <PaymentWindow returnUrl={intent.returnUrl} copy={copy} />
            </Elements>
          )}
          <div className="mx-auto mt-5 flex w-max max-w-full items-center gap-2 rounded-full bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-700">
            🛡 {copy.safe}
          </div>
          <p className="mt-3 text-center text-xs text-sw-grey">{copy.note}</p>
        </div>
      </div>
    </div>
  )
}

function PaymentWindow({ returnUrl, copy }: { returnUrl: string; copy: Copy }) {
  const stripe = useStripe()
  const elements = useElements()
  const [tab, setTab] = useState<'one' | 'card'>('one')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)

  const pay = async (): Promise<void> => {
    if (!stripe || !elements) return
    setBusy(true)
    setError('')
    const { error: stripeError } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: returnUrl },
      redirect: 'if_required',
    })
    if (stripeError) {
      setError(stripeError.message || copy.error)
      setBusy(false)
      return
    }
    // Paid without a redirect: the same address a redirecting method would have come back to.
    window.location.href = returnUrl
  }

  const onExpressReady = (event: StripeExpressCheckoutElementReadyEvent) => {
    const available = event.availablePaymentMethods
    if (!available || !Object.values(available).some(Boolean)) setTab('card')
  }
  const onExpressConfirm = (_event: StripeExpressCheckoutElementConfirmEvent) => void pay()

  const onLoadError = () => setLoadFailed(true)

  const tabClass = (active: boolean) =>
    `flex h-12 flex-1 cursor-pointer items-center justify-center rounded-xl border-2 text-base font-extrabold ${
      active ? 'border-sw-blue bg-sw-blue-light text-sw-dark' : 'border-sw-grey-border bg-sw-white text-sw-grey'
    }`

  if (loadFailed) {
    return (
      <p role="alert" className="py-8 text-center text-sm font-medium text-red-600">
        {copy.loadError}
      </p>
    )
  }

  return (
    <div>
      <p className="mb-3 text-center text-base font-extrabold text-sw-dark">{copy.modalSub}</p>
      <div className="mb-4 flex gap-2" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'one'} className={tabClass(tab === 'one')} onClick={() => setTab('one')}>
          {copy.tabOne}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'card'} className={tabClass(tab === 'card')} onClick={() => setTab('card')}>
          {copy.tabCard}
        </button>
      </div>
      <div className={tab === 'one' ? '' : 'hidden'}>
        <ExpressCheckoutElement
          onReady={onExpressReady}
          onLoadError={onLoadError}
          onConfirm={onExpressConfirm}
          options={{
            paymentMethods: { applePay: 'always', googlePay: 'always', paypal: 'never', link: 'never', amazonPay: 'never' },
            buttonType: { applePay: 'buy', googlePay: 'buy' },
            buttonTheme: { applePay: 'black', googlePay: 'black' },
            buttonHeight: 55, // Stripe accepts 40-55 (the spec asked for 56)
            layout: { maxColumns: 1, overflow: 'never' },
          }}
        />
      </div>
      <div className={tab === 'card' ? '' : 'hidden'}>
        <PaymentElement
          onLoadError={onLoadError}
          options={{
            paymentMethodOrder: ['card'],
            wallets: { applePay: 'never', googlePay: 'never', link: 'never' },
            layout: 'tabs',
          }}
        />
        <button
          type="button"
          onClick={() => void pay()}
          disabled={busy || !stripe}
          className="mt-4 h-14 w-full cursor-pointer rounded-full bg-sw-blue text-lg font-extrabold text-sw-white transition-colors hover:bg-sw-blue-hover disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy ? copy.processing : copy.confirm}
        </button>
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-center text-sm font-medium text-red-600">
          {error}
        </p>
      ) : null}
    </div>
  )
}
