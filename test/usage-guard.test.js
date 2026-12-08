import assert from 'node:assert/strict'
import test from 'node:test'

import { guardAdapter, guardStream, sanitizeUsage } from '../lib/usage-guard.js'

test('sanitizeUsage：dsh 驼峰字段保留，总 token 按三桶重算', () => {
  const usage = sanitizeUsage({
    inputTokens: 71398,
    outputTokens: 206,
    totalTokens: 71604,
    cacheReadTokens: 100,
    reasoningTokens: 60,
  })
  assert.deepEqual(usage, {
    inputTokens: 71398,
    outputTokens: 206,
    // inputTokens 已经是未命中输入，缓存读取单独一桶；总 token 按三桶重算。
    totalTokens: 71704,
    cacheReadTokens: 100,
    reasoningTokens: 60,
  })
})

test('sanitizeUsage：TRAE 蛇形字段自动映射（NaN 的根因）', () => {
  const usage = sanitizeUsage({
    name: '',
    prompt_tokens: 71398,
    completion_tokens: 206,
    total_tokens: 71604,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 1200,
    reasoning_tokens: 60,
    cluster: 'normal_context',
  })
  // TRAE 的 prompt_tokens 是总输入，扣掉缓存后才是 dsh 要的未命中输入。
  assert.equal(usage.inputTokens, 70198)
  assert.equal(usage.outputTokens, 206)
  assert.equal(usage.totalTokens, 71604)
  assert.equal(usage.cacheReadTokens, 1200)
  assert.equal(usage.reasoningTokens, 60)
  // 上游私有字段不能漏出去。
  assert.equal(usage.name, undefined)
  assert.equal(usage.cluster, undefined)
  assert.equal(usage.prompt_tokens, undefined)
})

test('sanitizeUsage：OpenAI / Anthropic 的嵌套字段也能救回来', () => {
  assert.equal(sanitizeUsage({ input_tokens: 5, output_tokens: 2 }).inputTokens, 5)
  assert.equal(
    sanitizeUsage({ prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 7 } }).cacheReadTokens,
    7,
  )
  assert.equal(
    sanitizeUsage({ prompt_tokens: 10, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 4 } }).reasoningTokens,
    4,
  )
})

test('sanitizeUsage：总 prompt 拆成未命中 + 缓存，Anthropic 不重复扣', () => {
  const openai = sanitizeUsage({
    prompt_tokens: 1000,
    completion_tokens: 100,
    prompt_tokens_details: { cached_tokens: 800 },
  })
  assert.equal(openai.inputTokens, 200)
  assert.equal(openai.cacheReadTokens, 800)
  assert.equal(openai.totalTokens, 1100)

  // OpenAI Responses：input_tokens 是总输入，cached_tokens 是其中命中部分。
  const responses = sanitizeUsage({
    input_tokens: 1000,
    output_tokens: 100,
    input_tokens_details: { cached_tokens: 800 },
  })
  assert.equal(responses.inputTokens, 200)
  assert.equal(responses.cacheReadTokens, 800)
  assert.equal(responses.totalTokens, 1100)

  // Anthropic：input_tokens 本身就不含缓存，不能再扣。
  const anthropic = sanitizeUsage({
    input_tokens: 200,
    output_tokens: 100,
    cache_read_input_tokens: 800,
    cache_creation_input_tokens: 50,
  })
  assert.equal(anthropic.inputTokens, 200)
  assert.equal(anthropic.cacheReadTokens, 800)
  assert.equal(anthropic.cacheWriteTokens, 50)
  assert.equal(anthropic.totalTokens, 1150)

  // Gemini：promptTokenCount 包含 cachedContentTokenCount。
  const gemini = sanitizeUsage({
    promptTokenCount: 1000,
    candidatesTokenCount: 100,
    cachedContentTokenCount: 800,
  })
  assert.equal(gemini.inputTokens, 200)
  assert.equal(gemini.cacheReadTokens, 800)
  assert.equal(gemini.totalTokens, 1100)
})

test('sanitizeUsage：NaN / Infinity / 负数 / 字符串一律归零，绝不外泄 NaN', () => {
  const cases = [
    { inputTokens: NaN, outputTokens: NaN },
    { inputTokens: Infinity, outputTokens: -5 },
    { inputTokens: undefined, outputTokens: null },
    { prompt_tokens: NaN, completion_tokens: NaN },
  ]
  for (const raw of cases) {
    const usage = sanitizeUsage(raw)
    // 全是脏值 → 整条丢弃，而不是伪造 0 污染上下文压力。
    assert.equal(usage, undefined, `应丢弃：${JSON.stringify(raw)}`)
  }

  // 一半合法时，脏的一半兜底成 0，合法的保留。
  const partial = sanitizeUsage({ inputTokens: NaN, outputTokens: 9 })
  assert.equal(partial.inputTokens, 0)
  assert.equal(partial.outputTokens, 9)
  assert.ok(Number.isInteger(partial.inputTokens) && Number.isInteger(partial.outputTokens))
})

test('sanitizeUsage：字符串数字与小数被规整成非负整数', () => {
  const usage = sanitizeUsage({ inputTokens: '123', outputTokens: 45.9 })
  assert.equal(usage.inputTokens, 123)
  assert.equal(usage.outputTokens, 45)
  assert.ok(Number.isInteger(usage.inputTokens) && Number.isInteger(usage.outputTokens))
})

test('sanitizeUsage：非对象输入直接丢弃', () => {
  for (const raw of [null, undefined, 0, '', 'usage', [], true]) {
    assert.equal(sanitizeUsage(raw), undefined)
  }
})

test('sanitizeUsage：totalTokens 缺失时按 input+output 补齐', () => {
  const usage = sanitizeUsage({ inputTokens: 10, outputTokens: 5 })
  assert.equal(usage.totalTokens, 15)
})

test('guardStream：坏 usage 被丢弃，好 usage 被归一，其它 chunk 原样透传', async () => {
  async function* source() {
    yield { type: 'text-delta', text: 'hi' }
    yield { type: 'usage', usage: { prompt_tokens: 10, completion_tokens: 2 } }
    yield { type: 'usage', usage: { inputTokens: NaN, outputTokens: NaN } }
    yield { type: 'usage', usage: null }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const out = []
  for await (const chunk of guardStream(source())) out.push(chunk)

  assert.equal(out.length, 3)
  assert.deepEqual(out[0], { type: 'text-delta', text: 'hi' })
  assert.equal(out[1].type, 'usage')
  assert.equal(out[1].usage.inputTokens, 10)
  assert.equal(out[1].usage.outputTokens, 2)
  assert.equal(out[2].type, 'finish')
  // 整轮下来没有任何 NaN 能流到 dsh。
  for (const chunk of out) {
    if (chunk.type !== 'usage') continue
    assert.ok(Number.isInteger(chunk.usage.inputTokens))
    assert.ok(Number.isInteger(chunk.usage.outputTokens))
  }
})

test('guardAdapter：代理透传其它方法，且 stream 的 usage 被兜底', async () => {
  const adapter = {
    tag: 'demo',
    providerInfo(provider) { return { id: provider, name: 'Demo' } },
    async listModels() { return [{ id: 'm' }] },
    async *stream() {
      yield { type: 'usage', usage: { prompt_tokens: 3, completion_tokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const guarded = guardAdapter(adapter)

  // 普通方法照常可用。
  assert.deepEqual(guarded.providerInfo('demo'), { id: 'demo', name: 'Demo' })
  assert.deepEqual(await guarded.listModels(), [{ id: 'm' }])

  const chunks = []
  for await (const chunk of guarded.stream({})) chunks.push(chunk)
  assert.equal(chunks[0].usage.inputTokens, 3)
  assert.equal(chunks[0].usage.outputTokens, 1)
  assert.equal(chunks[0].usage.totalTokens, 4)
})

test('guardAdapter：prepareCall 返回的 stream 也必须被兜底（dsh agent loop 走这条）', async () => {
  const adapter = {
    async prepareCall() {
      // 基类 dsh LlmAdapter 的实现就是 `stream: (options) => this.stream(options)`，
      // 这里的 this 是原对象，会绕过 Proxy —— 必须单独包。
      return { model: { id: 'm' }, stream: (options) => this.stream(options) }
    },
    async *stream() {
      yield { type: 'usage', usage: { prompt_tokens: NaN, completion_tokens: NaN } }
      yield { type: 'usage', usage: { prompt_tokens: 7, completion_tokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const guarded = guardAdapter(adapter)
  const prepared = await guarded.prepareCall('p', 'm', undefined)
  const chunks = []
  for await (const chunk of prepared.stream({})) chunks.push(chunk)

  // 坏的那条被丢弃，好的被归一。
  assert.equal(chunks.filter((c) => c.type === 'usage').length, 1)
  const usage = chunks.find((c) => c.type === 'usage').usage
  assert.equal(usage.inputTokens, 7)
  assert.equal(usage.outputTokens, 3)
  assert.equal(usage.totalTokens, 10)
})

test('guardAdapter：没有 stream 的 adapter 原样返回，不做多余包装', () => {
  const bare = { providerInfo: () => ({ id: 'x', name: 'X' }) }
  assert.equal(guardAdapter(bare), bare)
  assert.equal(guardAdapter(null), null)
  assert.equal(guardAdapter(undefined), undefined)
})
