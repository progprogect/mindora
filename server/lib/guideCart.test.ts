import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  GUIDE_IDS,
  GUIDE_LANGS,
  cartTotalCents,
  guideFileName,
  normalizeItems,
  normalizeLang,
  parseItemsMetadata,
  MAX_UTM_KEYS,
  priceCart,
  sanitizeUtm,
  type GuideId,
} from './guideCart.js'

const sumLines = (ids: GuideId[]) => priceCart(ids).reduce((s, l) => s + l.unitAmount, 0)

describe('guide cart pricing (table of examples from the spec)', () => {
  const cases: [GuideId[], number][] = [
    [['toolkit'], 999],
    [['video'], 3999],
    [['toolkit', 'os'], 2698],
    [['realism', 'cinematic'], 5398],
    [['toolkit', 'os', 'realism'], 4798],
    [['realism', 'cinematic', 'video'], 7998],
    [['toolkit', 'os', 'realism', 'cinematic'], 6747],
    [['os', 'realism', 'cinematic', 'video'], 8997],
    [['toolkit', 'os', 'realism', 'cinematic', 'video'], 7999],
  ]
  for (const [ids, cents] of cases) {
    it(`${ids.join(' + ')} = $${(cents / 100).toFixed(2)}`, () => {
      assert.equal(cartTotalCents(ids), cents)
      assert.equal(sumLines(ids), cents, 'Stripe lines add up to the cart total')
      assert.ok(priceCart(ids).every((l) => l.unitAmount > 0))
    })
  }

  it('order of the cart does not change the total', () => {
    assert.equal(cartTotalCents(['video', 'toolkit', 'os']), cartTotalCents(['toolkit', 'os', 'video']))
  })

  it('every possible cart adds up and the full set is $79.99', () => {
    for (let mask = 1; mask < 1 << GUIDE_IDS.length; mask++) {
      const ids = GUIDE_IDS.filter((_, i) => mask & (1 << i))
      assert.equal(sumLines(ids), cartTotalCents(ids))
    }
    assert.equal(cartTotalCents([...GUIDE_IDS]), 7999)
  })

  it('empty cart costs nothing', () => {
    assert.equal(cartTotalCents([]), 0)
    assert.deepEqual(priceCart([]), [])
  })
})

describe('guide order input', () => {
  it('drops unknown ids and duplicates', () => {
    assert.deepEqual(normalizeItems(['os', 'os', 'hack', 5, 'video']), ['os', 'video'])
    assert.deepEqual(normalizeItems('os'), [])
  })
  it('falls back to English', () => {
    assert.equal(normalizeLang('pt'), 'pt')
    assert.equal(normalizeLang('de'), 'en')
    assert.equal(normalizeLang(undefined), 'en')
  })
  it('reads the metadata list', () => {
    assert.deepEqual(parseItemsMetadata('os,video,bad'), ['os', 'video'])
    assert.deepEqual(parseItemsMetadata(undefined), [])
  })
})

describe('guide files', () => {
  it('all 20 PDFs (5 guides x 4 languages) exist in guides-private', () => {
    const root = path.resolve(process.cwd(), 'guides-private')
    for (const lang of GUIDE_LANGS)
      for (const id of GUIDE_IDS) {
        const file = path.join(root, guideFileName(id, lang))
        assert.ok(existsSync(file), `missing ${file}`)
      }
  })
})

describe('utm labels of a checkout request', () => {
  it('keeps utm_ labels and drops everything else', () => {
    assert.deepEqual(sanitizeUtm({ utm_source: 'instagram', utm_medium: 'bio', evil: 'x', 'utm_1': 'digits not allowed' }), {
      utm_source: 'instagram',
      utm_medium: 'bio',
    })
    assert.deepEqual(sanitizeUtm(undefined), {})
  })
  it('cannot exceed the metadata limits of Stripe', () => {
    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`utm_${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`, 'v']))
    assert.equal(Object.keys(sanitizeUtm(many)).length, MAX_UTM_KEYS)
    assert.equal(sanitizeUtm({ utm_source: 'A'.repeat(5000) }).utm_source?.length, 500)
  })
})
