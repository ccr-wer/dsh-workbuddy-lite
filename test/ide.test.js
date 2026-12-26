import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decryptTcValue, writeOwnCredential, readOwnCredential } from '../lib/ide-credentials.js'
import { parseTraeModels, prepareTraeBody, prepareTraeBodyWithImages, traeHeaders, safeModel, deviceIdFor, sessionIdFor, marketUserIdFor, TRAE_AGENT_HOST } from '../lib/ide-protocol.js'
import { traeChunksFromText, parseTraeEvent, SseState } from '../lib/ide-stream.js'
import { describeIdePlatforms, IDE_PLATFORMS, getIdeCredential } from '../lib/ide-platforms.js'
import { addAccount, listAccounts, removeAccount } from '../lib/ide-accounts.js'
import { QODER, QODER_GLOBAL, buildQoderMessages, buildQoderMessagesWithImages, normalizeQoderToolChoice, normalizeQoderTools, parseQoderModels, qDecode, qEncode, toQoderRequest, toQoderRequestWithImages } from '../lib/qoder-protocol.js'
import { detectUpstreamError, isQoderQuotaError, qoderUpstreamDetail } from '../lib/qoder-stream.js'
import { QoderAdapter, qoderAdapterMessages, repairFrames } from '../lib/qoder-adapter.js'
import { translateStream } from '../lib/adapter.js'
import { IdeAdapter } from '../lib/ide-adapter.js'

// 单测必须与本机真实桌面端登录态隔离：TRAE / Qoder 的凭据都在 %APPDATA% 下，
// 读真实数据既慢（Qoder 要跑一次 DPAPI + PowerShell），又会让断言随机器状态变化。
// 每个测试文件是独立进程，这里改环境变量不会影响别的文件。
process.env.APPDATA = mkdtempSync(join(tmpdir(), 'wb-appdata-'))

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

test('TRAE 思考强度：解析 reasoning_effort_config，请求体透传 reasoning_effort', async () => {
  const models = parseTraeModels({
    config_info_list: [
      {
        config_source: 1, config_name: 'minimax-m4', display_config: { display_name: 'MiniMax-M4' },
        reasoning_effort_config: { default_level: 'extra_high', options: ['light', 'high', 'extra_high'], support_thinking: true },
      },
      {
        config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' },
        reasoning_effort_config: { support_thinking: false },
      },
    ],
  })
  const byId = (id) => models.find((m) => m.id === id)
  assert.deepEqual(byId('minimax-m4').reasoning, {
    efforts: ['light', 'high', 'extra_high'],
    defaultEffort: 'extra_high',
  })
  assert.equal(byId('glm-5.4').reasoning, undefined)

  const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  const withEffort = prepareTraeBody({ model: 'minimax-m4', messages, reasoningEffort: 'light' })
  assert.equal(withEffort.reasoning_effort, 'light')
  const plain = prepareTraeBody({ model: 'minimax-m4', messages })
  assert.equal('reasoning_effort' in plain, false)

  const adapter = new IdeAdapter({
    getCredential: () => ({ id: 'a1', uid: 'u1', token: 'tok' }),
    fetchImpl: async () => ({
      ok: true, status: 200,
      json: async () => ({
        config_info_list: [
          {
            config_source: 1, config_name: 'minimax-m4', display_config: { display_name: 'MiniMax-M4' },
            reasoning_effort_config: { default_level: 'extra_high', options: ['light', 'high', 'extra_high'], support_thinking: true },
          },
          {
            config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' },
            reasoning_effort_config: { support_thinking: false },
          },
        ],
      }),
    }),
    logger: { warn() {} },
  })
  const listed = await adapter.listModels('trae-cn')
  const listById = (id) => listed.find((m) => m.id === id)
  assert.deepEqual(listById('minimax-m4').reasoning, {
    efforts: [
      { id: 'light', name: '低' },
      { id: 'high', name: '高' },
      { id: 'extra_high', name: '超高' },
    ],
    defaultEffort: 'extra_high',
  })
  assert.equal('reasoning' in listById('glm-5.4'), false)
  const resolved = await adapter.resolveModel('trae-cn', 'minimax-m4')
  assert.equal(resolved.reasoning.defaultEffort, 'extra_high')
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

test('TRAE 异步构造：有解析器时把图片作为 image_url data URL 真实发出', async () => {
  const PNG = 'data:image/png;base64,iVBORw=='
  const options = {
    model: 'deepseek-v4.1-flash',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 4 } },
      ],
    }],
  }
  const seen = []
  const resolveImage = async (block) => { seen.push(block); return PNG }

  const body = await prepareTraeBodyWithImages(options, resolveImage)
  assert.equal(seen.length, 1)
  const content = body.messages[0].content
  assert.deepEqual(content[0], { type: 'text', text: '看图' })
  assert.deepEqual(content[1], { type: 'image_url', image_url: { url: PNG } })
  assert.ok(!JSON.stringify(content).includes('图片未随请求发送'), '不该再发文本占位')

  // 同步版仍是文本占位（无附件服务的兼容路径）
  const sync = prepareTraeBody(options)
  assert.ok(JSON.stringify(sync.messages).includes('[图片未随请求发送：'), '同步版仍降级成文本占位')
})

test('TRAE 异步构造：图片解析失败会 reject，不发半张图', async () => {
  const options = {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] }],
  }
  await assert.rejects(
    () => prepareTraeBodyWithImages(options, async () => { throw new Error('IMAGE_OFFLOAD_REQUIRED') }),
    /IMAGE_OFFLOAD_REQUIRED/,
  )
})

test('鉴权头带 X-Uid，且 token 不出现在日志字段里', () => {
  const h = traeHeaders('SECRET', '123', { stream: true })
  assert.equal(h.Authorization, 'Cloud-IDE-JWT SECRET')
  assert.equal(h['X-Uid'], '123')
  assert.equal(h['X-Cloudide-Token'], 'SECRET')
  assert.equal(h.Accept, 'text/event-stream')
  assert.ok(!Object.keys(h).some((k) => /log|trace/i.test(k)))
})

test('TRAE 设备指纹：与源码自检向量一致，稳定且按 uid 隔离', () => {
  // traework2api-android TraeUpstream.kt 的实测自检向量（deviceId / marketUserId）。
  assert.equal(deviceIdFor('1234567890123456'), '413174708280782')
  assert.equal(marketUserIdFor('1234567890123456'), '746608f9-7f37-4960-b4c7-8553cec6d366')
  assert.equal(deviceIdFor('9876543210'), '630512735296035')
  // 同 uid 稳定、不同 uid 不同，三件套互不撞。
  assert.equal(deviceIdFor('a'), deviceIdFor('a'))
  assert.notEqual(deviceIdFor('a'), deviceIdFor('b'))
  assert.notEqual(sessionIdFor('a'), sessionIdFor('b'))
  assert.notEqual(marketUserIdFor('a'), marketUserIdFor('b'))
  assert.match(deviceIdFor('u'), /^\d{15}$/)
  assert.match(sessionIdFor('u'), /^[0-9a-f]{64}$/)
  assert.match(marketUserIdFor('u'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('TRAE 请求头带齐设备身份，缺一即触发上游 4011', () => {
  const h = traeHeaders('SECRET', '1747545184025248')
  assert.equal(h['X-Market-User-Id'], marketUserIdFor('1747545184025248'))
  assert.equal(h['X-Device-Id'], deviceIdFor('1747545184025248'))
  assert.equal(h['Vscode-Sessionid'], sessionIdFor('1747545184025248'))
  assert.equal(h['X-Market-Client-Id'], 'VSCode 1.107.1')
  assert.equal(h['X-Lgw-Req-Sdk-Type'], '3')
  assert.equal(h['X-User-Region'], 'CN')
  assert.equal(h['Package-Type'], 'stable_cn')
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

test('TRAE usage 归一：prompt_tokens 扣掉缓存，避免看板重复计算', async () => {
  const sse = [
    'event: token_usage',
    'data: {"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100,"cache_creation_input_tokens":50,"cache_read_input_tokens":800}',
    '',
  ].join('\n')
  const chunks = []
  for await (const c of traeChunksFromText(sse)) chunks.push(c)
  const usage = chunks.find((c) => c.type === 'usage').usage
  assert.equal(usage.inputTokens, 150)
  assert.equal(usage.outputTokens, 100)
  assert.equal(usage.cacheReadTokens, 800)
  assert.equal(usage.cacheWriteTokens, 50)
  assert.equal(usage.totalTokens, 1100)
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
  assert.deepEqual(models, [{ id: 'qfmodel', displayName: 'Flash', category: 'public' }])
})

test('Qoder 模型解析上报上游真实窗口，缺字段才留空', () => {
  const models = parseQoderModels({
    chat: [
      { key: 'dfmodel', display_name: 'DeepSeek-Flash', max_input_tokens: 1000000 },
      { key: 'mmodel_latest', display_name: 'MiniMax-M4', max_input_tokens: 180000 },
      { key: 'nomax', display_name: 'NoMax', context_config: { '1M': { token_count: 1000000 }, '200K': { token_count: 200000, is_default: true } } },
      { key: 'none', display_name: 'None' },
    ],
  })
  const byId = (id) => models.find((m) => m.id === id)
  assert.equal(byId('dfmodel').contextWindow, 1000000)
  assert.equal(byId('mmodel_latest').contextWindow, 180000)
  assert.equal(byId('nomax').contextWindow, 200000)
  assert.equal(byId('none').contextWindow, undefined)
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

test('Qoder 当日次数用尽：英文原文翻成中文，并归入额度类错误', () => {
  const wrapper = {
    statusCodeValue: 403,
    statusCode: 'FORBIDDEN',
    body: JSON.stringify({ code: 'billing_error', message: 'Billing daily count exceeded' }),
  }
  const text = detectUpstreamError(`data: ${JSON.stringify(wrapper)}\n\n`)
  assert.match(text, /HTTP 403 FORBIDDEN/)
  assert.match(text, /当日计费次数已用完/)
  assert.doesNotMatch(text, /Billing daily count exceeded/)

  assert.equal(isQoderQuotaError(text), true)
  assert.equal(isQoderQuotaError('Qoder 上游错误（HTTP 403）：当日计费次数已用完'), true)
  assert.equal(isQoderQuotaError('insufficient credits'), true)
  assert.equal(isQoderQuotaError('模型目录拉取失败：连接超时'), false)
})

test('Qoder 消息折叠：dsh block 数组、工具调用、system-only 都能生成合法 prompt', () => {
  const folded = buildQoderMessages([
    { role: 'system', content: [{ type: 'text', text: '你是助手' }] },
    { role: 'user', content: [{ type: 'text', text: '你好' }] },
    { role: 'assistant', content: [{ type: 'text', text: '在' }, { type: 'tool-call', id: 'c1', name: 'f', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '结果' }] },
  ])
  assert.doesNotMatch(folded.prompt, /\\"type\\"/)
  assert.ok(folded.history.some((m) => m.role === 'user' && m.contents[0].text.includes('你好')))
  // 工具调用走原生形状，不再序列化成 `[tool_call ...]` 文本喂给模型
  const assistant = folded.history.find((m) => m.role === 'assistant')
  assert.equal(assistant.contents[0].text, '在')
  assert.deepEqual(assistant.tool_calls, [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }])
  const tool = folded.history.find((m) => m.role === 'tool')
  assert.equal(tool.tool_call_id, 'c1')
  assert.equal(tool.contents[0].text, '结果')
  // 历史以工具结果收尾时，prompt 跟最新一条走，而不是停留在几轮前的用户输入
  assert.equal(folded.prompt, '结果')
  assert.ok(!JSON.stringify(folded.history).includes('[tool_call'))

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

test('Qoder 图片：有解析器时真实塞 image_url data URL，图片 part 在 text 前', async () => {
  const messages = [{ role: 'user', content: [
    { type: 'text', text: '看图' },
    { type: 'image', attachment: { mediaType: 'image/png' } },
  ] }]
  const url = 'data:image/png;base64,iVBORw=='
  const folded = await buildQoderMessagesWithImages(messages, async () => url)
  const user = folded.history.find((m) => m.role === 'user')
  assert.deepEqual(user.contents[0], { type: 'image_url', image_url: { url } })
  assert.deepEqual(user.contents[1], { type: 'text', text: '看图' })
  assert.equal(folded.prompt, '看图')

  const req = await toQoderRequestWithImages({ messages }, 'qfmodel', 'personal_standard', async () => url)
  const reqUser = req.messages.find((m) => m.role === 'user')
  assert.equal(reqUser.contents[0].image_url.url, url)
  assert.equal(reqUser.contents[1].text, '看图')
})

test('Qoder 图片：无解析器时保持旧行为（图片被丢弃，纯文本）', () => {
  const folded = buildQoderMessages([{ role: 'user', content: [
    { type: 'text', text: '看图' },
    { type: 'image', attachment: { mediaType: 'image/png' } },
  ] }])
  const user = folded.history.find((m) => m.role === 'user')
  assert.equal(user.contents.length, 1)
  assert.equal(user.contents[0].type, 'text')
})

test('Qoder 图片：纯图片消息（无文字）也能组成合法请求', async () => {
  const url = 'data:image/jpeg;base64,AAAA'
  const folded = await buildQoderMessagesWithImages(
    [{ role: 'user', content: [{ type: 'image', attachment: { mediaType: 'image/jpeg' } }] }],
    async () => url,
  )
  const user = folded.history.find((m) => m.role === 'user')
  assert.ok(user.contents.some((p) => p.type === 'image_url' && p.image_url.url === url))
  // 纯图片也带一个空 text part，符合上游 contents 结构。
  assert.ok(user.contents.some((p) => p.type === 'text'))
  const req = await toQoderRequestWithImages(
    { messages: [{ role: 'user', content: [{ type: 'image', attachment: {} }] }] },
    'qfmodel', 'personal_standard', async () => url,
  )
  assert.ok(req.messages.length >= 1)
  assert.equal(req.chat_context.text.text, '[image]')
})

test('Qoder 图片：解析失败时 reject，不静默发空图', async () => {
  await assert.rejects(
    buildQoderMessagesWithImages(
      [{ role: 'user', content: [{ type: 'image', attachment: {} }, { type: 'text', text: '看图' }] }],
      async () => { throw new Error('图片读取失败') },
    ),
    /图片读取失败/,
  )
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

test('Qoder 带 tools 时 system 追加工具调用规范，避免模型模仿文本格式', () => {
  const withTools = qoderAdapterMessages({
    system: '你是助手',
    messages: [],
    tools: [{ type: 'function', function: { name: 'pwsh' } }],
  })
  assert.equal(withTools[0].role, 'system')
  assert.match(withTools[0].content, /结构化 tool_calls/)
  assert.match(withTools[0].content, /不要在正文里输出/)
  // 没有 tools 时保持原样，不往 system 里塞无关内容。
  const plain = qoderAdapterMessages({ system: '你是助手', messages: [] })
  assert.equal(plain[0].content, '你是助手')
})

test('Qoder 原生工具历史：OpenAI tool_calls、并行调用、缺 id 都能保留', () => {
  const folded = buildQoderMessages([
    { role: 'user', content: '同时读 a 和 b' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read_image', arguments: '{"file_path":"a.png"}' } },
        { id: 'c2', type: 'function', function: { name: 'read_image', arguments: { file_path: 'b.png' } } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'a 的结果' },
    { role: 'tool', tool_call_id: 'c2', content: 'b 的结果' },
  ])
  const assistant = folded.history.find((m) => m.role === 'assistant')
  // 无正文的 assistant 也要保留：它承载着 tool_calls
  assert.equal(assistant.contents[0].text, '')
  assert.equal(assistant.tool_calls.length, 2)
  // 对象形态的 arguments 统一成 JSON 字符串
  assert.equal(assistant.tool_calls[1].function.arguments, '{"file_path":"b.png"}')
  assert.deepEqual(folded.history.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['c1', 'c2'])
  assert.equal(folded.prompt, 'b 的结果')

  // 缺 id 的调用要补一个，否则工具结果没法关联回去
  const noId = buildQoderMessages([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'tool-call', name: 'f', arguments: '{}' }] },
  ])
  assert.match(noId.history[1].tool_calls[0].id, /^call_/)
})

test('repairFrames 把跨帧的文本工具调用还原成结构化 tool-call block', async () => {
  const frames = [
    { choices: [{ index: 0, delta: { content: '好的，先看看。[tool_c' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: 'all id=call_function_b1 name=pwsh] {"command":"ls"}' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ]
  async function* source() { for (const frame of frames) yield frame }

  const chunks = []
  for await (const chunk of translateStream(repairFrames(source(), { tools: [{ name: 'pwsh' }] }), {})) {
    chunks.push(chunk)
  }

  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, '好的，先看看。')
  const end = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.ok(end, '应产出结构化 tool-call block')
  assert.equal(end.block.name, 'pwsh')
  assert.equal(end.block.arguments, '{"command":"ls"}')
  assert.ok(chunks.some((c) => c.type === 'finish' && c.reason?.kind === 'tool-calls'))
})

// 回归：截图里那次泄漏——模型把整段输出压成一行，用字面 `\n` 当换行符，
// 标记头与参数之间不是空白而是反斜杠 + n。修复前整段被当正文吐出去。
test('repairFrames 认得字面 \\n 分隔的文本工具调用', async () => {
  const raw = String.raw`先量一下接缝。[tool_call id=call_01_pRnGAKCy1Mc9XBdPz2q3300 name=read_image]\n{"file_path": "D:\\shots\\wall.png"}`
  const frames = [{ choices: [{ index: 0, delta: { content: raw }, finish_reason: null }] }]
  async function* source() { for (const frame of frames) yield frame }

  const chunks = []
  for await (const chunk of translateStream(repairFrames(source(), { tools: [{ name: 'read_image' }] }), {})) {
    chunks.push(chunk)
  }

  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, '先量一下接缝。')
  const end = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.ok(end, '应产出结构化 tool-call block')
  assert.equal(end.block.name, 'read_image')
  assert.deepEqual(JSON.parse(end.block.arguments), { file_path: 'D:\\shots\\wall.png' })
})

test('repairFrames 没有工具清单时原样透传，不破坏压缩摘要', async () => {
  const raw = '[tool_call id=x name=f] {"a":1}'
  const frames = [{ choices: [{ index: 0, delta: { content: raw }, finish_reason: null }] }]
  async function* source() { for (const frame of frames) yield frame }
  const out = []
  for await (const frame of repairFrames(source(), {})) out.push(frame)
  assert.equal(out.length, 1)
  assert.equal(out[0].choices[0].delta.content, raw)
})

test('Qoder 请求使用会话级 session_id，同一会话多轮一致', () => {
  const body = { messages: [{ role: 'user', content: '你好' }] }
  const sessionId = '11111111-1111-4111-8111-111111111111'
  const a = toQoderRequest(body, 'qfmodel', 'personal_standard', { sessionId })
  const b = toQoderRequest(body, 'qfmodel', 'personal_standard', { sessionId })
  assert.equal(a.session_id, sessionId)
  assert.equal(a.session_id, b.session_id)

  const randomA = toQoderRequest(body, 'qfmodel')
  const randomB = toQoderRequest(body, 'qfmodel')
  assert.notEqual(randomA.session_id, randomB.session_id)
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

test('TRAE 去重只认日期快照后缀，不再用前缀吞掉同系列变体', () => {
  const models = parseTraeModels({
    config_info_list: [
      { config_source: 1, config_name: 'glm-5.3', display_config: { display_name: 'GLM 5.3' } },
      { config_source: 1, config_name: 'glm-5.3-flash', display_config: { display_name: 'GLM 5.3 Flash' } },
      { config_source: 1, config_name: 'kimi-k3.1-pro', display_config: { display_name: 'Kimi K3.1 Pro' } },
      { config_source: 1, config_name: 'kimi-k3.1-pro-highspeed', display_config: { display_name: 'Kimi K3.1 Pro HS' } },
      { config_source: 1, config_name: 'glm-5-turbo', display_config: { display_name: 'GLM 5 Turbo' } },
      { config_source: 1, config_name: 'glm-5', display_config: { display_name: 'GLM 5' } },
      // 日期快照仍按同一型号去重
      { config_source: 1, config_name: 'glm-5.4-20261101', display_config: { display_name: 'GLM 5.4' } },
      { config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' } },
    ],
  })
  const ids = models.map((m) => m.id)
  for (const id of ['glm-5.3', 'glm-5.3-flash', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'glm-5', 'glm-5-turbo']) {
    assert.ok(ids.includes(id), `${id} 被误吞了`)
  }
  assert.equal(ids.filter((id) => id.startsWith('glm-5.4')).length, 1)
})

test('TRAE 三分类：隐藏的旧版/重复项算 legacy，别名单列，其余 public', () => {
  const payload = {
    config_info_list: [
      { config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' } },
      { config_source: 1, config_name: 'Doubao-Seed-2.1-Pro', display_config: { display_name: 'Seed-2.1-Pro-0915' } },
      { config_source: 1, config_name: 'Doubao-Seed-2.1-Turbo', display_config: { display_name: 'Seed-2.1-Turbo' } },
      { config_source: 1, config_name: 'auto', display_config: { display_name: 'Auto' } },
      { config_source: 1, config_name: 'DeepSeek-V4-Pro-Official', display_config: { display_name: 'DS V4 Pro' } },
      { config_source: 1, config_name: 'DeepSeek-V4-Pro', is_invisible_to_user: true, display_config: { display_name: 'DS V4 Pro' } },
      { config_source: 1, config_name: 'glm-5.0', is_invisible_to_user: true, display_config: { display_name: 'GLM 5.0' } },
      { config_source: 1, config_name: 'seed-code-pro-0430', is_invisible_to_user: true, display_config: { display_name: 'Doubao-Seed-2.1-Pro', is_new: true } },
      { config_source: 1, config_name: 'Doubao-Seed-2.0-Code', is_invisible_to_user: true, display_config: { display_name: 'Doubao-Seed-2.1-Turbo', is_new: true } },
      { config_source: 1, config_name: 'step-5-preview', display_config: { display_name: 'Step-5', is_new: true } },
      { config_source: 1, config_name: 'trae-next-preview', display_config: { display_name: 'Next Preview' } },
      { config_source: 1, config_name: 'hidden-new', is_invisible_to_user: true, display_config: { display_name: 'Hidden New' } },
      { config_source: 1, config_name: 'minimax-m4', is_beta: true, display_config: { display_name: 'MiniMax M4', tags: ['Beta'] } },
    ],
  }
  const detailed = parseTraeModels(payload, { includeHidden: true })
  const byId = Object.fromEntries(detailed.map((m) => [m.id, m]))
  assert.equal(byId['glm-5.4'].category, 'public')
  assert.equal(byId.auto.category, 'alias')
  assert.equal(byId['DeepSeek-V4-Pro'].category, 'legacy')
  assert.equal(byId['glm-5.0'].category, 'legacy')
  assert.equal(byId['seed-code-pro-0430'].category, 'legacy')
  assert.equal(byId['Doubao-Seed-2.0-Code'].category, 'legacy')
  assert.equal(byId['step-5-preview'].category, 'legacy')
  assert.equal(byId['trae-next-preview'].category, 'legacy')
  assert.equal(byId['hidden-new'].category, 'public')
  assert.equal(byId['minimax-m4'].category, 'public')
})

test('Qoder 模型解析：优先取非空 chat 场景，别名单列，Preview 旧版归 legacy', () => {
  const models = parseQoderModels({
    chat: [],
    other: [{ key: 'fallback-model', display_name: 'Fallback' }],
  })
  assert.deepEqual(models.map((m) => m.id), ['fallback-model'])

  const alias = parseQoderModels({
    chat: [
      { key: 'auto', display_name: 'Auto' },
      { key: 'qoder-exp-beta', display_name: 'Exp Beta' },
      { key: 'qoder-internal-x', display_name: 'Internal X' },
    ],
  })
  assert.deepEqual(alias.map((m) => m.category), ['alias', 'public', 'public'])

  const kimi = parseQoderModels({
    chat: [
      { key: 'kmodel_latest', display_name: 'Kimi-K3.1-Pro' },
      { key: 'kmodel', display_name: 'Kimi-K2.8-Preview' },
    ],
  })
  assert.equal(kimi[0].category, 'public')
  assert.equal(kimi[1].category, 'legacy')
})

test('Qoder 思考强度：解析 thinking_config 档位，adapter 映射成 DSH reasoning', async () => {
  const payload = {
    chat: [
      {
        key: 'dfmodel', display_name: 'DeepSeek-Flash',
        thinking_config: { disabled: {}, enabled: { efforts: { high: { is_default: true }, max: {}, low: {} }, is_default: true } },
      },
      {
        key: 'kmodel_latest', display_name: 'Kimi-K3.1-Pro', is_reasoning: false,
        thinking_config: { enabled: { efforts: { low: {}, high: { is_default: true }, max: {} } } },
      },
      { key: 'single', display_name: 'Single', thinking_config: { enabled: { efforts: { high: { is_default: true } } } } },
      { key: 'plain', display_name: 'Plain' },
    ],
  }
  const parsed = parseQoderModels(payload)
  const byId = (id) => parsed.find((m) => m.id === id)
  assert.deepEqual(byId('dfmodel').reasoning, { efforts: ['high', 'max', 'low'], defaultEffort: 'high' })
  assert.deepEqual(byId('kmodel_latest').reasoning, { efforts: ['low', 'high', 'max'], defaultEffort: 'high' })
  assert.deepEqual(byId('single').reasoning, { efforts: ['high'], defaultEffort: 'high' })
  assert.equal(byId('plain').reasoning, undefined)

  const adapter = new QoderAdapter({
    getCredential: () => ({ token: 't', uid: 'u', expiresAt: Date.now() + 3600000 }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) }),
  })
  const models = await adapter.listModels('qoder-cn')
  const listById = (id) => models.find((m) => m.id === id)
  assert.deepEqual(listById('dfmodel').reasoning, {
    efforts: [
      { id: 'high', name: '高' },
      { id: 'max', name: '极致' },
      { id: 'low', name: '低' },
    ],
    defaultEffort: 'high',
  })
  // is_reasoning:false 但有 thinking_config 的模型也要暴露档位
  assert.equal(listById('kmodel_latest').reasoning.efforts.length, 3)
  // 单档位不暴露（避免空菜单），无元数据的模型没有该字段
  assert.equal(listById('single').reasoning, undefined)
  assert.equal('reasoning' in listById('plain'), false)

  const resolved = await adapter.resolveModel('qoder-cn', 'dfmodel')
  assert.equal(resolved.reasoning.defaultEffort, 'high')
})

test('Qoder 续期读账号池当前账号，而不是老的单账号 token 文件', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-qoder-refresh-'))
  addAccount('qoder-cn', {
    uid: 'u-pool', name: '池内账号', token: 'old-token', refreshToken: 'pool-refresh',
    machineId: 'dsh-wb-test', expiresAt: Date.now() - 1000,
  }, { home })
  // 老文件里故意放一份过期且没有 refresh token 的凭据：续期必须忽略它。
  writeOwnCredential('qoder-cn', { token: 'stale', uid: 'u-file' }, { home })

  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ device_token: 'new-token', refresh_token: 'next-refresh', expires_in: 3600 }),
    }
  }

  const { refreshIdeCredential } = await import('../lib/ide-platforms.js')
  await withTempAppData(home, async () => {
    const ok = await refreshIdeCredential('qoder-cn', { home, fetchImpl })
    assert.equal(ok, true)
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].body.refresh_token, 'pool-refresh')
  const current = listAccounts('qoder-cn', { home }).find((a) => a.active)
  assert.equal(current.token, 'new-token')
  assert.equal(current.refreshToken, 'next-refresh')
  assert.ok(current.expiresAt > Date.now())
})

test('桌面端令牌轮换后热同步进账号池（不复活已移除账号）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-sync-'))
  addAccount('qoder-cn', { uid: 'u1', name: '桌面账号', token: 'old', source: 'desktop' }, { home })
  const removed = addAccount('qoder-cn', { uid: 'u2', name: '待移除', token: 'gone', source: 'desktop' }, { home })
  removeAccount('qoder-cn', removed.id, { home })
  assert.equal(listAccounts('qoder-cn', { home }).length, 1)

  const { syncDesktopCredential } = await import('../lib/ide-platforms.js')
  // 本机没有真实 Qoder 桌面端（APPDATA 指向临时目录）→ 读不到就什么都不改
  await withTempAppData(home, async () => {
    assert.equal(syncDesktopCredential('qoder-cn', { home, force: true }), false)
  })
  assert.equal(listAccounts('qoder-cn', { home }).length, 1)
  assert.equal(listAccounts('qoder-cn', { home })[0].token, 'old')
})

/** 临时把 APPDATA 指到空目录，避免单测读到本机真实的桌面端登录态。 */
async function withTempAppData(home, fn) {
  const previous = process.env.APPDATA
  process.env.APPDATA = join(home, 'AppData', 'Roaming')
  try { return await fn() } finally {
    if (previous === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previous
  }
}

test('adapter：后台重拉发现上游上新模型时自动通知宿主（不用点按钮）', async () => {
  const { IdeAdapter } = await import('../lib/ide-adapter.js')
  let round = 0
  const fetchImpl = async () => {
    round += 1
    const list = round === 1
      ? [{ config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' } }]
      : [
          { config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' } },
          { config_source: 1, config_name: 'glm-6.0', display_config: { display_name: 'GLM 6.0' } },
        ]
    return { ok: true, status: 200, json: async () => ({ config_info_list: list }) }
  }
  const notified = []
  const adapter = new IdeAdapter({
    getCredential: () => ({ id: 'a1', uid: 'u1', token: 'tok' }),
    fetchImpl,
    onModelsChanged: (provider) => notified.push(provider),
    logger: { warn() {} },
  })

  await adapter.listModels('trae-cn')
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(notified, [], '首次拉取不该通知')

  // 模拟缓存过期后的后台重拉
  adapter.invalidate('trae-cn')
  const models = await adapter.listModels('trae-cn')
  assert.equal(models.length, 2)
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(notified, ['trae-cn'], '目录变了应该通知宿主刷新选择器')
})

test('adapter：强刷（设置页按钮）不重复通知宿主', async () => {
  const { IdeAdapter } = await import('../lib/ide-adapter.js')
  let round = 0
  const fetchImpl = async () => {
    round += 1
    const list = round === 1
      ? [{ config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' } }]
      : [
          { config_source: 1, config_name: 'glm-5.4', display_config: { display_name: 'GLM 5.4' } },
          { config_source: 1, config_name: 'glm-6.0', display_config: { display_name: 'GLM 6.0' } },
        ]
    return { ok: true, status: 200, json: async () => ({ config_info_list: list }) }
  }
  const notified = []
  const adapter = new IdeAdapter({
    getCredential: () => ({ id: 'a1', uid: 'u1', token: 'tok' }),
    fetchImpl,
    onModelsChanged: (provider) => notified.push(provider),
    logger: { warn() {} },
  })
  await adapter.listModels('trae-cn')
  await adapter.listModels('trae-cn', { force: true })
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(notified, [], '接口已经通知过宿主，adapter 不必重复')
})

test('TRAE 上游不回响应头：重试一次后报 UPSTREAM_UNREACHABLE，并说清不是模型在思考', async () => {
  const originalEnv = process.env.WORKBUDDY_HEADERS_TIMEOUT_MS
  process.env.WORKBUDDY_HEADERS_TIMEOUT_MS = '100'
  let calls = 0
  // 连上了但上游永远不回响应头：只有 abort 才会结束。
  const fetchImpl = (_url, opts) => {
    calls += 1
    return new Promise((_resolve, reject) => {
      const signal = opts?.signal
      const fail = () => reject(signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (signal?.aborted) fail()
      else signal?.addEventListener('abort', fail, { once: true })
    })
  }
  try {
    const adapter = new IdeAdapter({
      getCredential: () => ({ id: 'a1', uid: 'u1', token: 'tok' }),
      fetchImpl,
      logger: { warn() {} },
    })
    const startedAt = Date.now()
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({
        provider: 'trae-cn',
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* 不应产出任何 chunk */ }
    }, (error) => {
      assert.equal(error.code, 'UPSTREAM_UNREACHABLE')
      assert.match(error.message, /没等到响应头/)
      assert.match(error.message, /不是模型在思考/)
      return true
    })
    assert.equal(calls, 2)
    assert.ok(Date.now() - startedAt < 3000)
  } finally {
    if (originalEnv === undefined) delete process.env.WORKBUDDY_HEADERS_TIMEOUT_MS
    else process.env.WORKBUDDY_HEADERS_TIMEOUT_MS = originalEnv
  }
})

test('TRAE 异步构造：解析器降级返回 null 时，槽位就地变文字占位（不整轮失败）', async () => {
  const options = {
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'image', attachment: { attachmentId: 'sha256:bad', mediaType: 'image/png' } },
        { type: 'text', text: '看图说话' },
      ],
    }],
  }
  const body = await prepareTraeBodyWithImages(options, async () => null)
  const content = body.messages[0].content
  // 位置不变：第一块原本是 image_url 槽，现在应是 text 占位
  assert.equal(content[0].type, 'text')
  assert.match(content[0].text, /未能读取/)
  assert.equal(content[0].image_url, undefined)
  // 用户原话仍在
  assert.equal(content[1].text, '看图说话')
  // 上游不该看到空 url
  assert.ok(!JSON.stringify(body).includes('"url":""'))
  assert.ok(!JSON.stringify(body).includes('"url":null'))
})

test('Qoder 异步构造：解析器降级返回 null 时，槽位就地变文字占位', async () => {
  const messages = [{
    role: 'user',
    content: [
      { type: 'image', attachment: { attachmentId: 'sha256:bad', mediaType: 'image/png' } },
      { type: 'text', text: '看图说话' },
    ],
  }]
  const req = await toQoderRequestWithImages(
    { messages },
    'dfmodel',
    'personal_standard',
    async () => null,
    {},
  )
  const user = req.messages.find((m) => m.role === 'user')
  assert.equal(user.contents[0].type, 'text')
  assert.match(user.contents[0].text, /未能读取/)
  assert.ok(!JSON.stringify(req).includes('"url":""'))
  assert.ok(!JSON.stringify(req).includes('"url":null'))
})

test('Qoder 模型解析保留上游 price_factor 倍率（is_free 回退 0）', () => {
  const models = parseQoderModels({
    chat: [
      { key: 'qmodel_latest', display_name: 'Qwen4-Max', price_factor: 0.4 },
      { key: 'kmodel_latest', display_name: 'Claude-Latest', price_factor: 1 },
      { key: 'free-model', display_name: 'Free', is_free: true },
      { key: 'no-factor', display_name: 'NoFactor' },
    ],
  })
  const byId = (id) => models.find((m) => m.id === id)
  assert.equal(byId('qmodel_latest').multiplier, 0.4)
  assert.equal(byId('kmodel_latest').multiplier, 1)
  assert.equal(byId('free-model').multiplier, 0)
  assert.equal(byId('no-factor').multiplier, undefined)
})

test('TRAE 模型解析保留上游倍率（display_contact_config.consumption_rate.data.rate）', () => {
  const models = parseTraeModels({
    config_info_list: [
      {
        config_source: 1,
        config_name: 'deepseek-v4.1-flash',
        display_config: { display_name: 'DeepSeek-V4.1-Flash' },
        display_contact_config: JSON.stringify({
          consumption_rate: { enable: true, data: { rate: 0.06 } },
          activity_discount: { enable: true, data: { current: { before_consumption_rate: 0.12, consumption_rate: 0.06, discount: 50 } } },
        }),
      },
      {
        config_source: 1,
        config_name: 'kimi-k3.1-pro-highspeed',
        display_config: { display_name: 'Kimi-K3.1-Pro-Highspeed' },
        display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 1.91 } } }),
      },
      {
        config_source: 1,
        config_name: 'qwen4-max',
        display_config: { display_name: 'Qwen4-Max' },
        display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: {} } }),
      },
      { config_source: 1, config_name: 'no-contact', display_config: { display_name: 'NoContact' } },
    ],
  })
  const byId = (id) => models.find((m) => m.id === id)
  assert.equal(byId('deepseek-v4.1-flash').multiplier, 0.06)
  assert.equal(byId('kimi-k3.1-pro-highspeed').multiplier, 1.91)
  assert.equal(byId('qwen4-max').multiplier, undefined)
  assert.equal(byId('no-contact').multiplier, undefined)
})
