import assert from 'node:assert/strict'
import test from 'node:test'
import {
  quotaFromWorkbuddy, quotaFromQoder, quotaFromTrae, quotaFromClaude,
  diffRemaining, createQuotaTracker,
} from '../lib/turn-cost.js'

test('quotaFromWorkbuddy：优先 leftTotal（含资源包），退到 credits.left', () => {
  assert.deepEqual(quotaFromWorkbuddy({ leftTotal: 1234.5, credits: { left: 1000 } }), { unit: '积分', remaining: 1234.5 })
  assert.deepEqual(quotaFromWorkbuddy({ credits: { left: 88 } }), { unit: '积分', remaining: 88 })
  // 真的用完（0）要如实报 0，不能当成「没有」
  assert.deepEqual(quotaFromWorkbuddy({ leftTotal: 0 }), { unit: '积分', remaining: 0 })
  assert.equal(quotaFromWorkbuddy(null), null)
  assert.equal(quotaFromWorkbuddy({}), null)
})

test('quotaFromQoder：套餐 + 加赠 + 资源包合计，缺字段不误报', () => {
  assert.deepEqual(
    quotaFromQoder({ plan: { remaining: 10 }, addOn: { remaining: 5 }, orgResourcePackage: { remaining: 1 } }),
    { unit: '额度', remaining: 16 },
  )
  // 套餐为 0 但资源包还有额度：要算出来，不能报 0
  assert.deepEqual(quotaFromQoder({ plan: { remaining: 0 }, addOn: { remaining: 7 } }), { unit: '额度', remaining: 7 })
  // 三项都在但都用完 → 0
  assert.deepEqual(quotaFromQoder({ plan: { remaining: 0 } }), { unit: '额度', remaining: 0 })
  // 一个都没有 → 查不到
  assert.equal(quotaFromQoder({ isQuotaExceeded: false }), null)
  assert.equal(quotaFromQoder(null), null)
})

test('quotaFromTrae：绝对余额优先，只有百分比时退回百分比', () => {
  assert.deepEqual(quotaFromTrae({ total_balance: 500 }), { unit: '积分', remaining: 500 })
  assert.deepEqual(quotaFromTrae({ balance_summary: [{ total_balance: '320' }] }), { unit: '积分', remaining: 320 })
  assert.deepEqual(quotaFromTrae({ data: { remainPercent: 42 } }), { unit: '%', remaining: 42 })
  assert.equal(quotaFromTrae({ nothing: 1 }), null)
})

test('quotaFromClaude：已用百分比换算成剩余', () => {
  assert.deepEqual(quotaFromClaude({ five_hour: { utilization: 0.25 } }), { unit: '%', remaining: 75 })
  // 超额（>100%）截到 0，不出现负数剩余
  assert.deepEqual(quotaFromClaude({ five_hour: { utilization: 1.4 } }), { unit: '%', remaining: 0 })
  assert.equal(quotaFromClaude({}), null)
})

test('diffRemaining：只认减少；余额回升记 0 并标 refilled；单位不同不比较', () => {
  assert.deepEqual(diffRemaining({ unit: '积分', remaining: 100 }, { unit: '积分', remaining: 96.5 }), { delta: 3.5, refilled: false })
  assert.deepEqual(diffRemaining({ unit: '积分', remaining: 100 }, { unit: '积分', remaining: 100 }), { delta: 0, refilled: false })
  // 签到 / 周期重置：余额涨了，不能报负消耗
  assert.deepEqual(diffRemaining({ unit: '积分', remaining: 10 }, { unit: '积分', remaining: 90 }), { delta: 0, refilled: true })
  // 单位变了（比如 TRAE 从积分换成百分比）→ 无法比较
  assert.deepEqual(diffRemaining({ unit: '积分', remaining: 10 }, { unit: '%', remaining: 5 }), { delta: null, refilled: false })
  assert.deepEqual(diffRemaining(undefined, { unit: '积分', remaining: 5 }), { delta: null, refilled: false })
})

test('tracker：第一次只给余额，第二次给差值', async () => {
  let remaining = 100
  const tracker = createQuotaTracker({
    probe: async () => ({ unit: '积分', remaining }),
    now: () => Date.now(),
    ttlMs: 0,
  })
  const first = await tracker.read('workbuddy')
  assert.equal(first.ok, true)
  assert.equal(first.remaining, 100)
  assert.equal(first.delta, null, '没有上一次快照时不能凭空给差')
  assert.equal(first.previousAt, null)

  remaining = 97.5
  const second = await tracker.read('workbuddy')
  assert.equal(second.delta, 2.5)
  assert.equal(second.remaining, 97.5)
  assert.ok(Number.isFinite(second.previousAt))
})

test('tracker：TTL 内复用快照并标 stale，不给 delta', async () => {
  let calls = 0
  let remaining = 100
  let clock = 1000
  const tracker = createQuotaTracker({
    probe: async () => { calls++; return { unit: '积分', remaining } },
    now: () => clock,
    ttlMs: 5000,
  })
  await tracker.read('workbuddy')
  remaining = 90
  clock += 1000 // 1 秒后：还在窗口内
  const reused = await tracker.read('workbuddy')
  assert.equal(calls, 1, '窗口内不该再打上游')
  assert.equal(reused.stale, true)
  assert.equal(reused.delta, null)
  assert.equal(reused.remaining, 100)

  clock += 5000 // 越过窗口
  const fresh = await tracker.read('workbuddy')
  assert.equal(calls, 2)
  assert.equal(fresh.stale, undefined)
  assert.equal(fresh.delta, 10)
})

test('tracker：查不到余额时如实说 unavailable；有旧快照就沿用旧值', async () => {
  let value = null
  const tracker = createQuotaTracker({ probe: async () => value, ttlMs: 0 })
  assert.deepEqual(await tracker.read('codex'), { ok: false, reason: 'unavailable' })

  value = { unit: '%', remaining: 60 }
  await tracker.read('sub:abc')
  value = null
  const kept = await tracker.read('sub:abc')
  assert.equal(kept.ok, true)
  assert.equal(kept.remaining, 60)
  assert.equal(kept.stale, true)
})

test('tracker：probe 抛错不算崩，按查不到处理', async () => {
  const tracker = createQuotaTracker({ probe: async () => { throw new Error('boom') }, ttlMs: 0 })
  assert.deepEqual(await tracker.read('workbuddy'), { ok: false, reason: 'unavailable' })
})

test('tracker：同一 provider 的并发读只打一次上游', async () => {
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const tracker = createQuotaTracker({
    probe: async () => { calls++; await gate; return { unit: '积分', remaining: 50 } },
    ttlMs: 0,
  })
  const a = tracker.read('workbuddy')
  const b = tracker.read('workbuddy')
  release()
  const [first, second] = await Promise.all([a, b])
  assert.equal(calls, 1)
  assert.equal(first.remaining, 50)
  assert.equal(second.remaining, 50)
})

test('tracker：空 provider 直接拒绝', async () => {
  const tracker = createQuotaTracker({ probe: async () => null })
  assert.deepEqual(await tracker.read(''), { ok: false, reason: 'unknown-provider' })
  assert.deepEqual(await tracker.read(undefined), { ok: false, reason: 'unknown-provider' })
})

test('tracker：reset 清掉快照，之后重新当第一次', async () => {
  let remaining = 100
  const tracker = createQuotaTracker({ probe: async () => ({ unit: '积分', remaining }), ttlMs: 0 })
  await tracker.read('workbuddy')
  remaining = 80
  assert.equal((await tracker.read('workbuddy')).delta, 20)
  tracker.reset()
  const afterReset = await tracker.read('workbuddy')
  assert.equal(afterReset.delta, null, '换号后不能拿着旧账号的余额算差')
  assert.equal(afterReset.remaining, 80)
})
