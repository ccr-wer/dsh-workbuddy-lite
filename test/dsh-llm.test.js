import assert from 'node:assert/strict'
import test from 'node:test'
import { loadDshLlm } from '../lib/dsh-llm.js'

test('dsh-llm 拿不到真实包时退到本地最小实现，不让插件在加载阶段挂掉', async () => {
  // 本仓库没有 node_modules，@deepseek-ai/dsh-llm 一定解析不到，
  // 正好等于桌面版 profile 软链断裂时的情形。
  const mod = await loadDshLlm()
  assert.equal(mod.source, 'fallback')
  assert.equal(typeof mod.LlmAdapter, 'function')
  assert.equal(typeof mod.LlmError, 'function')
  assert.equal(typeof mod.attributionHeaders, 'function')
})

test('退路 LlmAdapter 覆盖 registerAdapter 会碰到的每个方法', async () => {
  const { LlmAdapter } = await loadDshLlm()
  const adapter = new LlmAdapter()

  // registerAdapter() 在注册阶段就调这三个，缺一个就 TypeError。
  assert.deepEqual(adapter.providerInfo('wb'), { id: 'wb', name: 'wb' })
  assert.equal(adapter.providerRetryPolicy('wb'), undefined)
  assert.deepEqual(await adapter.listModels('wb'), [])
  assert.deepEqual(adapter.imageRequestTarget('wb', 'm', { width: 4, height: 8, bytes: 16 }), {
    width: 4,
    height: 8,
    maxBytes: 16,
  })
  assert.equal(adapter.imageRequestPricing('wb', 'm'), undefined)
})

test('退路 LlmError 带上 code 与冻结的 failure 事实', async () => {
  const { LlmError } = await loadDshLlm()
  const error = new LlmError('上游炸了', 'UPSTREAM_ERROR', { status: 502 })
  assert.equal(error.name, 'LlmError')
  assert.equal(error.code, 'UPSTREAM_ERROR')
  assert.equal(error.failure.status, 502)
  assert.throws(() => new LlmError('', 'X'), /non-empty/)
  assert.throws(() => new LlmError('x', ''), /non-empty/)
})

test('退路不发 dsh 的 UA（上游渠道校验会拦）', async () => {
  const { attributionHeaders } = await loadDshLlm()
  assert.deepEqual(attributionHeaders(), {})
})

test('loadDshLlm 只解析一次', async () => {
  const [a, b] = await Promise.all([loadDshLlm(), loadDshLlm()])
  assert.equal(a, b)
})
