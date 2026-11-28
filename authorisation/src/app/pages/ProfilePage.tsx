import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { initialsFromName } from '@/app/mockUser'
import { focusLabel, paceDesc, paceLabel, PROFILE_FOCUS, PROFILE_PACES } from '@/content/lms'
import { useCurrentUser, useSession } from '@/auth/session'
import { updateName, updatePreferences } from '@/lib/api'
import SubscriptionPanel from '@/app/profile/SubscriptionPanel'
import LanguageSwitcher from '@/i18n/LanguageSwitcher'
import { useI18n } from '@/i18n/I18nProvider'
import { withLocale } from '@/i18n/locale'
import { useProgress, useSubscription } from '@/lib/lmsQueries'

type Tab = 'overview' | 'purchases' | 'settings' | 'help'
const TABS: Tab[] = ['overview', 'purchases', 'settings', 'help']

function dateTag(locale: string) {
  return locale === 'ru' ? 'ru-RU' : 'en-GB'
}

function formatShort(unix: number | null | undefined, locale: string) {
  if (!unix) return null
  return new Date(unix * 1000).toLocaleDateString(dateTag(locale), { day: 'numeric', month: 'short' })
}

function memberSince(joinDate?: number, locale?: string) {
  if (!joinDate) return null
  return new Date(joinDate).toLocaleDateString(dateTag(locale ?? 'en'), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
}

export default function ProfilePage() {
  const { locale, t } = useI18n()
  const user = useCurrentUser()
  const { refresh, signOut } = useSession()
  const navigate = useNavigate()
  const progress = useProgress()
  const { sub, reload: reloadSub } = useSubscription()
  const [params, setParams] = useSearchParams()
  const [editing, setEditing] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [signingOut, setSigningOut] = useState(false)

  const rawTab = params.get('tab')
  const tab: Tab = TABS.includes(rawTab as Tab) ? (rawTab as Tab) : 'overview'
  const subscriptionOpen = tab === 'settings' && params.get('view') === 'subscription'

  const openTab = (next: Tab) => setParams(next === 'overview' ? {} : { tab: next }, { replace: true })
  const openSubscription = () => setParams({ tab: 'settings', view: 'subscription' })
  const closeSubscription = () => setParams({ tab: 'settings' })

  if (user === undefined || progress === undefined || sub === undefined) {
    return (
      <div className="min-h-screen flex items-center justify-center pb-20">
        <div className="w-8 h-8 border-2 border-sw-blue border-t-transparent rounded-full animate-spin" />
      </div>
    )
  }

  const name = user?.name || t('app.common.friend')
  const initials = initialsFromName(name)
  const xp = progress.user.xp
  const streak = progress.user.streakCount
  const startedCourses = new Set(progress.lessons.map((lesson) => lesson.courseId)).size
  const lessonsDone = progress.lessons.filter((lesson) => lesson.status === 'completed').length
  const proUntil = sub?.cancelAtPeriodEnd ? formatShort(sub.currentPeriodEnd, locale) : null

  const saveName = async () => {
    const next = nameDraft.trim()
    if (!next) return
    setBusy(true)
    try {
      await updateName(next)
      await refresh({ silent: true })
      setEditing(false)
    } finally {
      setBusy(false)
    }
  }

  const setPace = async (pacePreference: string) => {
    await updatePreferences({ pacePreference })
    await refresh({ silent: true })
  }

  const setFocus = async (focusCategory: string) => {
    await updatePreferences({ focusCategory })
    await refresh({ silent: true })
  }

  const doSignOut = async () => {
    if (signingOut) return
    setSigningOut(true)
    try {
      await signOut()
      navigate(withLocale(locale, '/login'), { replace: true })
    } catch {
      setSigningOut(false)
    }
  }

  const card = 'bg-white rounded-2xl p-5 shadow-sm border border-sw-grey-border'
  const row =
    'flex w-full items-center gap-3 px-4 py-3.5 text-left text-sm text-sw-dark border-t border-sw-grey-border first:border-t-0'
  const chevron = (
    <svg className="w-4 h-4 text-sw-grey ml-auto" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
    </svg>
  )

  return (
    <div className="min-h-screen bg-sw-grey-light pb-28">
      <div className="bg-white border-b border-sw-grey-border px-4 pt-4 pb-4 sticky top-0 z-10">
        <div className="mx-auto flex max-w-2xl items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-sw-dark">{t('app.profile.title')}</h1>
            <p className="text-xs text-sw-grey mt-0.5">{t('app.profile.subtitle')}</p>
          </div>
        </div>
      </div>

      <div className="max-w-2xl mx-auto px-4 py-5 space-y-5">
        {subscriptionOpen && sub ? null : (
          <>
            <div className={card}>
              <div className="flex items-center gap-4">
                <div className="w-16 h-16 rounded-full bg-sw-blue flex items-center justify-center flex-shrink-0">
                  <span className="text-xl font-bold text-white">{initials}</span>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-lg font-bold text-sw-dark truncate">{name}</p>
                    {sub ? (
                      <span className="rounded-full bg-sw-blue-light px-2 py-0.5 text-[10px] font-extrabold text-sw-blue" data-testid="pro-badge">
                        {proUntil ? `PRO · ${proUntil}` : 'PRO'}
                      </span>
                    ) : null}
                  </div>
                  <p className="text-sm text-sw-grey truncate mt-0.5">{user?.email}</p>
                  {user?.joinDate ? (
                    <p className="text-xs text-sw-grey mt-1">
                      {t('app.profile.memberSince').replace('{date}', memberSince(user.joinDate, locale) ?? '')}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  disabled={signingOut}
                  onClick={() => void doSignOut()}
                  className="self-start text-sm font-semibold text-red-500 disabled:opacity-60"
                  data-testid="sign-out"
                >
                  {signingOut ? t('app.profile.signingOut') : t('app.profile.signOutShort')}
                </button>
              </div>
            </div>

            <div className="flex gap-1 rounded-2xl bg-white p-1 border border-sw-grey-border" role="tablist" data-testid="profile-tabs">
              {TABS.map((id) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  data-testid={`tab-${id}`}
                  onClick={() => openTab(id)}
                  className={`flex-1 rounded-xl py-2 text-xs font-bold transition-colors ${
                    tab === id ? 'bg-sw-blue text-white' : 'text-sw-grey hover:text-sw-dark'
                  }`}
                >
                  {t(`app.profile.tab${id[0].toUpperCase()}${id.slice(1)}`)}
                </button>
              ))}
            </div>
          </>
        )}

        {tab === 'overview' ? (
          <>
            <div className={card}>
              <h2 className="text-sm font-bold text-sw-dark mb-3">{t('app.profile.progressTitle')}</h2>
              <div className="grid grid-cols-2 gap-3">
                {[
                  { v: xp, l: t('app.progress.totalXp'), c: 'text-sw-blue' },
                  { v: streak, l: t('app.profile.statDays'), c: 'text-sw-amber' },
                  { v: startedCourses, l: t('app.profile.statCourses'), c: 'text-sw-dark' },
                  { v: lessonsDone, l: t('app.profile.statLessons'), c: 'text-sw-dark' },
                ].map((tile) => (
                  <div key={tile.l} className="bg-sw-grey-light rounded-xl p-3 text-center">
                    <div className={`text-lg font-extrabold ${tile.c}`}>{tile.v}</div>
                    <div className="text-[10px] text-sw-grey font-semibold">{tile.l}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className={card}>
              <h2 className="text-sm font-bold text-sw-dark mb-4">{t('app.profile.learningPreferences')}</h2>
              <div className="mb-5">
                <label className="text-xs font-semibold text-sw-grey uppercase tracking-wide mb-2 block">{t('app.profile.dailyPace')}</label>
                <div className="grid grid-cols-3 gap-2">
                  {PROFILE_PACES.map((pace) => {
                    const on = user?.pacePreference === pace.value
                    return (
                      <button
                        key={pace.value}
                        type="button"
                        onClick={() => void setPace(pace.value)}
                        className={`rounded-xl py-2.5 px-2 text-center border-2 transition-all ${
                          on ? 'border-sw-blue bg-sw-blue-light' : 'border-sw-grey-border bg-white hover:border-sw-blue/30'
                        }`}
                      >
                        <p className={`text-xs font-bold ${on ? 'text-sw-blue' : 'text-sw-dark'}`}>{paceLabel(locale, pace.value)}</p>
                        <p className="text-[10px] text-sw-grey mt-0.5">{paceDesc(locale, pace.value)}</p>
                      </button>
                    )
                  })}
                </div>
              </div>
              <div>
                <label className="text-xs font-semibold text-sw-grey uppercase tracking-wide mb-2 block">{t('app.profile.focusCategory')}</label>
                <div className="grid grid-cols-2 gap-2">
                  {PROFILE_FOCUS.map((item) => {
                    const on = user?.focusCategory === item.value
                    return (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() => void setFocus(item.value)}
                        className={`rounded-xl py-2.5 px-3 text-left border-2 transition-all ${
                          on ? 'border-sw-blue bg-sw-blue-light' : 'border-sw-grey-border bg-white hover:border-sw-blue/30'
                        }`}
                      >
                        <p className={`text-xs font-bold ${on ? 'text-sw-blue' : 'text-sw-dark'}`}>{focusLabel(locale, item.value)}</p>
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          </>
        ) : null}

        {tab === 'purchases' ? (
          <Link to={withLocale(locale, '/app/purchases')} className={`${card} flex items-center gap-3`}>
            <span className="text-lg" aria-hidden>🛍️</span>
            <span>
              <span className="block text-sm font-bold text-sw-dark">{t('app.profile.myPurchases')}</span>
              <span className="block text-xs text-sw-grey">{t('app.profile.purchasesHint')}</span>
            </span>
            {chevron}
          </Link>
        ) : null}

        {tab === 'help' ? (
          <a href={withLocale(locale, '/support?chat=open')} className={`${card} block text-center`}>
            <span className="text-sm font-semibold text-sw-dark">{t('app.profile.needHelp')}</span>
          </a>
        ) : null}

        {tab === 'settings' && subscriptionOpen ? (
          sub ? (
            <SubscriptionPanel
              sub={sub}
              progress={{ xp, streak, startedCourses }}
              onBack={closeSubscription}
              reload={async () => {
                await Promise.all([refresh({ silent: true }), reloadSub()])
              }}
            />
          ) : (
            <div className={card}>
              <button type="button" onClick={closeSubscription} className="text-sm font-semibold text-sw-blue mb-3">
                ‹ {t('app.profile.back')}
              </button>
              <p className="text-sm text-sw-grey" data-testid="billing-unlinked">
                {t('app.profile.billingUnlinked')}
              </p>
            </div>
          )
        ) : null}

        {tab === 'settings' && !subscriptionOpen ? (
          <>
            <div className={card}>
              <h2 className="text-xs font-semibold text-sw-grey uppercase tracking-wide mb-3">{t('app.profile.settingsProfile')}</h2>
              {editing ? (
                <div className="flex gap-2">
                  <input
                    value={nameDraft}
                    onChange={(event) => setNameDraft(event.target.value)}
                    className="flex-1 border border-sw-grey-border rounded-xl px-3 py-2 text-sm font-bold"
                  />
                  <button type="button" disabled={busy} onClick={() => void saveName()} className="text-xs font-semibold text-sw-blue">
                    {t('app.common.save')}
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-bold text-sw-dark truncate">{name}</p>
                  <button
                    type="button"
                    className="text-xs text-sw-blue font-semibold"
                    onClick={() => {
                      setNameDraft(name)
                      setEditing(true)
                    }}
                  >
                    {t('app.common.edit')}
                  </button>
                </div>
              )}
              <p className="mt-2 text-sm text-sw-grey truncate">{user?.email}</p>
            </div>

            <div className={card}>
              <h2 className="text-xs font-semibold text-sw-grey uppercase tracking-wide mb-3">{t('app.profile.settingsLanguage')}</h2>
              <LanguageSwitcher />
            </div>

            <div className="bg-white rounded-2xl shadow-sm border border-sw-grey-border overflow-hidden">
              <h2 className="px-4 pt-4 pb-2 text-xs font-semibold text-sw-grey uppercase tracking-wide">{t('app.profile.settingsAccount')}</h2>
              <Link to={withLocale(locale, '/app/purchases')} className={row}>
                <span>{t('app.profile.myPurchases')}</span>
                {chevron}
              </Link>
              <button type="button" onClick={openSubscription} className={row} data-testid="open-subscription">
                <span>{t('app.profile.subscriptionRow')}</span>
                {chevron}
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  )
}
