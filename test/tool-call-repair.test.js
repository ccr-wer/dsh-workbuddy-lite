import test from 'node:test'
import assert from 'node:assert/strict'

import { createTextToolCallRepairer } from '../lib/tool-call-repair.js'

const PWSh = [{ name: 'pwsh' }, { type: 'function', function: { name: 'web_fetch' } }]
const fixedId = () => 'call_new'

test('完整的文本工具调用 → 结构化 call', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  const events = r.push('[tool_call id=call_function_b1 name=pwsh] {"command":"ls"}')
  assert.deepEqual(events, [{
    call: { id: 'call_new', name: 'pwsh', arguments: '{"command":"ls"}', raw: 'call_function_b1' },
  }])
})

test('标记头跨 chunk 时先缓冲，不提前输出', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  assert.deepEqual(r.push('[tool_ca'), [])
  const events = r.push('ll id=x name=pwsh] {"a":1}')
  assert.equal(events.length, 1)
  assert.equal(events[0].call.name, 'pwsh')
  assert.equal(events[0].call.arguments, '{"a":1}')
})

test('参数 JSON 跨 chunk 时等收全再切', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  assert.deepEqual(r.push('[tool_call id=x name=pwsh] {"a":'), [])
  const events = r.push('1}')
  assert.equal(events.length, 1)
  assert.equal(events[0].call.arguments, '{"a":1}')
})

test('正文与工具调用混在一起时正确拆分', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  const events = r.push('好的，我来执行。[tool_call id=x name=pwsh] {"a":1}')
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], { text: '好的，我来执行。' })
  assert.equal(events[1].call.name, 'pwsh')
})

test('连续多个工具调用逐个还原', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: (() => { let n = 0; return () => `c${n++}` })() })
  const events = r.push('[tool_call id=a name=pwsh] {"a":1}[tool_call id=b name=web_fetch] {"url":"u"}')
  assert.equal(events.length, 2)
  assert.equal(events[0].call.id, 'c0')
  assert.equal(events[0].call.name, 'pwsh')
  assert.equal(events[1].call.id, 'c1')
  assert.equal(events[1].call.name, 'web_fetch')
})

test('不在本轮工具清单里的 name 当普通文本，避免误判', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  const events = r.push('[tool_call id=x name=unknown_tool] {}')
  assert.deepEqual(events, [{ text: '[tool_call id=x name=unknown_tool] {}' }])
})

test('流结束时仍不完整 → 原样当文本', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  assert.deepEqual(r.push('[tool_call id=x name=pwsh] {"a":'), [])
  assert.deepEqual(r.flush(), [{ text: '[tool_call id=x name=pwsh] {"a":' }])
})

test('普通正文里的方括号不受影响', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  assert.deepEqual(r.push('数组 [1,2,3] 和 [tool'), [{ text: '数组 [1,2,3] 和 ' }])
  assert.deepEqual(r.flush(), [{ text: '[tool' }])
})

test('参数 JSON 的嵌套对象与字符串括号能正确配平', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  const events = r.push('[tool_call id=x name=pwsh] {"todos":[{"a":"}"},{"b":"{"}]}')
  assert.equal(events.length, 1)
  assert.equal(events[0].call.arguments, '{"todos":[{"a":"}"},{"b":"{"}]}')
})

test('没有 tools 白名单时不校验 name（宽松模式）', () => {
  const r = createTextToolCallRepairer({ newId: fixedId })
  const events = r.push('[tool_call id=x name=whatever] {"a":1}')
  assert.equal(events[0].call.name, 'whatever')
})

// 回归：有模型把整段输出压成一行、用字面 `\n` 当换行符，标记头与参数之间
// 隔的是两个可见字符。只认 `\s` 时会被判成「JSON 还没开始」，整段泄漏成正文。
test('字面 \\n 分隔标记头与参数 JSON 时仍能还原', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  const events = r.push(String.raw`说明文字\n[tool_call id=x name=pwsh]\n{"command":"ls"}`)
  assert.equal(events.length, 2)
  assert.equal(events[0].text, String.raw`说明文字\n`)
  assert.equal(events[1].call.name, 'pwsh')
  assert.equal(events[1].call.arguments, '{"command":"ls"}')
})

test('标记头内部用字面 \\n 分隔字段也能还原', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  const events = r.push(String.raw`[tool_call\nid=x\nname=pwsh]\n{"command":"ls"}`)
  assert.equal(events.length, 1)
  assert.equal(events[0].call.name, 'pwsh')
})

test('字面分隔符跨 chunk 时不提前泄漏', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  // 切在 `\n` 的中间：先来反斜杠，再来 n
  assert.deepEqual(r.push('[tool_call id=x name=pwsh] ' + '\\'), [])
  const events = r.push('n{"command":"ls"}')
  assert.equal(events.length, 1)
  assert.equal(events[0].call.name, 'pwsh')
})

test('id / name 带引号时按去引号后的名字校验', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  const events = r.push('[tool_call id="call_x" name="pwsh"] {"a":1}')
  assert.equal(events.length, 1)
  assert.equal(events[0].call.name, 'pwsh')
  assert.equal(events[0].call.raw, 'call_x')
})

test('非白名单 name 原样保留原文（含分隔符），不重排格式', () => {
  const r = createTextToolCallRepairer({ tools: PWSh, newId: fixedId })
  const src = String.raw`[tool_call id=x name=nope]\n{"a":1}`
  assert.deepEqual(r.push(src), [{ text: src }])
})
