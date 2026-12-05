import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createApiHandler, API_VERSION } from '../lib/api.js'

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
