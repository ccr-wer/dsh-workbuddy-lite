import assert from 'node:assert/strict'
import test from 'node:test'
import { chatHeaders, commonHeaders, newConversationIds, prepareBody, readSse } from '../lib/upstream.js'

test('prepareBody 强制流式并补 usage 开关', () => {
  const body = prepareBody({ model: 'm', messages: [], stream: false })
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
})

test('prepareBody 保留调用方显式给的 stream_options', () => {
  const body = prepareBody({ model: 'm', stream_options: { include_usage: false } })
  assert.deepEqual(body.stream_options, { include_usage: false })
})

test('prepareBody 把 max_completion_tokens 翻成 max_tokens', () => {
  const body = prepareBody({ model: 'm', max_completion_tokens: 1234 })
  assert.equal(body.max_tokens, 1234)
  assert.equal('max_completion_tokens' in body, false)
})

test('prepareBody 不拿别名覆盖显式 max_tokens', () => {
  const body = prepareBody({ model: 'm', max_tokens: 99, max_completion_tokens: 1234 })
  assert.equal(body.max_tokens, 99)
  assert.equal('max_completion_tokens' in body, false)
})

test('prepareBody 丢掉非法别名值', () => {
  for (const bad of [0, null, -5, 'abc']) {
    const body = prepareBody({ model: 'm', max_completion_tokens: bad })
    assert.equal('max_tokens' in body, false, `别名 ${String(bad)} 不该被翻译`)
  }
})

test('prepareBody 把对象形态 tool_choice 压成字符串', () => {
  const forced = prepareBody({ model: 'm', tool_choice: { type: 'function', function: { name: 'x' } } })
  assert.equal(forced.tool_choice, 'required')
  const auto = prepareBody({ model: 'm', tool_choice: { type: 'auto' } })
  assert.equal(auto.tool_choice, 'auto')
  assert.equal(prepareBody({ model: 'm', tool_choice: 'none' }).tool_choice, 'none')
})

test('prepareBody 不改动入参', () => {
  const input = { model: 'm', stream: false }
  prepareBody(input)
  assert.equal(input.stream, false)
})

test('commonHeaders 按 realm 切 Origin 与语言', () => {
  const cn = commonHeaders('cn')
  assert.equal(cn.Origin, 'https://www.codebuddy.cn')
  assert.equal(cn['Accept-Language'], 'zh-CN')
  assert.equal(cn['X-CodeBuddy-Request'], '1')
  assert.match(cn['User-Agent'], /^WorkBuddy\/[\d.]+ WorkBuddy\/[\d.]+ CLI\/[\d.]+$/)

  const global = commonHeaders('global')
  assert.equal(global.Origin, 'https://www.workbuddy.ai')
  assert.equal(global['Accept-Language'], 'en-US')
  assert.match(global['User-Agent'], /WorkBuddy AI/)
})

test('chatHeaders 带齐会话头族与账号头', () => {
  const headers = chatHeaders('cn', { accessToken: 'tok', uid: 'u1', enterpriseId: 'e1', domain: 'd1' })
  assert.equal(headers.Authorization, 'Bearer tok')
  assert.equal(headers['X-User-Id'], 'u1')
  assert.equal(headers['X-Enterprise-Id'], 'e1')
  assert.equal(headers['X-Domain'], 'd1')
  for (const key of ['X-Conversation-ID', 'X-Conversation-Request-ID', 'X-Conversation-Message-ID', 'X-Request-ID', 'X-Root-Request-ID', 'X-Trace-ID', 'X-B3-TraceId', 'X-B3-SpanId']) {
    assert.ok(headers[key], `${key} 缺失`)
  }
  assert.equal(headers['X-IDE-Name'], 'WorkBuddy')
  assert.equal(headers['X-Agent-Purpose'], 'conversation')
})

test('newConversationIds：会话 ID 可固定，请求 ID 仍每轮随机', () => {
  const a = newConversationIds({ conversationId: 'a'.repeat(32) })
  const b = newConversationIds({ conversationId: 'a'.repeat(32) })
  assert.equal(a.conversationId, 'a'.repeat(32))
  assert.equal(a.conversationId, b.conversationId)
  assert.notEqual(a.conversationRequestId, b.conversationRequestId)

  const headers = chatHeaders('cn', { accessToken: 'tok' }, a)
  assert.equal(headers['X-Conversation-ID'], a.conversationId)
  assert.equal(headers['X-Conversation-Request-ID'], a.conversationRequestId)
})

test('chatHeaders 无企业/无域时用 X-No-* 声明', () => {
  const headers = chatHeaders('cn', { accessToken: 'tok' })
  assert.equal(headers['X-No-Enterprise-Id'], '1')
  assert.equal(headers['X-No-Department-Info'], '1')
  assert.equal('X-User-Id' in headers, false)
})

test('readSse 跳过注释与畸形帧，遇 [DONE] 收尾', async () => {
  const payload = [
    ': keep-alive\n\n',
    'data: {"a":1}\n\n',
    'data: not-json\n\n',
    'data: {"b":2}\n\n',
    'data: [DONE]\n\n',
    'data: {"c":3}\n\n',
  ].join('')
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      for (const piece of payload.match(/[\s\S]{1,7}/g)) controller.enqueue(encoder.encode(piece))
      controller.close()
    },
  })
  const frames = []
  for await (const frame of readSse({ body: stream })) frames.push(frame)
  assert.deepEqual(frames, [{ a: 1 }, { b: 2 }])
})
