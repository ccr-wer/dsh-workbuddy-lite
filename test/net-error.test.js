import assert from 'node:assert/strict'
import test from 'node:test'
import { describeFetchError, isTransientNetworkError } from '../lib/net-error.js'
import { WorkBuddyAdapter } from '../lib/adapter.js'

test('fetch failed 翻译：把 undici 的 cause.code 翻成人话', () => {
  const error = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
  const text = describeFetchError(error, 'WorkBuddy 上游')
  assert.match(text, /连不上 WorkBuddy 上游/)
  assert.match(text, /连接被上游重置/)
  assert.match(text, /ECONNRESET/)
})

test('未知 code 也要说清「不是额度、不是上下文」', () => {
  const text = describeFetchError(new TypeError('fetch failed'), 'WorkBuddy 上游')
  assert.match(text, /不是额度用完/)
  assert.match(text, /不是上下文超限/)
})

test('DNS 失败与证书失败各有各的提示', () => {
  assert.match(describeFetchError({ cause: { code: 'ENOTFOUND' } }, 'X'), /DNS 解析失败/)
  assert.match(describeFetchError({ cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }, 'X'), /中间人代理/)
})

test('只有传输层抖动才值得重试', () => {
  assert.equal(isTransientNetworkError({ cause: { code: 'ECONNRESET' } }), true)
  assert.equal(isTransientNetworkError({ cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), true)
  assert.equal(isTransientNetworkError({ cause: { code: 'ENOTFOUND' } }), false)
  assert.equal(isTransientNetworkError({ cause: { code: 'CERT_HAS_EXPIRED' } }), false)
  assert.equal(isTransientNetworkError(new Error('x')), false)
})

/** 造一个只认 token 的假 auth（adapter 只需要 accessToken() 和 state）。 */
function fakeAuth() {
  return { state: { uid: 'u1', nickname: 'tester' }, accessToken: async () => 'tok' }
}

const SSE_OK = [
  'data: {"choices":[{"delta":{"content":"好"}}]}',
  'data: [DONE]',
  '',
].join('\n\n')

test('连接抖动重试一次：第二次成功就正常出结果', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
    }
    return new Response(SSE_OK, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    const adapter = new WorkBuddyAdapter({
      provider: 'workbuddy', displayName: 'WB', realm: 'cn', auth: fakeAuth(),
      logger: { warn() {} },
    })
    const chunks = []
    for await (const chunk of adapter.stream({
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    assert.equal(calls, 2)
    assert.ok(chunks.length > 0)
  } finally {
    globalThis.fetch = original
  }
})

test('连续两次失败就报 UPSTREAM_UNREACHABLE，并说清原因', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
  }
  try {
    const adapter = new WorkBuddyAdapter({
      provider: 'workbuddy', displayName: 'WB', realm: 'cn', auth: fakeAuth(),
      logger: { warn() {} },
    })
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({
          model: 'auto',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) { /* 不应产出任何 chunk */ }
      },
      (error) => {
        assert.equal(error.code, 'UPSTREAM_UNREACHABLE')
        assert.match(error.message, /连接被上游重置/)
        return true
      },
    )
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = original
  }
})

test('DNS 失败不重试（重试也没用）', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
  }
  try {
    const adapter = new WorkBuddyAdapter({
      provider: 'workbuddy', displayName: 'WB', realm: 'cn', auth: fakeAuth(),
      logger: { warn() {} },
    })
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({
        model: 'auto',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* 同上 */ }
    }, /DNS 解析失败/)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = original
  }
})
