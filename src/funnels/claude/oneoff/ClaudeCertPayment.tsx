import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { withLocale } from '../../../../authorisation/src/i18n/locale'
import { useI18n } from '../../../../authorisation/src/i18n/I18nProvider'
import { ROUTES } from '@/marketing/data/nav'
import { useCreateQuizCheckout } from '@/shared/lib/backend'
import { getCheckoutSessionKey } from '@/shared/lib/checkoutSession'
import { trackEvent } from '@/shared/lib/tracking'

export const CERT_PAYMENT_COPY = {
  en: {
    startFor: 'Start for Just',
    getPlan: 'GET MY PLAN →',
    off: '83% OFF',
    people: '1,247 people',
    started: 'started their Claude plan this week',
    checklist: [
      'Full access to your personal Claude AI Plan',
      'Easy-to-follow daily lessons — no experience required',
      'Professional certifications included',
      'One-time payment of $4.99',
    ],
    ready: '⚡ Your Plan is Ready — Start Under 30 Seconds',
    promo: 'Promo Code BONUS83 Applied',
    save: 'You save 83% today',
    total: 'Total due:',
    once: 'One-time payment · No subscription',
    cta: 'Continue to secure checkout — $4.99 →',
    redirecting: 'Redirecting to secure checkout…',
    error: 'Something went wrong. Please try again.',
    secure: '🔒 Card details are entered on the next secure page (Stripe). Apple Pay & Google Pay available.',
    legal: 'One-time payment · No subscription is started · Nothing renews automatically',
    terms: 'Terms',
    privacy: 'Privacy',
    refunds: 'Refunds',
  },
  ru: {
    startFor: 'Начните всего за',
    getPlan: 'ПОЛУЧИТЬ ПЛАН →',
    off: '−83%',
    people: '1 247 человек',
    started: 'начали свой план по Claude на этой неделе',
    checklist: [
      'Полный доступ к вашему персональному плану по Claude AI',
      'Простые ежедневные уроки — опыт не нужен',
      'Профессиональный сертификат включён',
      'Разовый платёж $4.99',
    ],
    ready: '⚡ Ваш план готов — старт меньше чем за 30 секунд',
    promo: 'Промокод BONUS83 применён',
    save: 'Сегодня вы экономите 83%',
    total: 'К оплате:',
    once: 'Разовый платёж · Без подписки',
    cta: 'Перейти к безопасной оплате — $4.99 →',
    redirecting: 'Переходим к безопасной оплате…',
    error: 'Не удалось начать оплату. Попробуйте ещё раз.',
    secure: '🔒 Данные карты вводятся на следующей защищённой странице (Stripe). Доступны Apple Pay и Google Pay.',
    legal: 'Разовый платёж · Подписка не оформляется · Ничего не продлевается автоматически',
    terms: 'Условия',
    privacy: 'Конфиденциальность',
    refunds: 'Возвраты',
  },
} as const

/** Every button of the result page goes straight to Stripe Checkout. */
export function useClaudeCertCheckout(funnel: string, email: string, name?: string | null) {
  const { locale } = useI18n()
  const createQuizCheckout = useCreateQuizCheckout()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  // State updates too late for a quick double click: the ref blocks the second request at once.
  const inFlight = useRef(false)

  // Back from Stripe restores this page from bfcache with `busy` still true.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      inFlight.current = false
      setBusy(false)
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [])

  const start = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailed(false)
    trackEvent('CheckoutStarted', { funnel, variant: 'oneoff' })
    try {
      const { url } = await createQuizCheckout({
        quiz: 'claudecert',
        quiz_session_id: getCheckoutSessionKey(),
        name: name?.trim() || undefined,
        email: email.trim() || undefined,
        lang: locale === 'ru' ? 'ru' : 'en',
        utm: window.location.search || undefined,
      })
      window.location.href = url
    } catch {
      inFlight.current = false
      setFailed(true)
      setBusy(false)
      document.getElementById('checkout-anchor')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  return { start: () => void start(), busy, failed }
}

export default function ClaudeCertPayment({ start, busy, failed }: ReturnType<typeof useClaudeCertCheckout>) {
  const { locale } = useI18n()
  const copy = CERT_PAYMENT_COPY[locale === 'ru' ? 'ru' : 'en']
  return (
    <div className="mx-auto max-w-lg px-4 pb-8">
      <div className="mb-4 rounded-2xl border border-sw-grey-border p-5">
        <ul className="space-y-2">
          {copy.checklist.map((item) => (
            <li key={item} className="flex items-start gap-2 text-sm text-sw-dark">
              <span className="font-bold text-sw-success">✓</span>
              <span>{item}</span>
            </li>
          ))}
        </ul>
        <hr className="my-4 border-sw-grey-border" />
        <p className="mb-3 text-center text-sm font-extrabold text-sw-dark">{copy.ready}</p>
        <div className="mb-4 flex items-center gap-3 rounded-xl bg-sw-blue-light px-4 py-3">
          <span className="text-2xl" aria-hidden>
            🎁
          </span>
          <div className="flex-1">
            <p className="text-sm font-extrabold text-sw-dark">{copy.promo}</p>
            <p className="text-xs text-sw-grey">{copy.save}</p>
          </div>
          <span className="text-sm font-extrabold text-sw-blue">{copy.off}</span>
        </div>
        <div className="mb-1 flex items-baseline justify-between">
          <b className="text-sm text-sw-dark">{copy.total}</b>
          <span>
            <s className="mr-2 text-sm text-sw-grey">$29.99</s>
            <strong className="text-2xl font-extrabold text-sw-dark">$4.99</strong>
          </span>
        </div>
        <p className="mb-4 text-xs text-sw-grey">{copy.once}</p>
        {failed ? (
          <p role="alert" className="mb-3 text-center text-sm font-medium text-red-600">
            {copy.error}
          </p>
        ) : null}
        <button
          type="button"
          onClick={start}
          disabled={busy}
          className="w-full cursor-pointer rounded-xl bg-sw-blue py-3.5 text-base font-bold text-sw-white transition-colors hover:bg-sw-blue-hover disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy ? copy.redirecting : copy.cta}
        </button>
        <p className="mt-3 text-center text-xs text-sw-grey">{copy.secure}</p>
        <p className="mt-2 text-center text-xs text-sw-grey">{copy.legal}</p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-sw-grey">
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
    </div>
  )
}
