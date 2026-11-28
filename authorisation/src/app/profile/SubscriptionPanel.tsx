import { useState } from 'react'
import { Link } from 'react-router-dom'
import {
  acceptRetentionOffer,
  apiErrorMessage,
  cancelSubscription,
  openBillingPortal,
  RETENTION_PRICE_CENTS,
  reportCancelEvent,
  resumeSubscription,
  type SubscriptionDto,
} from '@/lib/api'
import { track } from '@/lib/track'
import { useI18n } from '@/i18n/I18nProvider'
import { withLocale } from '@/i18n/locale'

type View = 'plan' | 'step1' | 'step2' | 'stayed' | 'cancelled'

export type ProgressSummary = { xp: number; streak: number; startedCourses: number }

const PAST_DUE = new Set(['past_due', 'unpaid', 'incomplete'])

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}

function dateTag(locale: string) {
  return locale === 'ru' ? 'ru-RU' : 'en-GB'
}

function fmtDate(unix: number | null | undefined, locale: string): string {
  if (!unix) return ''
  return new Date(unix * 1000).toLocaleDateString(dateTag(locale), { day: 'numeric', month: 'long' })
}

/** The two buttons stay pinned to the bottom of the screen (visible without scrolling), also on desktop. */
function PinnedActions({ children }: { children: React.ReactNode }) {
  return (
    <div className="fixed inset-x-0 bottom-0 z-[60] border-t border-sw-grey-border bg-white/95 backdrop-blur px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
      <div className="mx-auto max-w-2xl space-y-2">{children}</div>
    </div>
  )
}

export default function SubscriptionPanel({
  sub,
  progress,
  onBack,
  reload,
}: {
  sub: NonNullable<SubscriptionDto>
  progress: ProgressSummary
  onBack: () => void
  reload: () => Promise<void>
}) {
  const { locale, t } = useI18n()
  const [view, setView] = useState<View>('plan')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The offer screen and the final screens keep showing what the person saw even after the subscription reloads.
  const [snap, setSnap] = useState({ state: sub.state ?? 'other', priceCents: sub.priceCents ?? 4999, end: sub.currentPeriodEnd, trialEnd: sub.trialEnd ?? null })

  const status = sub.status
  const pastDue = PAST_DUE.has(status)
  const trial = status === 'trialing'
  const cancelling = Boolean(sub.cancelAtPeriodEnd)
  const price = sub.priceCents ?? 4999
  const accessEnd = trial ? sub.trialEnd ?? sub.currentPeriodEnd : sub.currentPeriodEnd
  const dateOf = (unix: number | null | undefined) => fmtDate(unix, locale)
  const fallbackDate = t('app.profile.cancelScheduledFallback')

  const offerAvailable = sub.retentionOffer === 'available' && !pastDue

  const go = (next: View) => {
    setError(null)
    setView(next)
    window.scrollTo({ top: 0 })
  }

  const startCancel = () => {
    // What the person sees on the next screens stays what they saw when they started (the subscription reloads later).
    setSnap({ state: sub.state ?? 'other', priceCents: sub.priceCents ?? 4999, end: sub.currentPeriodEnd, trialEnd: sub.trialEnd ?? null })
    track('cancel_flow_opened', { state: sub.state })
    reportCancelEvent('cancel_flow_opened')
    go('step1')
  }

  const stayStep1 = () => {
    track('cancel_step1_stay', { state: sub.state })
    reportCancelEvent('cancel_step1_stay')
    go('plan')
  }

  const doCancel = async () => {
    setBusy(true)
    setError(null)
    try {
      await cancelSubscription()
      track('cancel_confirmed', { state: sub.state })
      await reload()
      go('cancelled')
    } catch (e) {
      setError(apiErrorMessage(e, t, t('app.profile.cancelSubError')))
    } finally {
      setBusy(false)
    }
  }

  const afterStep1Cancel = () => {
    if (offerAvailable) {
      track('retention_offer_shown', { state: sub.state })
      reportCancelEvent('retention_offer_shown')
      go('step2')
      return
    }
    void doCancel()
  }

  const acceptOffer = async () => {
    setBusy(true)
    setError(null)
    try {
      await acceptRetentionOffer()
      track('retention_offer_accepted', { state: snap.state })
      await reload()
      go('stayed')
    } catch (e) {
      setError(apiErrorMessage(e, t, t('app.profile.offerError')))
    } finally {
      setBusy(false)
    }
  }

  const resume = async () => {
    setBusy(true)
    setError(null)
    try {
      await resumeSubscription()
      track('subscription_resumed', { state: sub.state })
      await reload()
      go('plan')
    } catch (e) {
      setError(apiErrorMessage(e, t, t('app.profile.resumeError')))
    } finally {
      setBusy(false)
    }
  }

  const manage = async () => {
    setBusy(true)
    setError(null)
    try {
      const { url } = await openBillingPortal()
      window.location.href = url
    } catch (e) {
      setError(apiErrorMessage(e, t, t('app.profile.billingPortalError')))
    } finally {
      setBusy(false)
    }
  }

  const errorLine = error ? (
    <p className="text-sm text-red-500 text-center" data-testid="subscription-error">
      {error}
    </p>
  ) : null

  const primaryBtn = 'w-full rounded-xl bg-sw-blue text-white text-sm font-bold py-3 hover:bg-sw-blue-hover transition-colors disabled:opacity-50'
  const dangerBtn = 'w-full rounded-xl border-2 border-red-300 bg-white text-red-500 text-sm font-bold py-3 disabled:opacity-50'
  const greyBtn = 'w-full rounded-xl border-2 border-sw-grey-border bg-white text-sw-grey text-sm font-semibold py-3 disabled:opacity-50'

  // ---------- Step 1: what the person has already achieved ----------
  if (view === 'step1') {
    const closes = dateOf(accessEnd) || fallbackDate
    return (
      <div className="pb-48" data-testid="cancel-step1">
        <p className="text-xs font-semibold text-sw-grey uppercase tracking-wide">{t('app.profile.c1Step')}</p>
        <h2 className="mt-1 text-2xl font-extrabold text-sw-dark">{t('app.profile.c1Title')}</h2>
        <p className="mt-2 text-sm text-sw-grey">{t('app.profile.c1Sub').replace('{date}', closes)}</p>
        <div className="mt-4 grid grid-cols-2 gap-3">
          <Tile value={String(progress.xp)} label={t('app.profile.statXp')} tone="text-sw-blue" />
          <Tile value={String(progress.streak)} label={t('app.profile.statDays')} tone="text-sw-amber" />
          <Tile value={String(progress.startedCourses)} label={t('app.profile.statCourses')} tone="text-sw-dark" />
          <Tile value="44" label={t('app.profile.c1Library').replace(/^44\s*/, '')} tone="text-sw-dark" />
        </div>
        <h3 className="mt-6 text-sm font-bold text-sw-dark">{t('app.profile.c1WhyTitle')}</h3>
        <ul className="mt-2 space-y-3">
          {[1, 2, 3, 4].map((n) => (
            <li key={n} className="rounded-2xl border border-sw-grey-border bg-white p-4">
              <p className="text-sm font-bold text-sw-dark">{t(`app.profile.c1Why${n}T`)}</p>
              <p className="mt-1 text-sm text-sw-grey">{t(`app.profile.c1Why${n}D`)}</p>
            </li>
          ))}
        </ul>
        {pastDue ? <p className="mt-4 text-sm text-sw-grey">{t('app.profile.cancelModalPastDue')}</p> : null}
        <PinnedActions>
          {errorLine}
          <button type="button" className={primaryBtn} onClick={stayStep1} disabled={busy} data-testid="cancel-step1-stay">
            {t('app.profile.c1Stay')}
          </button>
          <button type="button" className={dangerBtn} onClick={afterStep1Cancel} disabled={busy} data-testid="cancel-step1-cancel">
            {busy ? t('app.profile.cancelling') : t('app.profile.cancelSubscription')}
          </button>
        </PinnedActions>
      </div>
    )
  }

  // ---------- Step 2: $19.99 offer ----------
  if (view === 'step2') {
    const offer = money(RETENTION_PRICE_CENTS)
    const was = money(snap.priceCents)
    const perDay = `$${(RETENTION_PRICE_CENTS / 100 / 30).toFixed(2)}`
    const isTrial = snap.state === 'trial'
    const terms = (isTrial ? t('app.profile.c2TermsTrial') : t('app.profile.c2TermsActive'))
      .replace('{date}', dateOf(isTrial ? snap.trialEnd ?? snap.end : snap.end) || fallbackDate)
      .replaceAll('{price}', offer)
      .replaceAll('{was}', was)
    const after = (isTrial ? t('app.profile.c2AfterTrial') : t('app.profile.c2AfterActive')).replace(
      '{date}',
      dateOf(isTrial ? snap.trialEnd ?? snap.end : snap.end) || fallbackDate,
    )
    return (
      <div className="pb-64" data-testid="cancel-step2">
        <p className="text-xs font-semibold text-sw-grey uppercase tracking-wide">{t('app.profile.c2Step')}</p>
        <h2 className="mt-1 text-2xl font-extrabold text-sw-dark">{t('app.profile.c2Title').replace('{price}', offer)}</h2>
        <p className="mt-2 text-sm text-sw-grey">{isTrial ? t('app.profile.c2LeadTrial') : t('app.profile.c2LeadActive')}</p>
        <div className="mt-4 rounded-2xl border-2 border-sw-blue bg-sw-blue-light p-5 text-center">
          <span className="inline-block rounded-full bg-sw-blue px-3 py-1 text-xs font-bold text-white">{t('app.profile.c2Badge').replace('{percent}', String(Math.round((1 - RETENTION_PRICE_CENTS / snap.priceCents) * 100)))}</span>
          <p className="mt-3 text-4xl font-extrabold text-sw-dark" data-testid="offer-price">
            {offer}
            <span className="text-base font-semibold text-sw-grey">/{locale === 'ru' ? 'мес' : 'mo'}</span>
          </p>
          <p className="mt-1 text-sm text-sw-grey line-through" data-testid="offer-was">
            {was}
          </p>
          <p className="mt-2 text-xs text-sw-grey">{t('app.profile.c2PerDay').replace('{perDay}', perDay)}</p>
        </div>
        <ul className="mt-4 space-y-3">
          {[1, 2, 3].map((n) => (
            <li key={n} className="rounded-2xl border border-sw-grey-border bg-white p-4">
              <p className="text-sm font-bold text-sw-dark">{t(`app.profile.c2V${n}T`)}</p>
              <p className="mt-1 text-sm text-sw-grey">{t(`app.profile.c2V${n}D`).replace('{price}', offer)}</p>
            </li>
          ))}
        </ul>
        <p className="mt-4 rounded-xl bg-sw-grey-light p-4 text-sm text-sw-dark" data-testid="offer-terms">
          {terms}
        </p>
        <PinnedActions>
          {errorLine}
          <button type="button" className={primaryBtn} onClick={() => void acceptOffer()} disabled={busy} data-testid="offer-accept">
            {t('app.profile.c2Stay').replace('{price}', offer)}
          </button>
          <button type="button" className={greyBtn} onClick={() => void doCancel()} disabled={busy} data-testid="offer-decline">
            {busy ? t('app.profile.cancelling') : t('app.profile.c2NoCancel')}
          </button>
          <p className="text-center text-xs text-sw-grey">{after}</p>
        </PinnedActions>
      </div>
    )
  }

  // ---------- After "stay" ----------
  if (view === 'stayed') {
    const offer = money(RETENTION_PRICE_CENTS)
    const was = money(snap.priceCents)
    const isTrial = snap.state === 'trial'
    const body = (isTrial ? t('app.profile.stayedBodyTrial') : t('app.profile.stayedBodyActive'))
      .replace('{date}', dateOf(isTrial ? snap.trialEnd ?? snap.end : snap.end) || fallbackDate)
      .replaceAll('{price}', offer)
      .replaceAll('{was}', was)
    return (
      <div className="text-center pt-10" data-testid="cancel-stayed">
        <div className="text-5xl" aria-hidden>🎉</div>
        <h2 className="mt-4 text-2xl font-extrabold text-sw-dark">{t('app.profile.stayedTitle')}</h2>
        <p className="mt-2 text-sm text-sw-grey">{body}</p>
        <p className="mt-2 text-sm text-sw-grey">{t('app.profile.stayedProgress')}</p>
        <div className="mt-6 space-y-2">
          <Link to={withLocale(locale, '/app/dashboard')} className={`${primaryBtn} block`}>
            {t('app.profile.continueLearning')}
          </Link>
          <button type="button" className={greyBtn} onClick={() => go('plan')}>
            {t('app.profile.toSubscription')}
          </button>
        </div>
      </div>
    )
  }

  // ---------- After cancellation ----------
  if (view === 'cancelled') {
    const until = dateOf(accessEnd) || fallbackDate
    return (
      <div className="text-center pt-10" data-testid="cancel-done">
        <div className="text-5xl" aria-hidden>👋</div>
        <h2 className="mt-4 text-2xl font-extrabold text-sw-dark">{t('app.profile.subscriptionCancelled')}</h2>
        <p className="mt-2 text-sm text-sw-grey">{t('app.profile.cancelledBody').replace('{date}', until)}</p>
        <p className="mt-1 text-sm text-sw-grey">{t('app.profile.cancelledHint')}</p>
        {errorLine}
        <div className="mt-6 space-y-2">
          <Link to={withLocale(locale, '/app/dashboard')} className={`${primaryBtn} block`}>
            {t('app.profile.continueLearning')}
          </Link>
          <button type="button" className={greyBtn} onClick={() => void resume()} disabled={busy} data-testid="resume">
            {t('app.profile.resumeSubscription')}
          </button>
        </div>
      </div>
    )
  }

  // ---------- Plan screen ----------
  const statusText = cancelling
    ? t('app.profile.statusCanceled')
    : trial
      ? t('app.profile.statusTrialing')
      : status === 'active'
        ? t('app.profile.statusActive')
        : pastDue
          ? t('app.profile.statusPastDue')
          : status
  const statusTone = cancelling ? 'text-sw-amber' : trial || status === 'active' ? 'text-sw-success' : 'text-sw-grey'
  const priceText = money(price)
  const dueDate = dateOf(sub.currentPeriodEnd) || fallbackDate
  const lines: string[] = []
  if (cancelling) lines.push(t('app.profile.accessUntilLine').replace('{date}', dateOf(accessEnd) || fallbackDate))
  else if (trial) {
    lines.push(t('app.profile.trialUntil').replace('{date}', dateOf(sub.trialEnd ?? sub.currentPeriodEnd) || fallbackDate))
    lines.push(t('app.profile.firstCharge').replace('{date}', dateOf(sub.trialEnd ?? sub.currentPeriodEnd) || fallbackDate).replace('{price}', priceText))
  } else {
    lines.push(t('app.profile.nextCharge').replace('{date}', dueDate).replace('{price}', priceText))
  }

  return (
    <div data-testid="subscription-plan">
      <button type="button" onClick={onBack} className="text-sm font-semibold text-sw-blue mb-3">
        ‹ {t('app.profile.back')}
      </button>
      <div className="rounded-2xl border border-sw-grey-border bg-white p-5 shadow-sm">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-extrabold text-sw-dark">{t('app.profile.planName')}</h2>
            <p className={`mt-0.5 text-xs font-bold ${statusTone}`} data-testid="subscription-status">
              {statusText}
            </p>
          </div>
          <div className="text-2xl" aria-hidden>💎</div>
        </div>
        <ul className="mt-4 space-y-1.5 text-sm text-sw-dark">
          {[1, 2, 3].map((n) => (
            <li key={n}>✓ {t(`app.profile.planIncludes${n}`)}</li>
          ))}
        </ul>
        {errorLine}
        <div className="mt-5 space-y-2">
          {cancelling ? (
            <button type="button" className={primaryBtn} onClick={() => void resume()} disabled={busy} data-testid="resume">
              {t('app.profile.resumeSubscription')}
            </button>
          ) : (
            <>
              <Link to={withLocale(locale, '/app/dashboard')} className={`${primaryBtn} block text-center`}>
                {t('app.profile.continueLearning')}
              </Link>
              {sub.cancellable && status !== 'canceled' ? (
                <button type="button" className={dangerBtn} onClick={startCancel} data-testid="cancel-start">
                  {t('app.profile.cancelSubscription')}
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
      <div className="mt-4 rounded-2xl border border-sw-grey-border bg-white p-5 shadow-sm space-y-3">
        {lines.map((line) => (
          <p key={line} className="text-sm font-semibold text-sw-dark" data-testid="subscription-line">
            {line}
          </p>
        ))}
        <button type="button" onClick={() => void manage()} disabled={busy || !sub.cancellable} className="flex w-full items-center justify-between text-sm text-sw-dark disabled:opacity-50">
          <span>{t('app.profile.paymentMethod')}</span>
          <span className="font-semibold text-sw-blue">{t('app.profile.paymentChange')}</span>
        </button>
        <button type="button" onClick={() => void manage()} disabled={busy || !sub.cancellable} className="flex w-full items-center justify-between text-sm text-sw-dark disabled:opacity-50">
          <span>{t('app.profile.paymentHistory')}</span>
          <span className="text-sw-grey" aria-hidden>›</span>
        </button>
        {!sub.cancellable ? <p className="text-xs text-sw-grey">{t('app.profile.billingUnlinked')}</p> : null}
      </div>
    </div>
  )
}

function Tile({ value, label, tone }: { value: string; label: string; tone: string }) {
  return (
    <div className="rounded-2xl border border-sw-grey-border bg-white p-4 text-center">
      <div className={`text-2xl font-extrabold ${tone}`}>{value}</div>
      <div className="mt-0.5 text-[11px] font-semibold text-sw-grey">{label}</div>
    </div>
  )
}
