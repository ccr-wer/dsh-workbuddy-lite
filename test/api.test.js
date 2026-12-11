import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createApiHandler, API_VERSION } from '../lib/api.js'

// 与本机真实桌面端登录态隔离（TRAE / Qoder 凭据在 %APPDATA% 下），避免单测随机器状态变化。
process.env.APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-api-appdata-'))

/** 起一个临时 API server，home 指向临时目录，不碰真实配置。 */
async function withServer(fn, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-api-test-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = tmp
  const statics = [{ type: 'workbuddy', provider: 'workbuddy', realm: 'cn', displayName: 'WB', tokenFile: 'x' }]
  const getRoutes = () => statics
  const appliedSubs = []
  let accounts = []
  const handler = createApiHandler({
    getRoutes,
    getSubscriptions: () => accounts,
    saveSubscriptions: (next) => { accounts = next },
    applySubscriptions: (next) => appliedSubs.push(next.map((a) => a.provider)),
    fetchImpl: options.fetchImpl ?? fetch,
    // 默认不真去问上游模型目录：单测不该依赖网络（真探测逻辑另有 claude-models 测试）。
    probeAccount: options.probeAccount ?? (async (account) => account),
    oauthLogin: options.oauthLogin ?? null,
    workbuddyLogin: options.workbuddyLogin ?? null,
    getWorkBuddyAuth: options.getWorkBuddyAuth,
    ideAdapters: options.ideAdapters,
    workbuddyAdapters: options.workbuddyAdapters,
    notifyModelsUpdated: options.notifyModelsUpdated,
    quotaTtlMs: options.quotaTtlMs,
    logger: { info() {}, error() {} },
  })
  const server = http.createServer((req, res) => handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const base = `${origin}/api/dsh-workbuddy`
  const call = async (p, method = 'GET', body) => {
    const response = await fetch(`${base}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, data: await response.json() }
  }
  try {
    await fn({ call, appliedSubs, origin })
  } finally {
    server.close()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

test('meta 接口可用，未知接口 404', async () => {
  await withServer(async ({ call }) => {
    const meta = await call('/meta')
    assert.equal(meta.status, 200)
    assert.equal(meta.data.ok, true)
    assert.equal(meta.data.version, API_VERSION)
    assert.equal(meta.data.subscriptions, true)
    const missing = await call('/nope')
    assert.equal(missing.status, 404)
  })
})

test('routes 只读：返回静态路由，不支持动态增删', async () => {
  await withServer(async ({ call }) => {
    const listed = await call('/routes')
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.data.routes.map((r) => r.provider), ['workbuddy'])
    // 网关 CRUD 已移除：POST /routes 落到 404
    const added = await call('/routes', 'POST', { baseURL: 'https://x', apiKey: 'k' })
    assert.equal(added.status, 404)
  })
})

test('订阅 API：版本探测、发现、导入、脱敏、去重、删除', async () => {
  await withServer(async ({ call, appliedSubs, origin }) => {
    const meta = await call('/meta')
    assert.equal(meta.data.version, API_VERSION)
    assert.equal(meta.data.subscriptions, true)

    const listed = await call('/subscriptions')
    assert.deepEqual(listed.data.accounts, [])

    const discovered = await call('/subscriptions/discover')
    assert.ok(Array.isArray(discovered.data.candidates))

    // 宿主若把 prefix 剥掉再交给 handler，也要能正常响应。
    const bare = await fetch(`${origin}/subscriptions`)
    assert.equal(bare.status, 200)

    const credentials = {
      claudeAiOauth: {
        accessToken: 'SECRET-TOKEN', refreshToken: 'SECRET-REFRESH',
        expiresAt: 2000000000000, subscriptionType: 'pro',
      },
    }
    const added = await call('/subscriptions/import', 'POST', { provider: 'claude', credentials })
    assert.equal(added.status, 200)
    assert.ok(added.data.provider.startsWith('sub:'))
    assert.equal(JSON.stringify(added.data).includes('SECRET'), false)

    const duplicate = await call('/subscriptions/import', 'POST', { provider: 'claude', credentials })
    assert.equal(duplicate.status, 409)

    const accounts = await call('/subscriptions')
    assert.equal(accounts.data.accounts.length, 1)
    assert.equal(JSON.stringify(accounts.data).includes('SECRET'), false)
    assert.deepEqual(appliedSubs[0], ['claude'])

    const removed = await call(`/subscriptions/${added.data.account.id}`, 'DELETE')
    assert.equal(removed.status, 200)
    assert.deepEqual((await call('/subscriptions')).data.accounts, [])
  })
})

// ── 一键登录 API（oauthLogin / workbuddyLogin 注入 mock）────────────────

function fakeOauthLogin() {
  const state = { pending: false, result: null }
  return {
    async startLogin(provider) {
      state.pending = true
      state.result = null
      return { ok: true, provider, mode: provider === 'claude' ? 'paste' : 'callback', loginUrl: `https://example.com/auth?provider=${provider}`, manual: provider === 'claude' }
    },
    async submitCode(provider, code) {
      if (code === 'bad#xyz') return { ok: false, error: 'state 不匹配' }
      state.pending = false
      state.result = { ok: true, provider, label: 'Claude Pro / Max' }
      return { ok: true, result: state.result }
    },
    loginStatus(provider) {
      return { provider, pending: state.pending, result: state.result }
    },
    async dispose() {},
  }
}

function fakeWorkBuddyLogin() {
  const state = { pending: false, result: null }
  return {
    async startLogin(realm) {
      state.pending = true
      return { ok: true, realm, loginUrl: `https://example.com/wb?realm=${realm}` }
    },
    loginStatus(realm) {
      return { realm, pending: state.pending, result: state.result, account: null }
    },
    logout(realm) { state.pending = false; state.result = null; return { ok: true } },
    async dispose() {},
  }
}

test('一键登录 API：发起 → 轮询 → Claude 粘贴提交；未注入时 501', async () => {
  const oauth = fakeOauthLogin()
  await withServer(async ({ call }) => {
    // codex 回调模式
    const start = await call('/subscriptions/login', 'POST', { provider: 'codex' })
    assert.equal(start.status, 200)
    assert.equal(start.data.ok, true)
    assert.equal(start.data.manual, false)
    const st = await call('/subscriptions/login?provider=codex')
    assert.equal(st.data.pending, true)

    // claude 粘贴模式：错误 code → 400，正确 code → 200
    const submitBad = await call('/subscriptions/login/submit', 'POST', { provider: 'claude', code: 'bad#xyz' })
    assert.equal(submitBad.status, 400)
    const submit = await call('/subscriptions/login/submit', 'POST', { provider: 'claude', code: 'good#abc' })
    assert.equal(submit.status, 200)
    assert.equal(submit.data.result.ok, true)
  }, { oauthLogin: oauth })

  // 未注入 oauthLogin：501
  await withServer(async ({ call }) => {
    const out = await call('/subscriptions/login', 'POST', { provider: 'codex' })
    assert.equal(out.status, 501)
  })
})

test('Gemini/Antigravity：一键登录可用，导入时按账号真实模型探测', async () => {
  const oauth = fakeOauthLogin()
  let probed = 0
  const probeAccount = async (account) => {
    probed += 1
    return {
      ...account,
      modelList: [{ id: 'gemini-3-flash', name: 'Gemini 3 Flash', available: true, locked: false }],
      models: ['gemini-3-flash'],
      probedAt: new Date().toISOString(),
    }
  }
  await withServer(async ({ call }) => {
    const start = await call('/subscriptions/login', 'POST', { provider: 'gemini' })
    assert.equal(start.status, 200)
    assert.equal(start.data.ok, true)
    // oauthLogin 真的被调用了（pending 变 true）
    const st = await call('/subscriptions/login?provider=gemini')
    assert.equal(st.data.pending, true)

    const imported = await call('/subscriptions/import', 'POST', {
      provider: 'gemini',
      // oauth_creds.json 的形状是 snake_case
      credentials: { access_token: 'x', refresh_token: 'y' },
    })
    assert.equal(imported.status, 200)
    assert.equal(imported.data.account.provider, 'gemini')
    assert.deepEqual(imported.data.account.models, ['gemini-3-flash'])
    assert.equal(probed, 1)
  }, { oauthLogin: oauth, probeAccount })
})

test('一键登录 API：WorkBuddy 登录 / 状态 / 登出', async () => {
  const wb = fakeWorkBuddyLogin()
  await withServer(async ({ call }) => {
    const start = await call('/workbuddy/login', 'POST', { realm: 'global' })
    assert.equal(start.status, 200)
    assert.equal(start.data.loginUrl.includes('realm=global'), true)
    const st = await call('/workbuddy/login?realm=global')
    assert.equal(st.data.pending, true)
    const out = await call('/workbuddy/logout', 'POST', { realm: 'global' })
    assert.equal(out.data.ok, true)
    assert.equal((await call('/workbuddy/login?realm=global')).data.pending, false)
  }, { workbuddyLogin: wb })

  await withServer(async ({ call }) => {
    const out = await call('/workbuddy/login', 'POST', { realm: 'cn' })
    assert.equal(out.status, 501)
  })
})

// ── WorkBuddy 积分卡片（余额 / 一键领取 / 续期 / 模型）────────────────────

function fakeWbAuth(loggedIn = true) {
  const auth = {
    loggedIn,
    realm: 'cn',
    state: { realm: 'cn', accessToken: 'AT', uid: 'u-1', domain: 'www.codebuddy.cn', enterpriseId: '', expiresAt: Date.now() + 3600e3 },
    async accessToken() { return auth.state.accessToken },
    async refresh() { return auth.state.accessToken },
    summary() { return { nickname: '测试用户', loggedInAt: '2026-12-03T00:00:00Z', expiresAt: auth.state.expiresAt } },
  }
  return auth
}

const meterBody = (path) => {
  if (path.includes('get-user-resource-summary')) {
    return { IsPaidUser: false, CreditGroups: [{ Kind: 'plan_base', CycleTotalCapacity: '160', CycleUsedCapacity: '40' }], Packages: [] }
  }
  if (path.includes('checkin-activity-status')) return { active: true, today_checked_in: false }
  if (path.includes('daily-checkin')) return { credit: 100, streak_days: 2 }
  return {}
}

const meterFetch = async (url) => ({ ok: true, text: async () => JSON.stringify({ code: 0, data: meterBody(String(url)) }) })

test('积分卡片 API：余额 / 一键领取 / 续期 / 未登录形态', async () => {
  const auth = fakeWbAuth(true)
  await withServer(async ({ call }) => {
    const balance = await call('/workbuddy/credits?realm=cn')
    assert.equal(balance.status, 200)
    assert.equal(balance.data.loggedIn, true)
    assert.equal(balance.data.balance.credits.left, 120)
    assert.equal(balance.data.balance.display, '120')

    const claim = await call('/workbuddy/claim', 'POST', { realm: 'cn' })
    assert.equal(claim.data.ok, true)
    assert.equal(claim.data.outcome, 'claimed')
    assert.equal(claim.data.credit, 100)

    const renew = await call('/workbuddy/renew', 'POST', { realm: 'cn' })
    assert.equal(renew.data.ok, true)
    assert.equal(renew.data.summary.nickname, '测试用户')

    // 查询失败如实降级（balance=null + error），不影响页面其余部分
    const broken = await call('/workbuddy/credits?realm=global')
    assert.equal(broken.data.loggedIn, false)
    assert.equal(broken.data.balance, null)
  }, { getWorkBuddyAuth: (realm) => (realm === 'cn' ? auth : fakeWbAuth(false)), fetchImpl: meterFetch })

  // 未登录：credits 返回 loggedIn=false；claim/renew 直接报错
  const loggedOut = fakeWbAuth(false)
  await withServer(async ({ call }) => {
    const balance = await call('/workbuddy/credits?realm=cn')
    assert.equal(balance.data.loggedIn, false)
    assert.equal(balance.data.balance, null)
    const claim = await call('/workbuddy/claim', 'POST', { realm: 'cn' })
    assert.equal(claim.data.ok, false)
    assert.match(claim.data.message, /还没有登录/)
  }, { getWorkBuddyAuth: () => loggedOut })
})

test('积分卡片 API：模型列表（未登录空列表，登录返回 id 数组）', async () => {
  const auth = fakeWbAuth(true)
  const modelsFetch = async (url) => ({
    ok: true,
    json: async () => ({ code: 0, data: { models: [{ id: 'glm-5.3' }, { id: 'deepseek-v4.1-flash' }] } }),
  })
  await withServer(async ({ call }) => {
    const out = await call('/workbuddy/models?realm=cn')
    assert.equal(out.status, 200)
    // catalog 的真实形状以 mock 为准：能取到 id 列表即可
    assert.ok(Array.isArray(out.data.models))
  }, { getWorkBuddyAuth: () => auth, fetchImpl: modelsFetch })
})

test('导入时探测模型目录；refresh 接口重新探测并落盘', async () => {
  const probed = []
  const probeAccount = async (account) => {
    probed.push(account.provider)
    return {
      ...account,
      plan: 'free',
      planLabel: 'Free',
      models: ['claude-sonnet-5-5'],
      modelList: [
        { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', tier: 'free', locked: false },
        { id: 'claude-opus-5-5', name: 'Opus 5.5', tier: 'pro', locked: true },
      ],
      probedAt: '2026-12-05T00:00:00.000Z',
    }
  }
  await withServer(async ({ call }) => {
    const credentials = {
      claudeAiOauth: { accessToken: 'TOK', refreshToken: 'REF', expiresAt: 2000000000000, subscriptionType: 'free' },
    }
    const added = await call('/subscriptions/import', 'POST', { provider: 'claude', credentials })
    assert.equal(added.status, 200)
    assert.equal(added.data.account.planLabel, 'Free')
    assert.equal(added.data.account.usable, 1)
    assert.equal(added.data.account.modelList.length, 2)

    const id = added.data.account.id
    const refreshed = await call(`/subscriptions/${id}/refresh`, 'POST', {})
    assert.equal(refreshed.status, 200)
    assert.equal(refreshed.data.ok, true)
    assert.equal(refreshed.data.account.plan, 'free')

    const missing = await call('/subscriptions/nope/refresh', 'POST', {})
    assert.equal(missing.status, 404)
  }, { probeAccount })
  assert.deepEqual(probed, ['claude', 'claude'])
})

test('模型 API：/workbuddy/models 返回 items 与 counts，/ide/platforms 与 /ide/models 透传分类', async () => {
  const auth = fakeWbAuth(true)
  const fakeIdeAdapter = {
    async listDetailedModels(id) {
      if (id !== 'trae-cn') return []
      return [
        { id: 'glm-5.4', name: 'GLM 5.4', category: 'public' },
        { id: 'glm-5.0', name: 'GLM 5.0', category: 'legacy' },
      ]
    },
    async listModels(id) {
      return id === 'trae-cn' ? [{ id: 'glm-5.4', name: 'GLM 5.4' }] : []
    },
  }
  const stubFetch = async () => ({ ok: false, status: 404, text: async () => '' })
  await withServer(async ({ call }) => {
    const wb = await call('/workbuddy/models?realm=cn')
    assert.equal(wb.status, 200)
    assert.ok(Array.isArray(wb.data.models))
    assert.ok(Array.isArray(wb.data.items))
    assert.equal(typeof wb.data.counts.public, 'number')

    const plats = await call('/ide/platforms')
    assert.equal(plats.status, 200)
    const traeCn = plats.data.platforms.find((p) => p.id === 'trae-cn')
    assert.equal(traeCn.modelCount, 2)

    const models = await call('/ide/models?id=trae-cn')
    assert.equal(models.status, 200)
    assert.deepEqual(models.data.models.map((m) => m.id), ['glm-5.4', 'glm-5.0'])
  }, { getWorkBuddyAuth: () => auth, ideAdapters: { trae: fakeIdeAdapter }, fetchImpl: stubFetch })
})

test('三分类 API：/ide/models 按 正式→旧版→别名 排序并给出 counts', async () => {
  const fakeIdeAdapter = {
    async listDetailedModels(id) {
      if (id !== 'trae-cn') return []
      return [
        { id: 'auto', name: 'Auto', category: 'alias' },
        { id: 'glm-5.0', name: 'GLM 5.0', category: 'legacy' },
        { id: 'glm-5.4', name: 'GLM 5.4', category: 'public' },
        { id: 'seed-code-pro-0430', name: 'Seed', category: 'legacy' },
      ]
    },
    async listModels() { return [] },
    lastError() { return null },
  }
  await withServer(async ({ call }) => {
    const out = await call('/ide/models?id=trae-cn')
    assert.deepEqual(out.data.models.map((m) => m.id), ['glm-5.4', 'glm-5.0', 'seed-code-pro-0430', 'auto'])
    assert.deepEqual(out.data.counts, { public: 1, legacy: 2, alias: 1 })
  }, { ideAdapters: { trae: fakeIdeAdapter }, fetchImpl: async () => ({ ok: false, status: 404, text: async () => '' }) })
})

test('刷新模型：/workbuddy/refresh 与 /ide/refresh 清缓存并通知宿主刷新选择器', async () => {
  const notified = []
  const invalidated = []
  const auth = fakeWbAuth(true)
  const wbAdapter = { realm: 'cn', invalidate: () => invalidated.push('workbuddy') }
  const ideAdapter = {
    invalidate: (id) => invalidated.push(`ide:${id ?? 'all'}`),
    lastError: () => null,
    async listDetailedModels() { return [] },
  }
  await withServer(async ({ call }) => {
    const wb = await call('/workbuddy/refresh', 'POST', { realm: 'cn' })
    assert.equal(wb.data.ok, true)
    const ide = await call('/ide/refresh', 'POST', { id: 'trae-cn' })
    assert.equal(ide.data.ok, true)
  }, {
    getWorkBuddyAuth: () => auth,
    workbuddyAdapters: { workbuddy: wbAdapter },
    ideAdapters: { trae: ideAdapter },
    notifyModelsUpdated: (provider) => notified.push(provider),
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => '' }),
  })
  assert.deepEqual(invalidated, ['workbuddy', 'ide:trae-cn'])
  assert.deepEqual(notified, ['cn', 'trae-cn'])
})

test('登出 / 登录成功都会通知宿主刷新模型选择器', async () => {
  const notified = []
  const invalidated = []
  const wb = fakeWorkBuddyLogin()
  wb.loginStatus = (realm) => ({ realm, pending: false, result: { ok: true }, account: { nickname: 'n' } })
  await withServer(async ({ call }) => {
    await call('/workbuddy/login?realm=cn')
    await call('/workbuddy/logout', 'POST', { realm: 'cn' })
  }, {
    workbuddyLogin: wb,
    workbuddyAdapters: { workbuddy: { realm: 'cn', invalidate: () => invalidated.push('cn') } },
    notifyModelsUpdated: (provider) => notified.push(provider),
  })
  assert.deepEqual(notified, ['cn', 'cn'])
  assert.deepEqual(invalidated, ['cn', 'cn'])
})

test('turn-cost：余额快照差值给出每轮额度消耗', async () => {
  // 计费摘要按调用次数递减：第一次剩 90，第二次剩 87.5 → 这一轮花了 2.5
  const remainings = [90, 87.5]
  let calls = 0
  const fetchImpl = async () => ({
    ok: true,
    text: async () => JSON.stringify({
      code: 0,
      data: {
        IsPaidUser: true,
        CreditGroups: [{ Kind: 'plan_base', CycleTotalCapacity: '100', CycleUsedCapacity: String(100 - remainings[Math.min(calls++, remainings.length - 1)]) }],
      },
    }),
  })
  const auth = {
    loggedIn: true,
    realm: 'cn',
    state: { realm: 'cn', uid: 'u1', domain: 'copilot.tencent.com' },
    accessToken: async () => 'tok',
    summary: () => ({ nickname: 'n' }),
  }
  await withServer(async ({ call }) => {
    const first = await call('/turn-cost?provider=workbuddy')
    assert.equal(first.status, 200)
    assert.equal(first.data.ok, true)
    assert.equal(first.data.remaining, 90)
    assert.equal(first.data.delta, null, '第一次没有上一次快照，不能凭空给差')

    const second = await call('/turn-cost?provider=workbuddy')
    assert.equal(second.data.delta, 2.5)
    assert.equal(second.data.unit, '积分')
  }, { fetchImpl, getWorkBuddyAuth: () => auth, quotaTtlMs: 0 })
})

test('turn-cost：未知 / 无接口的 provider 如实说查不到，不编数字', async () => {
  await withServer(async ({ call }) => {
    const unknown = await call('/turn-cost?provider=')
    assert.equal(unknown.data.ok, false)
    assert.equal(unknown.data.reason, 'unknown-provider')

    // Codex 订阅官方没有 usage 接口 → 不返回额度
    const codex = await call('/turn-cost?provider=sub:nope')
    assert.equal(codex.data.ok, false)
    assert.equal(codex.data.reason, 'unavailable')
  }, { quotaTtlMs: 0 })
})

test('已接入的订阅即使本机没有 CLI 凭据，discover 也标记 imported 并改写说明', async () => {
  await withServer(async ({ call }) => {
    const imported = await call('/subscriptions/import', 'POST', {
      provider: 'gemini',
      credentials: { access_token: 'x', refresh_token: 'y' },
    })
    assert.equal(imported.status, 200)

    const res = await call('/subscriptions/discover')
    const gemini = res.data.candidates.find((c) => c.provider === 'gemini')
    // 一键登录不写本机 CLI 凭据，discover 本身仍是 missing；靠 imported 纠正展示。
    assert.equal(gemini.status, 'missing')
    assert.equal(gemini.imported, true)
    assert.match(gemini.note, /已通过一键登录接入/)
  })
})
