import assert from 'node:assert/strict'
import test from 'node:test'

import { sessionKey, stableHex, stableUuid } from '../lib/session-affinity.js'

test('sessionKey：优先使用 dsh 的 sessionId', () => {
  assert.equal(sessionKey({ sessionId: 'sess-1' }), 'sess-1')
})

test('sessionKey：没有 sessionId 时用 system + 首条用户 + 工具名稳定派生', () => {
  const base = {
    system: '你是助手',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '回答' }] },
      { role: 'user', content: [{ type: 'text', text: '第二问' }] },
    ],
    tools: [{ name: 'read_file' }, { name: 'write_file' }],
  }
  const a = sessionKey(base)
  const b = sessionKey({
    ...base,
    messages: [
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '回答变了' }] },
      { role: 'user', content: [{ type: 'text', text: '第三问' }] },
    ],
  })
  assert.equal(a, b, '后续历史变化不应改变会话键')

  const other = sessionKey({
    ...base,
    messages: [{ role: 'user', content: [{ type: 'text', text: '另一个会话' }] }],
  })
  assert.notEqual(a, other)
})

test('sessionKey：没有任何稳定信息时返回 null', () => {
  assert.equal(sessionKey({ messages: [] }), null)
  assert.equal(sessionKey({ messages: [{ role: 'assistant', content: 'hi' }] }), null)
})

test('stableHex / stableUuid：同 key 稳定且形状合法', () => {
  const hex = stableHex('sess-1')
  assert.match(hex, /^[0-9a-f]{32}$/)
  assert.equal(hex, stableHex('sess-1'))

  const uuid = stableUuid('sess-1')
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(uuid, stableUuid('sess-1'))
  assert.notEqual(uuid, stableUuid('sess-2'))
})
