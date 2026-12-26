import { useCallback, useEffect, useRef } from 'react'

/** Position inside a quiz: question/screen index + sales-funnel step. */
export interface QuizPos {
  step: number
  sales: number
}

interface Options {
  pos: QuizPos
  setPos: (pos: QuizPos) => void
  /** Auto-advancing screens (loading) — never get their own history entry. */
  isTransient?: (pos: QuizPos) => boolean
  /** Entries that must not be re-entered (e.g. before the lead was captured). `from` is where the user is now. */
  isAllowed?: (target: QuizPos, from: QuizPos) => boolean
}

const KEY = 'swq'

function readEntry(state: unknown): (QuizPos & { d: number }) | null {
  const e = (state as Record<string, unknown> | null)?.[KEY] as (QuizPos & { d: number }) | undefined
  return e && typeof e.step === 'number' && typeof e.sales === 'number' ? e : null
}

/**
 * Makes the browser Back button step through quiz screens instead of leaving
 * the quiz. Each screen change pushes a history entry on the *same URL*
 * (query string, so utm_* marks, is untouched); answers live in the quiz state
 * (localStorage-backed), so they survive. On the first screen there is no
 * earlier quiz entry, so Back behaves as usual. The existing history.state
 * (react-router's key/idx) is preserved on every write.
 *
 * Returns `goBack(fallback)`: for the in-page "Back" arrow — uses history when
 * the previous entry belongs to the quiz, else runs `fallback` (state update).
 */
export function useQuizHistory({ pos, setPos, isTransient, isAllowed }: Options) {
  const optsRef = useRef({ setPos, isTransient, isAllowed })
  const posRef = useRef(pos)
  /** Target of the latest popstate-driven setPos that React has not rendered yet. */
  const popTargetRef = useRef<QuizPos | null>(null)
  useEffect(() => {
    optsRef.current = { setPos, isTransient, isAllowed }
    posRef.current = pos
  })

  // Keep history in step with the screen.
  useEffect(() => {
    if (optsRef.current.isTransient?.(pos)) return
    // This render is the result of Back/Forward (popstate), not of the user moving on:
    // history already holds the right entry — never push here. If a newer popstate is
    // already pending (fast double Back) this render is stale: skip it too, otherwise a push
    // would truncate the forward stack.
    const popTarget = popTargetRef.current
    if (popTarget) {
      if (popTarget.step === pos.step && popTarget.sales === pos.sales) popTargetRef.current = null
      return
    }
    const cur = readEntry(window.history.state)
    if (cur && cur.step === pos.step && cur.sales === pos.sales) return
    const base = (window.history.state as Record<string, unknown> | null) ?? {}
    if (!cur) {
      window.history.replaceState({ ...base, [KEY]: { ...pos, d: 0 } }, '')
    } else {
      window.history.pushState({ ...base, [KEY]: { ...pos, d: cur.d + 1 } }, '')
    }
  }, [pos.step, pos.sales]) // eslint-disable-line react-hooks/exhaustive-deps

  // Browser / hardware Back and Forward.
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const entry = readEntry(e.state)
      if (!entry) return
      const target = { step: entry.step, sales: entry.sales }
      if (optsRef.current.isAllowed && !optsRef.current.isAllowed(target, posRef.current)) {
        // Locked-out entry: stay where we are.
        window.history.forward()
        return
      }
      popTargetRef.current = target
      // Safety net: if the target equals the current screen no render/effect follows to clear it.
      window.setTimeout(() => {
        if (popTargetRef.current === target) popTargetRef.current = null
      }, 600)
      optsRef.current.setPos(target)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  return useCallback((fallback: () => void) => {
    const cur = readEntry(window.history.state)
    if (cur && cur.d > 0) window.history.back()
    else fallback()
  }, [])
}
