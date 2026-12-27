import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMultiplier, formatMultiplier, modelBadge } from '../lib/model-badge.js'

test('parseMultiplier：WorkBuddy credits 字符串与 Qoder 数字都能解析', () => {
  assert.equal(parseMultiplier('x4.34'), 4.34)
  assert.equal(parseMultiplier('x0.29 credits'), 0.29)
  assert.equal(parseMultiplier('x0.00'), 0)
  assert.equal(parseMultiplier('1.33'), 1.33)
  assert.equal(parseMultiplier(0.3), 0.3)
  assert.equal(parseMultiplier(0), 0)
  assert.equal(parseMultiplier(''), undefined)
  assert.equal(parseMultiplier('credits'), undefined)
  assert.equal(parseMultiplier(undefined), undefined)
  assert.equal(parseMultiplier(null), undefined)
  assert.equal(parseMultiplier(-1), undefined)
  assert.equal(parseMultiplier(Number.NaN), undefined)
})

test('formatMultiplier：去掉尾零，保留有效小数', () => {
  assert.equal(formatMultiplier(4.34), '4.34')
  assert.equal(formatMultiplier(0.07), '0.07')
  assert.equal(formatMultiplier(1), '1')
  assert.equal(formatMultiplier(1.0), '1')
  assert.equal(formatMultiplier(2.5), '2.5')
  assert.equal(formatMultiplier(-1), '')
})

test('modelBadge：倍率 → DSH LlmModelBadge，0 显示免费', () => {
  assert.deepEqual(modelBadge(4.34), { text: '4.34x', tone: 'neutral' })
  assert.deepEqual(modelBadge(0.07), { text: '0.07x', tone: 'neutral' })
  assert.deepEqual(modelBadge(1), { text: '1x', tone: 'neutral' })
  assert.deepEqual(modelBadge(0), { text: { en: 'Free', zh: '免费' }, tone: 'success' })
  assert.equal(modelBadge(undefined), undefined)
  assert.equal(modelBadge(''), undefined)
})

test('modelBadge：限时免费活动显示「限免」，不冒充永久免费', () => {
  const promo = { id: 'hy4-flash-free-trial', label: '限时免费', dailyAllowance: true }
  assert.deepEqual(modelBadge(0, promo), { text: { en: 'Free now', zh: '限免' }, tone: 'success' })
  assert.deepEqual(modelBadge(0, null), { text: { en: 'Free', zh: '免费' }, tone: 'success' })
  assert.deepEqual(modelBadge(0.03, promo), { text: '0.03x', tone: 'neutral' })
})
