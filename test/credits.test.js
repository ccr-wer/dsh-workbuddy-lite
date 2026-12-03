import assert from 'node:assert/strict'
import test from 'node:test'
import { balanceOf, claimDaily, parseSummary, compact } from '../lib/credits.js'
import { WorkBuddyAuth } from '../lib/auth.js'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 造一个已登录的 auth（凭据写在临时 home，不联网）。 */
function loggedInAuth(home) {
  mkdirSync(home, { recursive: true })
  const file = join(home, 'workbuddy-auth.json')
  writeFileSync(file, JSON.stringify({
    realm: 'cn',
    accessToken: 'AT',
    refreshToken: 'RT',
    domain: 'www.codebuddy.cn',
    expiresAt: Date.now() + 86400_000,
    uid: 'u-123',
    nickname: '测试用户',
    enterpriseId: '',
  }))
  return new WorkBuddyAuth({ realm: 'cn', tokenFile: file })
}

/** 计费接口的 mock fetch：按 path 分发，断言请求头形状。 */
function meterFetch(paths, { checkHeaders = true } = {}) {
  let seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init })
    const path = String(url).replace(/^https:\/\/[^/]+/, '')
    const handler = paths[path]
    if (!handler) throw new Error(`unexpected meter path ${path}`)
    if (checkHeaders) {
      assert.equal(init.method, 'POST')
      assert.equal(init.headers['X-User-Id'], 'u-123')
      assert.equal(init.headers['X-Domain'], 'www.codebuddy.cn')
      assert.equal(init.headers['X-Product'], 'SaaS')
      assert.equal(init.headers['X-IDE-Type'], 'WorkBuddy')
      assert.equal(init.headers.Authorization, 'Bearer AT')
    }
    const body = handler
    return { ok: true, text: async () => JSON.stringify({ code: 0, data: body }) }
  }
  fetchImpl.seen = seen
  return fetchImpl
}

test('parseSummary：CreditGroups 区分套餐内/加赠，Packages 无总额算资源包', () => {
  const out = parseSummary({
    IsPaidUser: true,
    CreditGroups: [
      { Kind: 'plan_base', CycleTotalCapacity: '500', CycleUsedCapacity: '100' },
      { Kind: 'extra', CycleTotalCapacity: '50.5', CycleUsedCapacity: '0.5' },
    ],
    Packages: [{ PackageCode: 'x', CycleRemainCapacity: '100' }],
  })
  assert.equal(out.plan, 'Pro')
  assert.deepEqual(out.credits, { used: 100.5, total: 550.5, left: 450 })
  assert.deepEqual(out.prepaid, { left: 100, count: 1 })
  assert.equal(out.display, '450 + 100')
  assert.equal(out.leftTotal, 550)
})

test('parseSummary：空数据不炸，展示 0', () => {
  const out = parseSummary({})
  assert.equal(out.plan, 'Free')
  assert.equal(out.display, '0')
})

test('compact：整数原样，小数去尾零', () => {
  assert.equal(compact(100), '100')
  assert.equal(compact(1.5), '1.5')
  assert.equal(compact(2.0), '2')
})

test('balanceOf：走计费端点、带全指纹头、解析真实返回', async () => {
  const home = mkdtempSync(join(tmpdir(), 'credits-ok-'))
  try {
    const auth = loggedInAuth(home)
    const fetchImpl = meterFetch({
      '/billing/meter/get-user-resource-summary': {
        IsPaidUser: false,
        CreditGroups: [{ Kind: 'plan_base', CycleTotalCapacity: '160', CycleUsedCapacity: '40' }],
        Packages: [],
      },
    })
    const balance = await balanceOf(auth, fetchImpl)
    assert.equal(balance.credits.total, 160)
    assert.equal(balance.credits.left, 120)
    assert.equal(balance.display, '120')
    // 计费端点是 chatBase（copilot.tencent.com），不带 /v2 前缀
    assert.ok(fetchImpl.seen[0].url.startsWith('https://copilot.tencent.com/billing/meter/'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('balanceOf：未登录直接报错，不发请求', async () => {
  const home = mkdtempSync(join(tmpdir(), 'credits-nologin-'))
  try {
    const auth = new WorkBuddyAuth({ realm: 'cn', tokenFile: join(home, 'none.json') })
    await assert.rejects(() => balanceOf(auth, async () => { throw new Error('should not fetch') }), /还没有登录/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('claimDaily：全链路 —— 状态可领 → 领取成功带 credit/streak', async () => {
  const home = mkdtempSync(join(tmpdir(), 'credits-claim-'))
  try {
    const auth = loggedInAuth(home)
    const fetchImpl = meterFetch({
      '/v2/billing/meter/checkin-activity-status': { active: true, today_checked_in: false },
      '/v2/billing/meter/daily-checkin': { credit: 100, streak_days: 3 },
    })
    const out = await claimDaily(auth, { fetchImpl })
    assert.deepEqual(out, { outcome: 'claimed', credit: 100, streak: 3 })
    // 两个路径都被请求过，顺序正确
    assert.deepEqual(fetchImpl.seen.map((s) => s.url.replace(/^https:\/\/[^/]+/, '')), [
      '/v2/billing/meter/checkin-activity-status',
      '/v2/billing/meter/daily-checkin',
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('claimDaily：今日已领（today_checked_in）→ done', async () => {
  const home = mkdtempSync(join(tmpdir(), 'credits-done-'))
  try {
    const auth = loggedInAuth(home)
    const fetchImpl = meterFetch({
      '/v2/billing/meter/checkin-activity-status': { active: true, today_checked_in: true, today_credit: 100 },
    })
    const out = await claimDaily(auth, { fetchImpl })
    assert.equal(out.outcome, 'done')
    assert.equal(out.credit, 100)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('claimDaily：无活动 → inactive；不符合条件（1002）→ ineligible；已领（1001）→ done', async () => {
  const home = mkdtempSync(join(tmpdir(), 'credits-branch-'))
  try {
    const auth = loggedInAuth(home)
    const inactive = meterFetch({ '/v2/billing/meter/checkin-activity-status': { active: false } })
    assert.equal((await claimDaily(auth, { fetchImpl: inactive })).outcome, 'inactive')

    const fail = async (url) => ({ ok: false, status: 200, text: async () => JSON.stringify({ code: 1002, msg: '今日不符合领取条件' }) })
    const ineligible = await claimDaily(auth, { fetchImpl: fail })
    assert.equal(ineligible.outcome, 'ineligible')

    const already = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 1001, msg: 'already' }) })
    assert.equal((await claimDaily(auth, { fetchImpl: already })).outcome, 'done')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('claimDaily：业务错误如实抛出（带 status/code）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'credits-err-'))
  try {
    const auth = loggedInAuth(home)
    const fail = async (url) => ({ ok: false, status: 500, text: async () => JSON.stringify({ code: 10000, msg: 'server error' }) })
    await assert.rejects(() => claimDaily(auth, { fetchImpl: fail }), (e) => e.status === 500 && e.code === 10000)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
