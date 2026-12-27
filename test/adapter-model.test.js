import assert from 'node:assert/strict'
import test from 'node:test'
import { WorkBuddyAdapter } from '../lib/adapter.js'
import { clearModelCache } from '../lib/catalog.js'

/** 造一个只认 token 的假 auth（adapter 只需要 accessToken() 和 state）。 */
function fakeAuth() {
  return { state: { uid: 'u1' }, accessToken: async () => 'tok', refresh: async () => 'tok' }
}

test('resolveModel：模型被移出 CLI 白名单后仍用全量目录的真实窗口，不退回 131072/32768', async () => {
  clearModelCache()
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    code: 0,
    data: {
      models: [
        { id: 'in-cli', maxInputTokens: 200000, maxOutputTokens: 16000 },
        {
          id: 'kimi-k3.2-flash-paid',
          name: 'Kimi-K3.2-Flash',
          credits: 'x0.10',
          maxInputTokens: 1000000,
          maxOutputTokens: 128000,
          reasoning: { effort: 'high', supportedEfforts: ['low', 'high'] },
        },
      ],
      agents: [{ name: 'cli', models: ['in-cli'] }],
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const adapter = new WorkBuddyAdapter({
      provider: 'workbuddy-global', displayName: 'WorkBuddy AI', realm: 'global', auth: fakeAuth(),
      logger: { warn() {} },
    })
    const listed = await adapter.listModels('workbuddy-global')
    assert.deepEqual(listed.map((m) => m.id), ['in-cli'])
    const resolved = await adapter.resolveModel('workbuddy-global', 'kimi-k3.2-flash-paid')
    assert.equal(resolved.name, 'Kimi-K3.2-Flash')
    assert.equal(resolved.context.contextWindow, 1000000)
    assert.equal(resolved.defaultMaxTokens, 128000)
    assert.equal(resolved.badge.text, '0.1x')
    assert.deepEqual(resolved.reasoning.efforts.map((e) => e.id), ['low', 'high'])
  } finally {
    globalThis.fetch = original
    clearModelCache()
  }
})

test('resolveModel：目录里完全没有的模型仍退回保守默认值', async () => {
  clearModelCache()
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    code: 0,
    data: { models: [{ id: 'other', maxInputTokens: 200000, maxOutputTokens: 16000 }], agents: [{ name: 'cli', models: ['other'] }] },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const adapter = new WorkBuddyAdapter({
      provider: 'workbuddy-global', displayName: 'WorkBuddy AI', realm: 'global', auth: fakeAuth(),
      logger: { warn() {} },
    })
    const resolved = await adapter.resolveModel('workbuddy-global', 'ghost-model')
    assert.equal(resolved.name, 'ghost-model')
    assert.equal(resolved.context.contextWindow, 131072)
    assert.equal(resolved.defaultMaxTokens, 32768)
    assert.equal(resolved.badge, undefined)
  } finally {
    globalThis.fetch = original
    clearModelCache()
  }
})
