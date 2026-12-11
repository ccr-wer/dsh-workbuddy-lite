import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLAUDE_CATALOG,
  isPlanRejection,
  normalizePlan,
  planLabelOf,
  prettyClaudeName,
  probeClaudeAccount,
  tierOf,
  usableModels,
} from '../lib/claude-models.js'
import { DEFAULT_MODELS, SubscriptionAdapter, accountModels } from '../lib/subscription-adapter.js'

/** 假的上游：返回指定型号的 /v1/models 响应。 */
function fakeFetch(ids, { status = 200, body } = {}) {
  const calls = []
  const impl = async (url) => {
    calls.push(String(url))
    if (status !== 200) {
      return { ok: false, status, text: async () => JSON.stringify(body ?? { error: 'nope' }) }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: ids.map((id) => ({ id, display_name: prettyClaudeName(id) })) }),
    }
  }
  impl.calls = calls
  return impl
}

test('套餐值归一：free / pro / max，认不出的返回 null', () => {
  assert.equal(normalizePlan('free'), 'free')
  assert.equal(normalizePlan('Free'), 'free')
  assert.equal(normalizePlan('pro'), 'pro')
  assert.equal(normalizePlan('max'), 'max')
  assert.equal(normalizePlan('max_5x'), 'max')
  assert.equal(normalizePlan('team'), 'pro')
  assert.equal(normalizePlan(''), null)
  assert.equal(normalizePlan(undefined), null)
  assert.equal(planLabelOf('free'), 'Free')
  assert.equal(planLabelOf(null), null)
})

test('型号档位：Sonnet/Haiku 免费，Opus 要 Pro，Fable 要 Max', () => {
  assert.equal(tierOf('claude-sonnet-5-5'), 'free')
  assert.equal(tierOf('claude-haiku-5-5'), 'free')
  assert.equal(tierOf('claude-opus-5-5'), 'pro')
  assert.equal(tierOf('claude-fable-5-2'), 'max')
  // 目录里没有的新型号按名字兜底
  assert.equal(tierOf('claude-opus-9-9'), 'pro')
  assert.equal(tierOf('claude-sonnet-9-9'), 'free')
})

test('型号显示名：短 id、带日期快照、陌生型号都能读', () => {
  assert.equal(prettyClaudeName('claude-sonnet-5-5'), 'Sonnet 5.5')
  assert.equal(prettyClaudeName('claude-sonnet-5-5-20260101'), 'Sonnet 5.5')
  assert.equal(prettyClaudeName('claude-opus-4-8'), 'Opus 4.8')
  assert.equal(prettyClaudeName('claude-haiku-9-1'), 'Haiku 9.1')
})

test('低档套餐探测：只放它真能用的型号，高档型号标成锁定', async () => {
  const fetchImpl = fakeFetch(['claude-sonnet-5-5', 'claude-haiku-5-5'])
  const out = await probeClaudeAccount({ accessToken: 'tok', plan: 'free' }, { fetchImpl })
  assert.equal(out.source, 'api')
  assert.equal(out.plan, 'free')
  assert.equal(out.planLabel, 'Free')

  const usable = usableModels(out.models)
  assert.deepEqual(usable.map((m) => m.id).sort(), ['claude-haiku-5-5', 'claude-sonnet-5-5'])

  const locked = out.models.filter((m) => m.locked)
  assert.ok(locked.some((m) => m.id === 'claude-opus-5-5'))
  assert.ok(locked.some((m) => m.id === 'claude-fable-5-2'))
  // 锁定的型号不能出现在可用清单里
  assert.equal(usable.some((m) => m.tier !== 'free'), false)
})

test('Pro 账号探测：Opus 可用，Fable 仍锁', async () => {
  const fetchImpl = fakeFetch(['claude-sonnet-5-5', 'claude-opus-5-5'])
  const out = await probeClaudeAccount({ accessToken: 'tok', plan: 'pro' }, { fetchImpl })
  assert.equal(out.plan, 'pro')
  assert.ok(usableModels(out.models).some((m) => m.id === 'claude-opus-5-5'))
  assert.ok(out.models.some((m) => m.id === 'claude-fable-5-2' && m.locked))
})

test('上游给了 Fable → 套餐至少是 Max（不依赖凭据里声明的档位）', async () => {
  const fetchImpl = fakeFetch(['claude-sonnet-5-5', 'claude-fable-5-2'])
  const out = await probeClaudeAccount({ accessToken: 'tok', plan: 'free' }, { fetchImpl })
  assert.equal(out.plan, 'max')
  assert.equal(out.planLabel, 'Max')
  assert.equal(out.models.some((m) => m.locked), false)
})

test('目录拉不到：退回内置目录，且不凭猜测锁型号', async () => {
  const fetchImpl = fakeFetch([], { status: 403, body: { error: 'forbidden' } })
  const out = await probeClaudeAccount({ accessToken: 'tok', plan: 'free' }, { fetchImpl })
  assert.equal(out.source, 'catalog')
  assert.equal(out.plan, 'free')
  assert.equal(out.error !== null, true)
  assert.equal(out.models.some((m) => m.locked), false)
  assert.ok(out.models.length > 0)
  assert.equal(out.models.some((m) => m.tier !== 'free'), false)

  // 认不出档位：整份目录都放出来（不凭猜测禁用），锁定标记一个都不给
  const unknown = await probeClaudeAccount({ accessToken: 'tok' }, { fetchImpl })
  assert.equal(unknown.plan, null)
  assert.equal(unknown.planLabel, null)
  assert.equal(unknown.models.length, CLAUDE_CATALOG.length)
  assert.equal(unknown.models.some((m) => m.locked), false)
})

test('没有令牌也能给出兜底目录（不抛）', async () => {
  const out = await probeClaudeAccount({}, { fetchImpl: fakeFetch([], { status: 401 }) })
  assert.equal(out.source, 'catalog')
  assert.ok(out.models.length > 0)
})

test('套餐拒绝识别：只有 plan/upgrade 类提示才算，429 额度不算', () => {
  assert.equal(isPlanRejection(403, 'Your plan does not have access to this model'), true)
  assert.equal(isPlanRejection(400, 'model not available for your subscription'), true)
  assert.equal(isPlanRejection(429, 'rate limit'), false)
  assert.equal(isPlanRejection(500, 'plan error'), false)
  assert.equal(isPlanRejection(403, 'invalid api key'), false)
})

test('Claude 默认兜底清单：Sonnet + Opus，探测前也不至于只剩基础型号', () => {
  assert.ok(DEFAULT_MODELS.claude.includes('claude-sonnet-5-5'))
  assert.ok(DEFAULT_MODELS.claude.includes('claude-opus-5-5'))
  // 兜底清单里的型号都必须在内置目录里（否则显示名和档位都对不上）
  const known = new Set(CLAUDE_CATALOG.map((m) => m.id))
  assert.ok(DEFAULT_MODELS.claude.every((id) => known.has(id)))
  assert.ok(CLAUDE_CATALOG.some((m) => m.tier === 'max'))
})

test('accountModels 兼容旧账号的纯 id 数组', () => {
  const legacy = accountModels({ provider: 'claude', models: ['claude-sonnet-4-6'] })
  assert.deepEqual(legacy.map((m) => m.id), ['claude-sonnet-4-6'])
  assert.equal(legacy[0].name, 'Sonnet 4.6')
  assert.equal(legacy[0].locked, false)

  const codex = accountModels({ provider: 'codex', models: ['gpt-5'] })
  assert.equal(codex[0].name, 'gpt-5')
})

test('adapter.listModels 不放锁定型号，名字用展示名', async () => {
  const account = {
    id: 'a', provider: 'claude', label: 'Claude', enabled: true,
    modelList: [
      { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', tier: 'free', locked: false },
      { id: 'claude-opus-5-5', name: 'Opus 5.5', tier: 'pro', locked: true },
    ],
  }
  const adapter = new SubscriptionAdapter({ getAccounts: () => [account], saveAccounts() {} })
  const models = await adapter.listModels('sub:a')
  assert.deepEqual(models.map((m) => m.id), ['claude-sonnet-5-5'])
  assert.equal(models[0].name, 'Sonnet 5.5')

  const resolved = await adapter.resolveModel('sub:a', 'claude-opus-5-5')
  assert.equal(resolved.name, 'Opus 5.5')
  // 订阅通道按 provider 给真实窗口，不再一律 131072。
  assert.equal(resolved.context.contextWindow, 200000)
})

test('目录外新型号排在可用列表最前，字段干净', async () => {
  const fetchImpl = fakeFetch(['claude-sonnet-5-5', 'claude-mythic-6-preview', 'claude-sonnet-5-8'])
  const out = await probeClaudeAccount({ accessToken: 'tok', plan: 'pro' }, { fetchImpl })
  const usable = usableModels(out.models)

  assert.deepEqual(usable.map((m) => m.id), ['claude-mythic-6-preview', 'claude-sonnet-5-8', 'claude-sonnet-5-5'])
  for (const m of usable) assert.equal(m.canary, undefined)
})
