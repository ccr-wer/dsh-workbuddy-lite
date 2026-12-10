import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeCredential, publicAccount, tokenDue, discover, jwtPayload, desktopCandidates } from '../lib/subscriptions.js'
import { flattenMessages, buildClaudeBody, buildResponsesBody, buildGeminiBody, DEFAULT_MODELS } from '../lib/subscription-adapter.js'
import { parseClaudeStream, parseResponsesStream, parseGeminiStream } from '../lib/subscription-stream.js'
import { readSubscriptions, writeSubscriptions } from '../lib/subscription-store.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 造一个最小 SSE response，只支持一次性 read。 */
function sseResponse(lines) {
  const text = lines.join('\n') + '\n\n'
  return {
    body: {
      getReader() {
        let done = false
        return {
          read() {
            if (done) return Promise.resolve({ done: true })
            done = true
            return Promise.resolve({ done: false, value: new TextEncoder().encode(text) })
          },
          releaseLock() {},
        }
      },
    },
  }
}

async function collect(gen) {
  const chunks = []
  let text = ''
  let usage
  for await (const chunk of gen) {
    chunks.push(chunk.type)
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'usage') usage = chunk.usage
  }
  return { chunks, text, usage }
}

test('Codex API Key 模式被正确排除（不是订阅）', () => {
  assert.throws(
    () => normalizeCredential('codex', { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-xxx' }),
    /API Key 模式/,
  )
})

test('Codex 订阅凭据规范化：从 JWT 取过期时间与账号 id', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 2000000000, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } })).toString('base64url')
  const access = `h.${payload}.s`
  const result = normalizeCredential('codex', {
    tokens: { access_token: access, refresh_token: 'refresh', account_id: null },
  })
  assert.equal(result.provider, 'codex')
  assert.equal(result.accountId, 'acct-1')
  assert.equal(result.expiresAt, 2000000000 * 1000)
  assert.equal(result.refreshToken, 'refresh')
})

test('Claude 订阅凭据规范化', () => {
  const result = normalizeCredential('claude', {
    claudeAiOauth: { accessToken: 'tok', refreshToken: 'ref', expiresAt: 123, subscriptionType: 'max' },
  })
  assert.equal(result.plan, 'max')
  assert.equal(result.expiresAt, 123)
})

test('publicAccount 绝不泄露 token', () => {
  const row = publicAccount({
    id: 'x', provider: 'claude', label: 'C', models: ['m'], enabled: true,
    credentials: { accessToken: 'SECRET', refreshToken: 'SECRET2', expiresAt: 1, plan: 'pro' },
  })
  assert.equal(JSON.stringify(row).includes('SECRET'), false)
  // Claude 现在自己刷新（access token 只有 8 小时），不再要求用户每天重导一次。
  assert.equal(row.canRefresh, true)
  assert.equal(row.plan, 'pro')
  assert.equal(row.planLabel, 'Pro')
})

test('tokenDue 提前 30 秒判定过期', () => {
  assert.equal(tokenDue({ credentials: { accessToken: 'x', expiresAt: Date.now() + 1000 } }), true)
  assert.equal(tokenDue({ credentials: { accessToken: 'x', expiresAt: Date.now() + 600000 } }), false)
  assert.equal(tokenDue({ credentials: { accessToken: '', expiresAt: null } }), true)
})

test('discover 即使没登录也返回三家 CLI，并给出登录命令', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-empty-scan-'))
  const previousDsh = process.env.DSH_HOME
  const previousAppData = process.env.APPDATA
  process.env.DSH_HOME = path.join(tmp, 'dsh')
  process.env.APPDATA = path.join(tmp, 'appdata')
  try {
    const result = discover(tmp)
    assert.ok(Array.isArray(result))
    assert.equal(result.length, 3)
    assert.deepEqual(result.map((r) => r.provider), ['codex', 'claude', 'gemini'])
    // 三家都没登录 → missing，走设置页一键登录（或本机 CLI）
    assert.ok(result.every((r) => r.status === 'missing' && r.importable === false))
    assert.ok(result[0].note.includes('codex login'))
    assert.ok(result[1].note.includes('claude login'))
    // Gemini 已切到 Antigravity：一键登录提示，不再让人跑停服的 gemini auth login
    assert.equal(result[2].label.includes('Antigravity'), true)
    assert.ok(result[2].note.includes('一键登录'))
    assert.ok(!result[2].note.includes('gemini auth login'), '不该再让人去跑停服的 gemini auth login')
  } finally {
    if (previousDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDsh
    if (previousAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previousAppData
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('桌面端扫描：WorkBuddy 令牌 / WorkBuddy 桌面库（精简版不再检测 Qoder / TRAE）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-desktop-scan-'))
  const previousDsh = process.env.DSH_HOME
  const previousAppData = process.env.APPDATA
  const dsh = path.join(tmp, 'dsh')
  const appData = path.join(tmp, 'appdata')
  fs.mkdirSync(path.join(dsh), { recursive: true })
  fs.mkdirSync(path.join(tmp, '.workbuddy-ai'), { recursive: true })
  fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(tmp, '.claude', '.credentials.json'), '{ not json')
  fs.writeFileSync(
    path.join(dsh, 'workbuddy-auth.json'),
    JSON.stringify({ accessToken: 'SECRET-TOKEN', nickname: 'tester', expiresAt: 2000000000000 }),
  )
  fs.writeFileSync(path.join(tmp, '.workbuddy-ai', 'workbuddy.db'), '')
  process.env.DSH_HOME = dsh
  process.env.APPDATA = appData
  try {
    const rows = desktopCandidates(tmp)
    const byProvider = Object.fromEntries(rows.map((r) => [r.provider, r]))
    assert.equal(byProvider['workbuddy-cn'].kind, 'builtin')
    assert.equal(byProvider['workbuddy-cn'].importable, false)
    assert.equal(byProvider['workbuddy-cn'].account, 'tester')
    assert.equal(byProvider['workbuddy-desktop'].kind, 'desktop')
    assert.equal(byProvider['qoder-desktop'], undefined)
    assert.equal(byProvider['trae-desktop'], undefined)
    assert.equal(JSON.stringify(rows).includes('SECRET-TOKEN'), false)

    const all = discover(tmp)
    assert.ok(all.some((r) => r.provider === 'workbuddy-cn'))
    assert.equal(all.find((r) => r.provider === 'claude').status, 'invalid')
    assert.equal(all.find((r) => r.provider === 'codex').status, 'missing')
  } finally {
    if (previousDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDsh
    if (previousAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previousAppData
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('消息展平：system/user/tool 合并', async () => {
  const out = await flattenMessages({
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'tool', content: [{ type: 'text', text: 'file content' }], toolCallId: 't1' },
    ],
  })
  assert.deepEqual(out.map((m) => m.role), ['system', 'user', 'user'])
  assert.ok(out[2].text.includes('工具结果'))
})

test('三种请求体构造各自带上关键字段', async () => {
  const opts = { model: 'm', system: 'sys', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const mapped = await flattenMessages(opts)
  const claude = buildClaudeBody(opts, { mapped, maxTokens: 100 })
  assert.equal(claude.system, 'sys')
  assert.equal(claude.max_tokens, 100)
  const responses = buildResponsesBody(opts, { mapped })
  assert.equal(responses.store, false)
  assert.equal(responses.input[0].content[0].type, 'input_text')
  const gemini = buildGeminiBody(opts, { mapped, project: 'p1', maxTokens: 100 })
  assert.equal(gemini.project, 'p1')
  assert.equal(gemini.model, 'm')
  assert.equal(gemini.userAgent, 'antigravity')
  assert.ok(/^agent\//.test(gemini.requestId))
  assert.equal(gemini.request.contents[0].role, 'user')
})

test('DEFAULT_MODELS 覆盖三家订阅', () => {
  assert.ok(DEFAULT_MODELS.codex.length > 0)
  assert.ok(DEFAULT_MODELS.claude.length > 0)
  assert.ok(DEFAULT_MODELS.gemini.length > 0)
})

test('Claude SSE → StreamChunk，并上报缓存读取/写入', async () => {
  const response = sseResponse([
    'event: message_start',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0,"cache_read_input_tokens":800,"cache_creation_input_tokens":50}}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"世界"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}',
  ])
  const { chunks, text, usage } = await collect(parseClaudeStream(response, {}))
  assert.equal(text, '你好世界')
  assert.ok(chunks.includes('text-delta') && chunks.includes('usage') && chunks.includes('finish'))
  assert.equal(usage.inputTokens, 10)
  assert.equal(usage.outputTokens, 5)
  assert.equal(usage.cacheReadTokens, 800)
  assert.equal(usage.cacheWriteTokens, 50)
  assert.equal(usage.totalTokens, 865)
})

test('Responses SSE → StreamChunk，并上报 cached_tokens', async () => {
  const response = sseResponse([
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"你"}',
    '',
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"好"}',
    '',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":8,"output_tokens":2,"input_tokens_details":{"cached_tokens":6}}}}',
  ])
  const { text, usage } = await collect(parseResponsesStream(response, {}))
  assert.equal(text, '你好')
  assert.equal(usage.inputTokens, 2)
  assert.equal(usage.outputTokens, 2)
  assert.equal(usage.cacheReadTokens, 6)
  assert.equal(usage.totalTokens, 10)
})

test('Gemini SSE → StreamChunk，展开 Antigravity 的 response 外层并上报缓存', async () => {
  const response = sseResponse([
    'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Gem"}]}}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"cachedContentTokenCount":2}},"traceId":"t1"}',
    '',
    'data: {"response":{"candidates":[{"content":{"parts":[{"text":"ini"}]}}]},"traceId":"t2"}',
  ])
  const { text, usage } = await collect(parseGeminiStream(response, {}))
  assert.equal(text, 'Gemini')
  assert.equal(usage.inputTokens, 3)
  assert.equal(usage.outputTokens, 2)
  assert.equal(usage.cacheReadTokens, 2)
  assert.equal(usage.totalTokens, 7)
})

test('Gemini SSE 兼容老格式（无 response 外层），thought 块走 reasoning 不当正文', async () => {
  const response = sseResponse([
    'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"想一想"},{"text":"答案"}]}}]}',
  ])
  const chunks = []
  let text = ''
  let reasoning = ''
  for await (const chunk of parseGeminiStream(response, {})) {
    chunks.push(chunk.type)
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'reasoning-delta') reasoning += chunk.text
  }
  assert.equal(reasoning, '想一想')
  assert.equal(text, '答案')
  assert.ok(chunks.includes('reasoning-delta'))
})

test('订阅账号持久化：原子写与读取', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sub-store-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = tmp
  try {
    assert.deepEqual(readSubscriptions(), [])
    writeSubscriptions([{ id: 'a', provider: 'claude' }])
    assert.equal(readSubscriptions()[0].provider, 'claude')
    writeSubscriptions([])
    assert.deepEqual(readSubscriptions(), [])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('图片传输：三家 wire 各自的图片格式（Claude base64 / Codex input_image / Gemini inlineData）', async () => {
  const PNG = 'data:image/png;base64,QUJD'
  const opts = {
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png' } },
      ],
    }],
  }
  const resolveImage = async () => PNG
  const mapped = await flattenMessages(opts, { resolveImage })
  assert.deepEqual(mapped[0].images, [PNG])

  // Claude：image source base64
  const claude = buildClaudeBody(opts, { mapped, maxTokens: 100 })
  assert.deepEqual(claude.messages[0].content[0], {
    type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' },
  })
  assert.equal(claude.messages[0].content[1].text, '看图')

  // Codex：input_image + data URL
  const responses = buildResponsesBody(opts, { mapped })
  assert.deepEqual(responses.input[0].content[0], { type: 'input_image', image_url: PNG })
  assert.equal(responses.input[0].content[1].type, 'input_text')

  // Gemini：inlineData
  const gemini = buildGeminiBody(opts, { mapped, project: 'p1', maxTokens: 100 })
  assert.deepEqual(gemini.request.contents[0].parts[0], { inlineData: { mimeType: 'image/png', data: 'QUJD' } })
  assert.equal(gemini.request.contents[0].parts[1].text, '看图')

  // 无图消息：content/parts 与旧版形状一致（协议漂移最小化）
  const plainMapped = await flattenMessages({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  assert.equal(plainMapped[0].images, undefined)
  assert.deepEqual(buildResponsesBody({ model: 'm' }, { mapped: plainMapped }).input[0].content, [{ type: 'input_text', text: 'hi' }])
})

test('图片传输：没有解析器时报人话错误，不静默丢图', async () => {
  const { loadDshLlm } = await import('../lib/dsh-llm.js')
  const { LlmError } = await loadDshLlm()
  await assert.rejects(
    () => flattenMessages({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] }],
    }),
    (error) => error instanceof LlmError && error.code === 'IMAGE_UNAVAILABLE',
  )
})
