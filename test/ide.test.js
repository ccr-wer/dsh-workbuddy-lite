import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decryptTcValue, writeOwnCredential, readOwnCredential } from '../lib/ide-credentials.js'
import { parseTraeModels, prepareTraeBody, traeHeaders, safeModel, TRAE_AGENT_HOST } from '../lib/ide-protocol.js'
import { traeChunksFromText, parseTraeEvent, SseState } from '../lib/ide-stream.js'
import { describeIdePlatforms, IDE_PLATFORMS, getIdeCredential } from '../lib/ide-platforms.js'
import { QODER, QODER_GLOBAL, buildQoderMessages, normalizeQoderToolChoice, normalizeQoderTools, parseQoderModels, qDecode, qEncode, toQoderRequest } from '../lib/qoder-protocol.js'
import { detectUpstreamError, qoderUpstreamDetail } from '../lib/qoder-stream.js'
import { qoderAdapterMessages } from '../lib/qoder-adapter.js'

test('两端点按版本区分，且都是 https', () => {
  assert.equal(TRAE_AGENT_HOST['trae-cn'], 'https://trae-api-cn.mchost.guru')
  assert.equal(TRAE_AGENT_HOST['trae-global'], 'https://core-normal.traeapi.us')
  assert.notEqual(QODER.gateway, QODER_GLOBAL.gateway)
  assert.match(QODER_GLOBAL.gateway, /qoder\.sh$/)
})

test('TRAE 模型解析：只留官方内置聊天模型，去快照重复', () => {
  const models = parseTraeModels({
    config_info_list: [
      { config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' } },
      { config_source: 1, config_name: 'glm-5.4-20261101', display_config: { display_name: 'GLM 5.4' } },
      { config_source: 0, config_name: 'custom', display_config: {} },
      { config_source: 1, config_name: 'agent_common', display_config: {} },
      { config_source: 1, config_name: 'DeepSeek-V4-Flash', is_invisible_to_user: true, display_config: {} },
    ],
  })
  assert.deepEqual(models.map((m) => m.id), ['glm-5.4'])
  assert.equal(models[0].name, 'GLM 5.4')
  assert.ok(models[0].contextWindow > 0)
})

test('TRAE 请求体：模型名白名单 / 工具参数字符串化 / function 下沉', () => {
  const body = prepareTraeBody({
    model: 'glm-5.4',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok', tool_calls: [{ id: 'a', function: { name: 'f', arguments: '{}' } }] },
    ],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    toolChoice: { type: 'function', function: { name: 'f' } },
    maxTokens: 512,
  })
  assert.equal(body.function, 'solo_work_remote')
  assert.equal(body.config_name, 'glm-5.4')
  assert.deepEqual(body.messages[0].content, [{ type: 'text', text: 'hi' }])
  assert.equal(body.messages[1].tool_calls[0].function_call.name, 'f')
  assert.equal(body.tools[0].function.parameters, '{"type":"object"}')
  assert.equal(body.tool_choice, 'f')
  assert.equal(body.max_tokens, 512)
  assert.equal(safeModel('../../etc/passwd'), 'DeepSeek-V4-Flash')
})

test('TRAE 请求体：dsh block / system / 扁平工具都归一，parameters 保持字符串', () => {
  const body = prepareTraeBody({
    model: 'glm-5.4',
    system: '你是助手',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '你好' }] },
      { role: 'assistant', content: [{ type: 'text', text: '我来调用' }, { type: 'tool-call', id: 'c1', name: 'echo', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '结果' }] },
    ],
    tools: [{ name: 'echo', description: '回显', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
    toolChoice: { type: 'function', function: { name: 'echo' } },
  })
  assert.deepEqual(body.messages[0], { role: 'system', content: [{ type: 'text', text: '你是助手' }] })
  assert.deepEqual(body.messages[1].content, [{ type: 'text', text: '你好' }])
  assert.equal(body.messages[2].tool_calls[0].function_call.name, 'echo')
  assert.equal(body.messages[3].tool_call_id, 'c1')
  assert.equal(body.tools[0].type, 'function')
  assert.equal(body.tools[0].function.name, 'echo')
  assert.equal(typeof body.tools[0].function.parameters, 'string')
  assert.equal(body.tool_choice, 'echo')
  assert.throws(() => prepareTraeBody({ model: 'glm-5.4', messages: [] }), /请求内容为空/)
})

test('TRAE 请求体：reasoning / image / tool-addition 等私有 block 绝不原样透传（上游 4001）', () => {
  const body = prepareTraeBody({
    model: 'deepseek-v4.1-flash',
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '内部思考，不该重放' },
          { type: 'text', text: '好的' },
          { type: 'tool-call', id: 'c1', name: 'echo', arguments: '{}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'c1',
        content: [
          { type: 'text', text: '结果' },
          { type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', name: 'shot.png' } },
        ],
      },
      {
        role: 'developer',
        content: [
          { type: 'tool-addition', toolName: 'echo' },
          { type: 'tool-removal', toolName: 'gone' },
        ],
      },
      { role: 'user', content: [{ type: 'weird-unknown-block', payload: 1 }] },
      { role: 'user', content: [{ type: 'text', text: '不用了' }] },
    ],
    tools: [{ name: 'echo', description: '回显', parameters: { type: 'object', properties: {} } }],
  })

  // 任何 message 的 content 里都只允许 text block。
  for (const message of body.messages) {
    for (const block of message.content ?? []) {
      assert.equal(block.type, 'text', `${message.role} 出现非法 block：${JSON.stringify(block)}`)
      assert.equal(typeof block.text, 'string')
    }
  }
  // reasoning 被丢弃，不污染上下文。
  assert.ok(!JSON.stringify(body.messages).includes('内部思考'))
  // image 降级成可读文本占位。
  assert.ok(JSON.stringify(body.messages).includes('[图片未随请求发送：shot.png（image/png）]'))
  // tool-addition / tool-removal 整条被过滤掉（空 content 无 tool_calls）。
  assert.ok(!body.messages.some((m) => m.role === 'developer' || m.role === 'system'))
  // 未知 block 丢弃后该消息为空，整条被过滤。
  assert.equal(body.messages.length, 3)
  // tool-call 仍然走 tool_calls。
  assert.equal(body.messages[0].tool_calls[0].function_call.name, 'echo')
  assert.equal(body.messages[1].tool_call_id, 'c1')
})

test('鉴权头带 X-Uid，且 token 不出现在日志字段里', () => {
  const h = traeHeaders('SECRET', '123', { stream: true })
  assert.equal(h.Authorization, 'Cloud-IDE-JWT SECRET')
  assert.equal(h['X-Uid'], '123')
  assert.equal(h['X-Cloudide-Token'], 'SECRET')
  assert.equal(h.Accept, 'text/event-stream')
  assert.ok(!Object.keys(h).some((k) => /log|trace/i.test(k)))
})

test('SSE 命名事件解析：国内带 event / 国际按字段推断', () => {
  const state = new SseState()
  assert.equal(state.scan('event: output'), null)
  assert.equal(state.scan('data: {"response":"OK"}'), null)
  const event = state.scan('')
  assert.equal(parseTraeEvent(event).content, 'OK')
  assert.equal(parseTraeEvent({ event: '', data: '{"prompt_tokens":3}' }).type, 'usage')
  assert.equal(parseTraeEvent({ event: '', data: '{"finish_reason":"stop"}' }).type, 'done')
})

test('TRAE SSE → StreamChunk：正文 / 思维链 / 工具调用 / 收尾', async () => {
  const sse = [
    'event: output', 'data: {"reasoning_content":"想一下"}', '',
    'event: output', 'data: {"response":"OK","tool_calls":[{"id":"c1","function":{"name":"f","arguments":"{}"}}]}', '',
    'event: token_usage', 'data: {"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}', '',
    'event: done', 'data: {"finish_reason":"stop"}', '',
  ].join('\n')
  const chunks = []
  for await (const c of traeChunksFromText(sse)) chunks.push(c)
  assert.equal(chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join(''), '想一下')
  assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'OK')
  assert.equal(chunks.filter((c) => c.type === 'tool-call-delta').length, 1)
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  assert.ok(chunks.some((c) => c.type === 'usage'))
})

test('TRAE usage 归一：prompt_tokens/completion_tokens → inputTokens/outputTokens（NaN 会让历史加载失败）', async () => {
  const sse = [
    'event: token_usage',
    'data: {"name":"","prompt_tokens":71398,"completion_tokens":206,"total_tokens":71604,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"reasoning_tokens":60}',
    '',
  ].join('\n')
  const chunks = []
  for await (const c of traeChunksFromText(sse)) chunks.push(c)
  const usage = chunks.find((c) => c.type === 'usage').usage
  // dsh 的 bucketsFrom() 只读 inputTokens / outputTokens；缺一个就会累加成 NaN，
  // 整个会话的 tokenUsage 投影校验失败 → 「历史加载失败：received NaN」。
  assert.equal(usage.inputTokens, 71398)
  assert.equal(usage.outputTokens, 206)
  assert.equal(usage.totalTokens, 71604)
  assert.equal(usage.reasoningTokens, 60)
  assert.ok(Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens))
  // 上游私有字段不能漏给 dsh。
  assert.equal(usage.prompt_tokens, undefined)
  assert.equal(usage.cluster, undefined)
})

test('TRAE usage 归一：字段缺失或非法时兜底成 0，绝不产生 NaN', async () => {
  const sse = [
    'event: token_usage',
    'data: {"prompt_tokens":"oops","completion_tokens":null}',
    '',
  ].join('\n')
  const chunks = []
  for await (const c of traeChunksFromText(sse)) chunks.push(c)
  const usage = chunks.find((c) => c.type === 'usage').usage
  assert.equal(usage.inputTokens, 0)
  assert.equal(usage.outputTokens, 0)
  assert.ok(Number.isInteger(usage.inputTokens) && Number.isInteger(usage.outputTokens))
})

test('TRAE 流内错误：finish 带 dsh 需要的 reason.failure，不再触发 reading code', async () => {
  const sse = [
    'event: error',
    'data: {"code":4001,"message":"param is invalid"}',
    '',
  ].join('\n')
  const chunks = []
  for await (const c of traeChunksFromText(sse)) chunks.push(c)
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'UPSTREAM_ERROR')
  assert.match(finish.reason.failure.message, /param is invalid/)
  assert.match(finish.reason.failure.message, /code=4001/)
})

test('tc 加密值解不开时抛错，不回显原文', () => {
  assert.throws(() => decryptTcValue('not-base64!!'), /凭据格式不完整/)
  assert.throws(() => decryptTcValue(Buffer.alloc(64).toString('base64')), /未知的凭据加密类型/)
})

test('平台状态：未登录时不泄漏凭据，已登录也只回摘要', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ide-'))
  const platforms = await describeIdePlatforms({ home, usage: false })
  assert.equal(platforms.length, 4)
  assert.deepEqual(platforms.map((p) => p.id), IDE_PLATFORMS.map((p) => p.id))
  assert.ok(platforms.every((p) => !('token' in p) && !('refreshToken' in p)))

  writeOwnCredential('qoder-cn', {
    token: 'SECRET', refreshToken: 'REFRESH', uid: 'u1', name: 'tester', expiresAt: Date.now() + 3600000,
  }, { home })
  const withCred = await describeIdePlatforms({ home, usage: false })
  const qoder = withCred.find((p) => p.id === 'qoder-cn')
  assert.equal(qoder.connected, true)
  assert.equal(qoder.account, 'tester')
  assert.equal(JSON.stringify(qoder).includes('SECRET'), false)
  assert.equal(getIdeCredential('qoder-cn', { home }).token, 'SECRET')
})

test('Qoder 自定义 base64 编解码可逆；模型解析不过滤 enable:false', () => {
  const plain = '{"hello":"世界","n":123}'
  assert.equal(qDecode(qEncode(plain)), plain)
  const models = parseQoderModels({ chat: [{ key: 'qfmodel', display_name: 'Flash', enable: false }] })
  assert.deepEqual(models, [{ id: 'qfmodel', displayName: 'Flash' }])
})

test('额度解析：TRAE total_balance 与 Qoder plan 结构都能读出来', async () => {
  const { summarizeUsage } = await import('../lib/ide-platforms.js')
  assert.deepEqual(
    summarizeUsage('trae-cn', { total_balance: 899.86, usage_summary: { consumed_amount: 0.14, total_amount: 900 } }),
    { label: '剩余积分', value: '899.86' },
  )
  assert.deepEqual(
    summarizeUsage('qoder-cn', { plan: { total: 100, used: 30, remaining: 70 }, isQuotaExceeded: false }),
    { label: '剩余额度', value: '70 / 100', exhausted: false },
  )
  assert.equal(summarizeUsage('trae-global', {}), null)
})

test('Qoder 额度接口按平台传 host，不再引用未定义的 opts', async () => {
  const { quotaUsage } = await import('../lib/qoder-protocol.js')
  const seen = []
  const fake = async (url) => {
    seen.push(url)
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ qoderUsage: { userQuota: { total: 50, used: 10, remaining: 40 } } }),
    }
  }
  const out = await quotaUsage('tok', { fetchImpl: fake, cfg: { openapi: 'https://openapi.qoder.sh' } })
  assert.equal(seen[0], 'https://openapi.qoder.sh/sash/api/v2/me/usage')
  assert.equal(out.plan.remaining, 40)
})

test('Qoder 额度合计：套餐 + 资源包，避免误报 0/0', async () => {
  const { summarizeUsage } = await import('../lib/ide-platforms.js')
  assert.deepEqual(
    summarizeUsage('qoder-global', {
      plan: { total: 0, used: 0, remaining: 0 },
      addOn: { total: 1200, used: 454, remaining: 746 },
      isQuotaExceeded: false,
    }),
    { label: '剩余额度', value: '746 / 1200', exhausted: false },
  )
  assert.equal(summarizeUsage('qoder-cn', { plan: { total: 0, used: 0, remaining: 0 } }), null)
})

test('Qoder 桌面端凭据解析：v10 格式 + 双重编码的 context', async () => {
  const { createCipheriv } = await import('node:crypto')
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { decryptV10 } = await import('../lib/qoder-desktop.js')
  const dir = mkdtempSync(join(tmpdir(), 'qoder-v10-'))
  const key = Buffer.alloc(32, 7)
  const iv = Buffer.alloc(12, 3)
  const payload = JSON.stringify({ token: 'dt-test', authenticationContext: '["https://openapi.qoder.sh"]' })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
  const file = join(dir, 'auth.v1.dat')
  writeFileSync(file, Buffer.concat([Buffer.from('v10'), iv, body, cipher.getAuthTag()]))
  assert.deepEqual(JSON.parse(decryptV10(file, key)), JSON.parse(payload))
})

test('Qoder 上游错误挖到 data: 二次信封里的 invalid_parameter_error', () => {
  const detail = 'data: {"error":{"code":"invalid_parameter_error","message":"messages must not be empty"}}'
  const wrapper = {
    statusCodeValue: 400,
    statusCode: 'BAD_REQUEST',
    body: JSON.stringify({
      code: 'provider_error',
      message: 'Error in upstream response',
      details: detail,
    }),
  }
  const text = detectUpstreamError(`data: ${JSON.stringify(wrapper)}\n\n`)
  assert.match(text, /HTTP 400 BAD_REQUEST/)
  assert.match(text, /Error in upstream response/)
  assert.match(text, /invalid_parameter_error/)
  assert.match(text, /messages must not be empty/)
  assert.doesNotMatch(text, /\[object Object\]/)
  assert.match(qoderUpstreamDetail({ error: { details: 'data: {"error":{"code":"x"}}' } }), /x/)
})

test('Qoder 消息折叠：dsh block 数组、工具调用、system-only 都能生成合法 prompt', () => {
  const folded = buildQoderMessages([
    { role: 'system', content: [{ type: 'text', text: '你是助手' }] },
    { role: 'user', content: [{ type: 'text', text: '你好' }] },
    { role: 'assistant', content: [{ type: 'text', text: '在' }, { type: 'tool-call', id: 'c1', name: 'f', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '结果' }] },
  ])
  assert.match(folded.prompt, /tool_result c1/)
  assert.doesNotMatch(folded.prompt, /\\"type\\"/)
  assert.ok(folded.history.some((m) => m.role === 'user' && m.contents[0].text.includes('你好')))
  assert.ok(folded.history.some((m) => m.role === 'assistant' && m.contents[0].text.includes('[tool_call id=c1 name=f]')))

  const onlySystem = buildQoderMessages([
    { role: 'system', content: [{ type: 'text', text: '总结上文' }] },
  ])
  assert.equal(onlySystem.history.length, 1)
  assert.equal(onlySystem.history[0].role, 'user')
  assert.match(onlySystem.prompt, /总结上文/)

  const req = toQoderRequest({ messages: [{ role: 'system', content: '总结上文' }] }, 'qfmodel')
  assert.match(req.chat_context.text.text, /总结上文/)
  assert.equal(req.messages.length, 1)
  assert.throws(() => toQoderRequest({ messages: [] }, 'qfmodel'), /请求内容为空/)
})

test('Qoder adapter 把 dsh 的 options.system 并进消息，空 messages 不再直送上游', () => {
  const messages = qoderAdapterMessages({
    system: '你是助手',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
  })
  assert.equal(messages[0].role, 'system')
  assert.equal(messages[0].content, '你是助手')
  const req = toQoderRequest({ messages }, 'qfmodel')
  assert.match(req.chat_context.text.text, /你是助手/)
  assert.match(req.chat_context.text.text, /你好/)
})

test('Qoder 工具：dsh 扁平工具统一包成 function，嵌套形状保持兼容', () => {
  const flat = normalizeQoderTools([{
    name: 'read_file',
    description: '读取文件',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  }])
  assert.deepEqual(flat, [{
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取文件',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  }])
  const nested = normalizeQoderTools([{ type: 'function', function: { name: 'f', parameters: '{"type":"object"}' } }])
  assert.equal(nested[0].type, 'function')
  assert.deepEqual(nested[0].function.parameters, { type: 'object' })
  assert.throws(() => normalizeQoderTools([{ description: '缺少名字' }]), /缺少 name/)

  assert.deepEqual(normalizeQoderToolChoice({ type: 'function', function: { name: 'read_file' } }, true), {
    type: 'function',
    function: { name: 'read_file' },
  })
  const req = toQoderRequest({
    messages: [{ role: 'user', content: '调用工具' }],
    tools: [{ name: 'read_file', parameters: { type: 'object', properties: {} } }],
    tool_choice: { type: 'function', function: { name: 'read_file' } },
  }, 'qfmodel')
  assert.equal(req.tools[0].type, 'function')
  assert.equal(req.tools[0].function.name, 'read_file')
  assert.deepEqual(req.parameters.tool_choice, { type: 'function', function: { name: 'read_file' } })

  const none = toQoderRequest({
    messages: [{ role: 'user', content: '不要用工具' }],
    tools: [{ name: 'read_file' }],
    tool_choice: 'none',
  }, 'qfmodel')
  assert.equal(none.tools, undefined)
  assert.equal(none.parameters.tool_choice, undefined)
})
