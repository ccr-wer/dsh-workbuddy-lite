import assert from 'node:assert/strict'
import test from 'node:test'
import { describeFetchError, isTransientNetworkError, createHeadersGuard, headersTimeoutMessage, headersTimeoutMs } from '../lib/net-error.js'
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

test('等响应头的超时文案：说清是上游挂住，不是模型在思考', () => {
  const text = headersTimeoutMessage('WorkBuddy 上游', 90_000, { bytes: 12 * 1024 * 1024, attempt: 2 })
  assert.match(text, /等 90 秒没等到响应头/)
  assert.match(text, /重试 1 次仍未响应/)
  assert.match(text, /请求体 12\.0 MB/)
  assert.match(text, /不是模型在思考/)
  // 第一次失败时不该说「重试过」
  assert.doesNotMatch(headersTimeoutMessage('X', 90_000), /重试/)
})

test('超时上限：默认 90 秒，环境变量可覆盖，非法值回落', () => {
  assert.equal(headersTimeoutMs(undefined), 90_000)
  assert.equal(headersTimeoutMs(''), 90_000)
  assert.equal(headersTimeoutMs('abc'), 90_000)
  assert.equal(headersTimeoutMs('10'), 90_000)
  assert.equal(headersTimeoutMs('15000'), 15_000)
})

test('headers guard：到点 abort 并标记 timedOut', async () => {
  const guard = createHeadersGuard(undefined, 30)
  assert.equal(guard.signal.aborted, false)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(guard.timedOut, true)
  assert.equal(guard.signal.aborted, true)
  guard.dispose()
})

test('headers guard：拿到响应头后 stop() 不再掐流', async () => {
  const guard = createHeadersGuard(undefined, 30)
  guard.stop()
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(guard.timedOut, false)
  assert.equal(guard.signal.aborted, false)
  guard.dispose()
})

test('headers guard：宿主取消会传导，dispose 后不再监听', () => {
  const outer = new AbortController()
  const guard = createHeadersGuard(outer.signal, 10_000)
  outer.abort(new Error('user cancel'))
  assert.equal(guard.signal.aborted, true)
  guard.dispose()

  const outer2 = new AbortController()
  const guard2 = createHeadersGuard(outer2.signal, 10_000)
  guard2.dispose()
  outer2.abort()
  assert.equal(guard2.signal.aborted, false)
})

test('上游不回响应头：重试一次后报 UPSTREAM_UNREACHABLE，不让人干等', async () => {
  const original = globalThis.fetch
  const originalEnv = process.env.WORKBUDDY_HEADERS_TIMEOUT_MS
  process.env.WORKBUDDY_HEADERS_TIMEOUT_MS = '100'
  let calls = 0
  // 模拟「连上了但上游永远不回响应头」：只有 abort 才会结束。
  globalThis.fetch = (_url, opts) => {
    calls += 1
    return new Promise((_resolve, reject) => {
      const signal = opts?.signal
      const fail = () => reject(signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (signal?.aborted) fail()
      else signal?.addEventListener('abort', fail, { once: true })
    })
  }
  try {
    const adapter = new WorkBuddyAdapter({
      provider: 'workbuddy', displayName: 'WB', realm: 'cn', auth: fakeAuth(),
      logger: { warn() {} },
    })
    const startedAt = Date.now()
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({
        model: 'auto',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* 不应产出任何 chunk */ }
    }, (error) => {
      assert.equal(error.code, 'UPSTREAM_UNREACHABLE')
      assert.match(error.message, /没等到响应头/)
      assert.match(error.message, /不是模型在思考/)
      return true
    })
    assert.equal(calls, 2)
    // 两次 100ms 的量级，绝不能拖到分钟级
    assert.ok(Date.now() - startedAt < 3000)
  } finally {
    globalThis.fetch = original
    if (originalEnv === undefined) delete process.env.WORKBUDDY_HEADERS_TIMEOUT_MS
    else process.env.WORKBUDDY_HEADERS_TIMEOUT_MS = originalEnv
  }
})
