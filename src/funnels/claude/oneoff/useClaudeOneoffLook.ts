import { useEffect, useLayoutEffect } from 'react'
import texts from './texts.json'
import './theme.css'

const FONT_URL = 'https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap'
const ATTRS = ['placeholder', 'alt', 'aria-label']

type Rule = [RegExp, string]

/** The client's "was → now" table. `Vlad` and `N` in it stand for the visitor's name and the step number. */
function translator(locale: string) {
  const table: Record<string, string> = locale === 'ru' ? texts.ru : texts.en
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const rules: Rule[] = Object.entries(table)
    .filter(([from]) => from.includes('Vlad'))
    .map(([from, to]) => [new RegExp(`^${escape(from).replace('Vlad', '(.+)')}$`), to.replace('Vlad', '$1')])
  rules.push(
    locale === 'ru' ? [/^Вопрос (\d+) из (\d+)$/, 'Шаг $1 из $2'] : [/^Question (\d+) of (\d+)$/, 'Step $1 of $2'],
  )
  return (raw: string): string | null => {
    const text = raw.replace(/\s+/g, ' ').trim()
    if (!text) return null
    let next: string | undefined = Object.hasOwn(table, text) ? table[text] : undefined
    if (next === undefined) {
      const rule = rules.find(([from]) => from.test(text))
      if (rule) next = text.replace(rule[0], rule[1])
    }
    if (next === undefined) return null
    const [, before = '', after = ''] = /^(\s*)[\s\S]*?(\s*)$/.exec(raw) ?? []
    return before + next + after
  }
}

/**
 * Rewrites the shared quiz texts in the page, so the trial quiz keeps its own words. Only text node values and
 * attributes change; the nodes React owns stay where they are. A value written here is never translated again.
 */
function rewriteTexts(locale: string): () => void {
  const translate = translator(locale)
  const written = new WeakMap<Node, string>()

  const textNode = (node: Node) => {
    const value = node.nodeValue ?? ''
    if (written.get(node) === value) return
    const next = translate(value)
    if (next === null || next === value) return
    written.set(node, next)
    node.nodeValue = next
  }
  const element = (el: Element) => {
    for (const name of ATTRS) {
      const value = el.getAttribute(name)
      const next = value ? translate(value) : null
      if (next !== null && next !== value) el.setAttribute(name, next)
    }
  }
  const walk = (root: Node) => {
    if (root.nodeType === Node.TEXT_NODE) return textNode(root)
    if (!(root instanceof Element)) return
    element(root)
    root.childNodes.forEach(walk)
  }

  walk(document.body)
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'characterData') textNode(record.target)
      else record.addedNodes.forEach(walk)
    }
  })
  observer.observe(document.body, { subtree: true, childList: true, characterData: true })
  return () => observer.disconnect()
}

/** Orange theme, Manrope and the new texts of the $4.99 quiz; removed when the visitor leaves the page. */
export function useClaudeOneoffLook(enabled: boolean, locale: string) {
  useLayoutEffect(() => {
    if (!enabled) return
    document.documentElement.classList.add('claude-cert')
    const stop = rewriteTexts(locale)
    return () => {
      stop()
      document.documentElement.classList.remove('claude-cert')
    }
  }, [enabled, locale])

  useEffect(() => {
    if (!enabled || document.querySelector(`link[href="${FONT_URL}"]`)) return
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = FONT_URL
    document.head.appendChild(link)
  }, [enabled])
}
