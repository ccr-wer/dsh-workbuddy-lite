import test from 'node:test'
import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'

import {
  TRAE_V3,
  availableToolsV3,
  buildTraeV3Body,
  buildTraeV3Request,
  deriveTraeV3Device,
  encryptTraeV3Body,
  supportsTraeAgentV3,
} from '../lib/trae-agent-v3.js'
import { parseTraeEvent, traeChunksFromText } from '../lib/ide-stream.js'
import { IdeAdapter } from '../lib/ide-adapter.js'

/** 测试侧解密，验证请求体确实按桌面端格式加密且可还原。 */
function decryptRequest(req) {
  const buf = Buffer.from(req.body, 'base64')
  const nonce = buf.subarray(0, 12)
  const sealed = buf.subarray(12)
  const tag = sealed.subarray(sealed.length - 16)
  const ciphertext = sealed.subarray(0, sealed.length - 16)
  const key = Buffer.from(TRAE_V3.baseKeyHex, 'hex')
  const pin = Buffer.from(req.headers['X-Request-Pin'], 'hex')
  for (let i = 0; i < 8; i += 1) key[i] ^= pin[i]
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(Buffer.from(req.headers['X-Requested-At'], 'ascii'))
  decipher.setAuthTag(tag)
  return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'))
}

test('TRAE agent-v3：只有国内版切新通道，国际版仍走旧协议', () => {
  assert.equal(supportsTraeAgentV3('trae-cn'), true)
  assert.equal(supportsTraeAgentV3('trae-global'), false)
})

test('TRAE agent-v3：请求体 AES-256-GCM 加密且带齐准入头', () => {
  const cred = { token: 'tok-secret', uid: '1747545184025248' }
  const req = buildTraeV3Request({
    model: 'glm-5.4',
    system: '你是简洁的助手',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    maxTokens: 999999,
  }, cred)

  assert.equal(req.url, `${TRAE_V3.origin}${TRAE_V3.path}`)
  assert.equal(req.url, 'https://api5-normal.mchost.guru/api/agent/v3/create_agent_task')
  // 密文里不能出现明文
  assert.ok(!req.body.includes('你好'))
  assert.match(req.headers['X-Request-Pin'], /^[0-9a-f]{16}$/)
  assert.match(req.headers['X-Requested-At'], /^\d+$/)
  assert.ok(req.headers['X-Helios'].startsWith('1:'))
  assert.ok(req.headers['X-Medusa'].startsWith('m'))
  assert.equal(req.headers['X-Uid'], cred.uid)
  assert.equal(req.headers.Authorization, `Cloud-IDE-JWT ${cred.token}`)

  const body = decryptRequest(req)
  assert.equal(body.function, 'solo_agent')
  assert.equal(body.agent_version, 'v3')
  assert.equal(body.config_name, 'glm-5.4')
  assert.equal(body.model_name, 'glm-5.4')
  assert.equal(body.max_tokens, 32768)
  const vars = JSON.parse(body.render_context.variables)
  assert.equal(vars.powered_by, 'glm-5.4')
  assert.equal(vars.custom_agent_prompt, '你是简洁的助手')
  assert.match(vars.input, /"role":"user"/)
  assert.match(vars.input, /你好/)
  // 准入要求：至少 16 个非空条目
  assert.ok(body.available_tool_list.length >= 16)
  assert.ok(body.available_tool_list.every((n) => typeof n === 'string' && n.length > 0))
})

test('TRAE agent-v3：工具声明成 client MCP server，available_tool_list 不截断', () => {
  const tools = Array.from({ length: 20 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: `第 ${i} 个工具`,
      parameters: { type: 'object', properties: { a: { type: 'string' } } },
    },
  }))
  const body = buildTraeV3Body({ model: 'glm-5.4', messages: [{ role: 'user', content: 'hi' }], tools })
  assert.equal(body.mcp_tool_list.length, 1)
  assert.equal(body.mcp_tool_list[0].server_name, 'client')
  assert.equal(body.mcp_tool_list[0].tools.length, 20)
  assert.equal(body.mcp_tool_list[0].tools[0].input_schema, '{"type":"object","properties":{"a":{"type":"string"}}}')
  assert.deepEqual(body.mcp_tool_name.client, tools.map((t) => t.function.name))
  // 20 > 16：全部保留，不能截断（截断会触发 U002）
  assert.equal(body.available_tool_list.length, 20)
  assert.deepEqual(body.available_tool_list, tools.map((t) => t.function.name))

  // 少于 16 个时补占位
  const padded = availableToolsV3(['echo'])
  assert.equal(padded.length, 16)
  assert.equal(padded[0], 'echo')
  assert.ok(padded.slice(1).every((n) => n.startsWith('__trae_client_tool_slot_')))
})

test('TRAE agent-v3：历史工具调用 / 图片 / 私有 block 拍平规则', () => {
  const body = buildTraeV3Body({
    model: 'glm-5.4',
    messages: [
      { role: 'user', content: '看这个' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '内部思考不该重放' },
          { type: 'text', text: '我来调用工具' },
          { type: 'tool-call', id: 'c1', name: 'echo', arguments: '{"x":1}' },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: '工具结果' }] },
      {
        role: 'user',
        content: [
          { type: 'image', attachment: { name: 'shot.png', mediaType: 'image/png' } },
          { type: 'text', text: '看图' },
        ],
      },
    ],
  })
  const vars = JSON.parse(body.render_context.variables)
  const lines = vars.input.split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 4)
  assert.equal(lines[0].role, 'user')
  const assistant = lines[1]
  assert.equal(assistant.content, '我来调用工具')
  assert.deepEqual(assistant.tool_calls, [{ id: 'c1', name: 'echo', arguments: '{"x":1}' }])
  assert.ok(!vars.input.includes('内部思考不该重放'))
  assert.equal(lines[2].tool_call_id, 'c1')
  assert.equal(lines[2].content, '工具结果')
  assert.match(lines[3].content, /\[图片未随请求发送：shot\.png（image\/png）\]/)
  assert.match(lines[3].content, /看图/)
})

test('TRAE agent-v3 SSE：thought 的答案片段 / run_mcp 拆包 / turn_completion', async () => {
  const sse = [
    'event: thought', 'data: {"reasoning_content":"想","thought":""}', '',
    'event: thought', 'data: {"reasoning_content":"","thought":"OK"}', '',
    'event: tool_call', 'data: {"toolcall_id":"tc1","tool_name":"run_mcp","arguments":"{\\"tool_name\\":\\"read\\",\\"args\\":{\\"path\\":\\"a.txt\\"}}"}', '',
    'event: token_usage', 'data: {"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}', '',
    'event: token_usage', 'data: {"prompt_tokens":20,"completion_tokens":3,"total_tokens":23}', '',
    'event: turn_completion', 'data: {"task_completion":true}', '',
  ].join('\n')
  const chunks = []
  for await (const c of traeChunksFromText(sse, { accumulateUsage: true })) chunks.push(c)
  assert.equal(chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join(''), '想')
  assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'OK')
  const toolStart = chunks.find((c) => c.type === 'block-start' && c.blockType === 'tool-call')
  const blockEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.equal(chunks.find((c) => c.type === 'tool-call-delta').name, 'read')
  assert.equal(blockEnd.block.name, 'read')
  assert.equal(blockEnd.block.arguments, '{"path":"a.txt"}')
  assert.equal(blockEnd.block.id, 'tc1')
  assert.ok(toolStart)
  const usage = chunks.find((c) => c.type === 'usage').usage
  assert.equal(usage.inputTokens, 30)
  assert.equal(usage.outputTokens, 5)
  assert.equal(usage.totalTokens, 35)
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
})

test('TRAE agent-v3 SSE 解析：thought/tool_call/turn_completion 单帧', () => {
  assert.deepEqual(parseTraeEvent({ event: 'thought', data: '{"reasoning_content":"r","thought":"t"}' }), {
    type: 'output', content: 't', reasoning: 'r', toolCalls: null,
  })
  const call = parseTraeEvent({ event: 'tool_call', data: '{"tool_call_id":"x","tool_name":"f","arguments":{"a":1}}' })
  assert.deepEqual(call.toolCalls, [{
    index: 0, id: 'x', type: 'function', function: { name: 'f', arguments: '{"a":1}' },
  }])
  assert.equal(parseTraeEvent({ event: 'turn_completion', data: '{"task_completion":true}' }).type, 'done')
  const nested = parseTraeEvent({ event: 'token_usage', data: '{"usage":{"prompt_tokens":5,"completion_tokens":2}}' })
  assert.equal(nested.type, 'usage')
  assert.equal(nested.usage.inputTokens, 5)
})

test('TRAE adapter：国内版请求新通道并解密后保留工具/消息', async () => {
  const seen = []
  const sse = [
    'event: thought', 'data: {"reasoning_content":"","thought":"OK"}', '',
    'event: token_usage', 'data: {"prompt_tokens":5,"completion_tokens":1,"total_tokens":6}', '',
    'event: turn_completion', 'data: {}', '',
  ].join('\n')
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init })
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const adapter = new IdeAdapter({
    getCredential: () => ({ id: 'a1', uid: 'u1', token: 'tok' }),
    fetchImpl,
    logger: { warn() {} },
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'trae-cn',
    model: 'glm-5.4',
    system: '系统提示',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    tools: [{ type: 'function', function: { name: 'echo', parameters: { type: 'object' } } }],
    maxTokens: 64,
  })) chunks.push(chunk)
  assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'OK')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, 'https://api5-normal.mchost.guru/api/agent/v3/create_agent_task')
  assert.equal(seen[0].init.method, 'POST')
  assert.ok(seen[0].init.headers['X-Helios'])
  assert.ok(seen[0].init.headers['X-Medusa'])
  const body = decryptRequest({ body: seen[0].init.body, headers: seen[0].init.headers })
  assert.equal(body.model_name, 'glm-5.4')
  assert.equal(body.max_tokens, 64)
  assert.ok(body.available_tool_list.includes('echo'))
  assert.equal(body.mcp_tool_list[0].tools[0].name, 'echo')
  const vars = JSON.parse(body.render_context.variables)
  assert.equal(vars.custom_agent_prompt, '系统提示')
})

test('TRAE adapter：国际版仍请求旧端点（不被国内版新通道误伤）', async () => {
  const seen = []
  const sse = [
    'event: output', 'data: {"response":"hi"}', '',
    'event: done', 'data: {"finish_reason":"stop"}', '',
  ].join('\n')
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init })
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const adapter = new IdeAdapter({
    getCredential: () => ({ id: 'g1', uid: 'u2', token: 'tok2' }),
    fetchImpl,
    logger: { warn() {} },
  })
  for await (const _ of adapter.stream({
    provider: 'trae-global',
    model: 'glm-5.4',
    messages: [{ role: 'user', content: 'hi' }],
  })) { /* consume */ }
  assert.equal(seen[0].url, 'https://core-normal.traeapi.us/api/agent/v3/llm_utils_chat')
  assert.equal(typeof seen[0].init.body, 'string')
  assert.match(seen[0].init.body, /"function":"solo_work_remote"/)
})

test('TRAE agent-v3：设备身份稳定且符合格式', () => {
  const a = deriveTraeV3Device('1747545184025248')
  const b = deriveTraeV3Device('1747545184025248')
  const c = deriveTraeV3Device('other')
  assert.deepEqual(a, b)
  assert.notDeepEqual(a, c)
  assert.match(a.deviceId, /^\d{15}$/)
  assert.match(a.machineId, /^[0-9a-f]{64}$/)
  // 加密函数本身每次 salt/nonce 不同，输出不可复现
  const x = encryptTraeV3Body('{"a":1}')
  const y = encryptTraeV3Body('{"a":1}')
  assert.notEqual(x.sealed, y.sealed)
  assert.notEqual(x.pin, y.pin)
})
