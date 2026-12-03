import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectUsage } from '../lib/usage.js'
import { writeSubscriptions } from '../lib/subscription-store.js'

function fakeFetch(handlers) {
  return async (url, init) => {
    const key = Object.keys(handlers).find((k) => String(url).includes(k))
    if (!key) throw new Error(`unexpected url ${url}`)
    return handlers[key](url, init)
  }
}

test('collectUsage：Claude 可用时返回真实数字（官方 CLI 凭据）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'usage-ok-'))
  try {
    const fetchImpl = fakeFetch({
      'api/oauth/usage': async (_u, init) => {
        assert.ok(String(init.headers.Authorization).startsWith('Bearer '))
        assert.ok(!String(init.headers.Authorization).includes('undefined'))
        return { ok: true, json: async () => ({ five_hour: { utilization: 0.42, resets_at: '2030-01-01T00:00:00Z' }, seven_day: { utilization: 0.6 }, extra_usage: { is_enabled: true, utilization: 0.1 } }) }
      },
    })
    // Claude 凭据：写到 home/.claude/.credentials.json
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'CTOK', subscriptionType: 'max' } }))

    const out = await collectUsage({ home, fetchImpl })
    assert.equal(out.ok, true)
    assert.equal(out.availableCount, 1)
    const c = out.providers.find((p) => p.id === 'claude')
    assert.equal(c.status, 'ok')
    assert.equal(c.items.find((i) => i.label === '5 小时窗口').value, 42)
    assert.equal(c.items.find((i) => i.label === '7 天额度').value, 60)
    assert.equal(c.account, 'max')
    // 不回显任何 token
    assert.ok(!JSON.stringify(out).includes('CTOK'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('collectUsage：一键登录导入的 Claude 订阅账号也能查额度', async () => {
  const home = mkdtempSync(join(tmpdir(), 'usage-imported-'))
  try {
    // 没有官方 CLI 凭据文件，只有插件订阅账号里 OAuth 登录导入的凭据
    writeSubscriptions([{
      id: 'sub-1',
      provider: 'claude',
      label: 'Claude Pro / Max',
      credentials: { provider: 'claude', accessToken: 'IMP-TOK', refreshToken: 'r', expiresAt: null, plan: 'pro', project: null },
      fingerprint: 'claude:x',
      models: [],
      enabled: true,
      createdAt: new Date().toISOString(),
    }], home)
    const fetchImpl = fakeFetch({
      'api/oauth/usage': async (_u, init) => {
        assert.ok(String(init.headers.Authorization).includes('IMP-TOK'))
        return { ok: true, json: async () => ({ five_hour: { utilization: 0.1 } }) }
      },
    })
    const out = await collectUsage({ home, fetchImpl })
    const c = out.providers.find((p) => p.id === 'claude')
    assert.equal(c.status, 'ok')
    assert.equal(c.items.find((i) => i.label === '5 小时窗口').value, 10)
    assert.ok(!JSON.stringify(out).includes('IMP-TOK'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('collectUsage：未登录标注 not_logged_in，无接口的标注 unavailable', async () => {
  const home = mkdtempSync(join(tmpdir(), 'usage-empty-'))
  try {
    const out = await collectUsage({ home })
    assert.equal(out.ok, true)
    assert.equal(out.availableCount, 0)
    const c = out.providers.find((p) => p.id === 'claude')
    assert.equal(c.status, 'not_logged_in')
    // workbuddy 的积分已移到设置页平台卡片（lib/credits.js），不再出现在这里
    for (const id of ['codex', 'gemini']) {
      assert.equal(out.providers.find((p) => p.id === id).status, 'unavailable')
    }
    assert.ok(!JSON.stringify(out).includes('token'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('collectUsage：官方接口报错时如实返回 error', async () => {
  const home = mkdtempSync(join(tmpdir(), 'usage-err-'))
  try {
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'CTOK', subscriptionType: 'pro' } }))
    const fetchImpl = fakeFetch({
      'api/oauth/usage': async () => ({ ok: false, status: 401 }),
    })
    const out = await collectUsage({ home, fetchImpl })
    const c = out.providers.find((p) => p.id === 'claude')
    assert.equal(c.status, 'error')
    assert.match(c.reason, /401/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
