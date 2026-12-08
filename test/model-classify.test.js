/**
 * 模型三分类规则的单测：路由别名 / 同家族旧版识别。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildFamilyMaxMap,
  compareVersion,
  extractFamilyVersion,
  isAliasModel,
  isLegacyOutsideModel,
} from '../lib/model-classify.js'

test('路由/模式别名：auto / fast-model / balanced-model 等不算具体模型', () => {
  for (const id of ['auto', 'default', 'fast-model', 'balanced-model', 'deep-model', 'max-model', 'quick-answer', 'ultimate', 'efficient']) {
    assert.equal(isAliasModel(id), true, `${id} 应该是别名`)
  }
  // 具体型号不能被误判成别名
  for (const id of ['glm-5.4', 'kimi-k3.1-pro', 'deepseek-v4.1-flash', 'minimax-m4']) {
    assert.equal(isAliasModel(id), false, `${id} 不该是别名`)
  }
  // 名字叫 Auto 的条目只有 id 也像模式入口时才算别名
  assert.equal(isAliasModel('glm-5.4', 'Auto'), false)
})

test('家族版本号抽取：识别不出就返回 null，绝不瞎猜', () => {
  assert.deepEqual(extractFamilyVersion('glm-5.4'), { family: 'glm', version: [5, 4] })
  assert.deepEqual(extractFamilyVersion('kimi-k2.5'), { family: 'kimi', version: [2, 5] })
  assert.deepEqual(extractFamilyVersion('kimi-k3-1'), { family: 'kimi', version: [3, 1] })
  assert.deepEqual(extractFamilyVersion('deepseek-v4.1-flash'), { family: 'deepseek', version: [4, 1] })
  assert.deepEqual(extractFamilyVersion('minimax-m4'), { family: 'minimax', version: [4] })
  assert.equal(extractFamilyVersion('space-bunny'), null)
  assert.equal(extractFamilyVersion(''), null)
  assert.ok(compareVersion([5, 4], [5, 0]) > 0)
  assert.equal(compareVersion([5], [5, 0]), 0)
})

test('同家族旧版：默认通道已有更高版本时，通道外的更老版本归 legacy', () => {
  const visible = ['glm-5.4', 'kimi-k3.1-pro', 'deepseek-v4.1-flash']
  const familyMax = buildFamilyMaxMap(visible)
  const visibleCanonicalIds = new Set(visible.map((id) => id.toLowerCase()))

  assert.equal(isLegacyOutsideModel('glm-5.0', { familyMax, visibleCanonicalIds }), true)
  assert.equal(isLegacyOutsideModel('glm-4.7', { familyMax, visibleCanonicalIds }), true)
  assert.equal(isLegacyOutsideModel('kimi-k2.5', { familyMax, visibleCanonicalIds }), true)
  // 同家族但版本更高 → 不是旧版
  assert.equal(isLegacyOutsideModel('glm-6.0', { familyMax, visibleCanonicalIds }), false)
  // 未知家族不猜
  assert.equal(isLegacyOutsideModel('space-bunny', { familyMax, visibleCanonicalIds }), false)
  // 已知退场老型号
  assert.equal(isLegacyOutsideModel('hunyuan-chat', { familyMax, visibleCanonicalIds }), true)
})

test('规范名重复项：隐藏的 DeepSeek-V4-Pro 是 -Official 的重复项，归 legacy', () => {
  const visible = ['DeepSeek-V4-Pro-Official']
  const familyMax = buildFamilyMaxMap(visible)
  const visibleCanonicalIds = new Set(visible.map((id) => id.toLowerCase()))
  assert.equal(isLegacyOutsideModel('DeepSeek-V4-Pro', { familyMax, visibleCanonicalIds }), true)
})
