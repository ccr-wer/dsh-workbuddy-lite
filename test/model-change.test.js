/**
 * 模型目录变更通知：只在「集合真的变了」时通知，且必须异步发（不能同步重入宿主）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createModelChangeNotifier } from '../lib/model-change.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

test('首次拉取不通知；集合没变不通知；集合变了才通知一次', async () => {
  const seen = []
  const notifier = createModelChangeNotifier((provider) => seen.push(provider))

  assert.equal(notifier.note('trae-cn', [{ id: 'a' }, { id: 'b' }]), false, '首次不该通知')
  await tick()
  assert.deepEqual(seen, [])

  // 顺序不同不算变更
  assert.equal(notifier.note('trae-cn', [{ id: 'b' }, { id: 'a' }]), false)
  await tick()
  assert.deepEqual(seen, [])

  // 上游上新模型 → 通知
  assert.equal(notifier.note('trae-cn', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]), true)
  await tick()
  assert.deepEqual(seen, ['trae-cn'])

  // 下线一个 → 再通知一次
  assert.equal(notifier.note('trae-cn', [{ id: 'a' }, { id: 'c' }]), true)
  await tick()
  assert.deepEqual(seen, ['trae-cn', 'trae-cn'])
})

test('强刷（用户点按钮）不重复通知，接口已经通知过宿主了', async () => {
  const seen = []
  const notifier = createModelChangeNotifier((provider) => seen.push(provider))
  notifier.note('qoder-cn', [{ id: 'a' }])
  assert.equal(notifier.note('qoder-cn', [{ id: 'a' }, { id: 'b' }], { force: true }), false)
  await tick()
  assert.deepEqual(seen, [])
  // 但签名照样更新，后续非强刷的变化仍能被发现
  assert.equal(notifier.note('qoder-cn', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]), true)
  await tick()
  assert.deepEqual(seen, ['qoder-cn'])
})

test('通知是异步发的，且回调抛错不会冒泡', async () => {
  let called = false
  const notifier = createModelChangeNotifier(() => { called = true; throw new Error('boom') })
  notifier.note('trae-global', [{ id: 'a' }])
  assert.equal(called, false, '不能同步重入宿主')
  notifier.note('trae-global', [{ id: 'a' }, { id: 'b' }])
  await tick()
  assert.equal(called, true)
})

test('各 provider 的签名互不干扰', async () => {
  const seen = []
  const notifier = createModelChangeNotifier((provider) => seen.push(provider))
  notifier.note('trae-cn', [{ id: 'a' }])
  notifier.note('trae-global', [{ id: 'x' }])
  assert.equal(notifier.note('trae-cn', [{ id: 'a' }, { id: 'b' }]), true)
  assert.equal(notifier.note('trae-global', [{ id: 'x' }]), false)
  await tick()
  assert.deepEqual(seen, ['trae-cn'])
})

test('没有回调时 note 不抛错', () => {
  const notifier = createModelChangeNotifier(undefined)
  notifier.note('trae-cn', [{ id: 'a' }])
  assert.equal(notifier.note('trae-cn', [{ id: 'a' }, { id: 'b' }]), false)
})
