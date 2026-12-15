import assert from 'node:assert/strict'
import test from 'node:test'
import { buildBody, explainReject, mergeHeaders, sanitizeBrand, reasoningMeta, UNREADABLE_IMAGE_NOTE, TOOL_IMAGE_NOTE } from '../lib/adapter.js'

test('sanitizeBrand 把 DeepSeek Harness 换掉，别的字一字不动', async () => {
  assert.equal(sanitizeBrand('You are an AI agent powered by DeepSeek Harness.'), 'You are an AI agent powered by WorkBuddy.')
  assert.equal(sanitizeBrand('deepseek-harness 小写也换'), 'WorkBuddy 小写也换')
  assert.equal(sanitizeBrand('DeepSeek-Harness 连字符也换'), 'WorkBuddy 连字符也换')
  assert.equal(sanitizeBrand('工作目录 D:\\dsh-workbuddy 不受影响'), '工作目录 D:\\dsh-workbuddy 不受影响')
  assert.equal(sanitizeBrand(undefined), undefined)
})

test('mergeHeaders 不让归属头顶掉指纹头', async () => {
  const merged = mergeHeaders(
    { 'User-Agent': 'WorkBuddy/5.5.4', 'X-CodeBuddy-Request': '1' },
    { 'user-agent': 'deepseek-harness/0.2.2', 'x-trace-id': 'abc' },
  )
  assert.equal(merged['User-Agent'], 'WorkBuddy/5.5.4')
  assert.equal(merged['user-agent'], undefined)
  assert.equal(merged['X-CodeBuddy-Request'], '1')
  // 不撞名的归属头照带
  assert.equal(merged['x-trace-id'], 'abc')
})

test('buildBody 的系统提示词搬进 user，system 角色只留一句中性开场', async () => {
  const long = 'You are a coding agent powered by DeepSeek Harness. '.repeat(40)
  const body = await buildBody({ model: 'm', system: long, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })

  // 上游渠道校验认的是「system 里有一长段别家 Agent 的提示词」，所以这条必须是短的。
  assert.equal(body.messages.filter((m) => m.role === 'system').length, 1)
  assert.equal(body.messages[0].role, 'system')
  assert.ok(body.messages[0].content.length < 60)

  // 规范正文并进第一条 user，排在用户原话前面。
  const first = body.messages[1]
  assert.equal(first.role, 'user')
  assert.match(first.content, /^You are a coding agent powered by WorkBuddy/)
  assert.ok(first.content.endsWith('hi'))
  assert.ok(!body.messages.some((m) => m.role === 'system' && m.content.includes('coding agent')))
})

test('buildBody 首轮不是用户发言时，规范单独占一条 user', async () => {
  const body = await buildBody({
    model: 'm',
    system: '规范正文',
    messages: [{ role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '结果' }] }],
  })
  assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user', 'tool'])
  assert.equal(body.messages[1].content, '规范正文')
})

test('buildBody 把消息里夹带的 system 块也一起搬进 user', async () => {
  const body = await buildBody({
    model: 'm',
    system: '第一段',
    messages: [
      { role: 'system', content: [{ type: 'text', text: '第二段' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  })
  assert.equal(body.messages.filter((m) => m.role === 'system').length, 1)
  assert.match(body.messages[1].content, /第一段[\s\S]*第二段/)
})

test('buildBody 没有系统提示词时也以 system 打头（国际版硬要求）', async () => {
  const body = await buildBody({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  assert.equal(body.messages[0].role, 'system')
  assert.ok(body.messages[0].content.length > 0)
  assert.equal(body.messages[1].role, 'user')
  assert.equal(body.stream, true)
})

test('buildBody 只认 max_tokens，不认 maxTokens', async () => {
  const body = await buildBody({ model: 'm', system: 's', maxTokens: 512, messages: [] })
  assert.equal(body.max_tokens, 512)
  assert.equal(body.maxTokens, undefined)
})

test('buildBody 回放工具调用与工具结果', async () => {
  const body = await buildBody({
    model: 'm',
    system: 's',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '找文件' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '好的' },
          { type: 'tool-call', id: 'call_1', name: 'glob', arguments: '{"pattern":"**/*.js"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'a.js' }] },
    ],
    tools: [{ name: 'glob', description: '列文件', parameters: { type: 'object', properties: {} } }],
  })

  const assistant = body.messages.find((m) => m.role === 'assistant')
  assert.equal(assistant.tool_calls[0].id, 'call_1')
  assert.equal(assistant.tool_calls[0].function.name, 'glob')

  const tool = body.messages.find((m) => m.role === 'tool')
  assert.equal(tool.tool_call_id, 'call_1')
  assert.equal(tool.content, 'a.js')

  assert.equal(body.tools[0].function.name, 'glob')
})

test('buildBody 忽略 developer 块（工具声明始终全量下发）', async () => {
  const body = await buildBody({
    model: 'm',
    system: 's',
    messages: [
      { role: 'developer', content: [{ type: 'text', text: '工具表变了' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  })
  assert.equal(body.messages.some((m) => m.role === 'developer'), false)
})

test('buildBody 图片块：user 内容转 image_url 数组，纯文本保持字符串', async () => {
  const resolveImage = async (block) => `data:image/png;base64,${block.attachment.data}`
  const body = await buildBody({
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '这是什么' },
        { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', data: 'QUJD' } },
      ],
    }],
  }, { resolveImage })
  const user = body.messages.find((m) => m.role === 'user')
  assert.equal(Array.isArray(user.content), true)
  assert.deepEqual(user.content.map((p) => p.type), ['text', 'image_url'])
  assert.equal(user.content[1].image_url.url, 'data:image/png;base64,QUJD')

  // 无图消息仍是字符串 content（协议漂移最小化）
  const plain = await buildBody({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  assert.equal(typeof plain.messages[1].content, 'string')
})

test('buildBody 图片块：带图的 user 消息也能并进规范正文（数组 unshift）', async () => {
  const body = await buildBody({
    model: 'm',
    system: '规范正文',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', data: 'QUJD' } },
      ],
    }],
  }, { resolveImage: async (b) => `data:image/png;base64,${b.attachment.data}` })
  const first = body.messages[1]
  assert.equal(first.role, 'user')
  assert.equal(Array.isArray(first.content), true)
  assert.match(first.content[0].text, /^规范正文/)
  assert.equal(first.content[1].text, '看图')
  assert.equal(first.content[2].type, 'image_url')
})

test('buildBody 图片块：tool-result 里的图片抽成紧跟的 user 消息', async () => {
  const body = await buildBody({
    model: 'm',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '截图看看' }] },
      { role: 'tool', toolCallId: 'call_9', content: [
        { type: 'text', text: '截图完成' },
        { type: 'image', attachment: { attachmentId: 'a2', mediaType: 'image/jpeg', data: 'WFla' } },
      ] },
    ],
  }, { resolveImage: async (b) => `data:${b.attachment.mediaType};base64,${b.attachment.data}` })
  const tool = body.messages.find((m) => m.role === 'tool')
  assert.equal(tool.content, '截图完成')
  const follow = body.messages[body.messages.indexOf(tool) + 1]
  assert.equal(follow.role, 'user')
  assert.equal(follow.content[0].text, '工具返回的图片：')
  assert.equal(follow.content[1].image_url.url, 'data:image/jpeg;base64,WFla')
})

test('buildBody 图片块：没有解析器时给人话报错，不静默丢图', async () => {
  await assert.rejects(
    () => buildBody({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] }],
    }),
    /没有可用的图片解析器/,
  )
})

test('explainReject：11166 模型下线 → 点出替代模型并保留原文', () => {
  const detail = JSON.stringify({
    code: 11166,
    msg: 'model [gemini-4-argon] is offline since 2026-12-03 (replacement: gemini-3.5-flash)',
    requestId: 'a031eee1c856e1ef2092205786153ef3',
  })
  const text = explainReject(400, detail, 'C:/tmp/reject.json', 'gemini-4-argon')
  assert.match(text, /HTTP 400/)
  assert.match(text, /gemini-4-argon/)          // 原文保留
  assert.match(text, /上游建议换成 gemini-3\.5-flash/) // 提炼出替代模型
  assert.match(text, /已经被上游下线/)
  assert.match(text, /reject\.json/)            // 落盘路径
})

test('explainReject：11128 渠道校验给可操作提示；非 JSON 原文不动', () => {
  const blocked = explainReject(400, JSON.stringify({ code: 11128, msg: 'blocked' }))
  assert.match(blocked, /渠道校验拦截/)

  const plain = explainReject(502, 'Bad Gateway', undefined)
  assert.equal(plain, 'WorkBuddy 上游拒绝了请求（HTTP 502）：Bad Gateway')
})

/** 取出所有文本（字符串 content 与数组里的 text part 都算）。 */
function allText(body) {
  return body.messages.flatMap((m) => {
    if (typeof m.content === 'string') return [m.content]
    if (!Array.isArray(m.content)) return []
    return m.content.filter((p) => p.type === 'text').map((p) => p.text)
  })
}

test('历史图片只保留最近 N 张，更早的换成文字占位', async () => {
  const resolveImage = async (block) => `data:image/png;base64,${block.attachment.data}`
  const img = (data) => ({ type: 'image', attachment: { attachmentId: data, mediaType: 'image/png', data } })
  const messages = []
  for (const id of ['A', 'B', 'C', 'D', 'E']) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `看这张 ${id}` }, img(id)] })
  }
  const body = await buildBody({ messages }, { resolveImage, maxHistoryImages: 2 })

  const urls = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p.type === 'image_url')
    .map((p) => p.image_url.url)
  assert.equal(urls.length, 2, '只该带最近 2 张')
  assert.deepEqual(urls, ['data:image/png;base64,D', 'data:image/png;base64,E'])

  // 被丢掉的 3 张各自留下占位，且顺序不变
  const notes = allText(body).filter((t) => t.includes('图片已省略'))
  assert.equal(notes.length, 3)
})

test('历史图片上限可设 0：全部换成占位，不报错', async () => {
  const messages = [{
    role: 'user',
    content: [{ type: 'text', text: '看这张' }, { type: 'image', attachment: { attachmentId: 'a', data: 'QUJD' } }],
  }]
  const body = await buildBody({ messages }, { resolveImage: async () => 'data:image/png;base64,QUJD', maxHistoryImages: 0 })
  const flat = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  assert.equal(flat.filter((p) => p.type === 'image_url').length, 0)
  assert.ok(allText(body).some((t) => t.includes('图片已省略')))
})

test('工具结果里的图片也走同一个上限', async () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '先看旧的' }, { type: 'image', attachment: { attachmentId: 'old', data: 'OLD' } }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_image', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '结果' }, { type: 'image', attachment: { attachmentId: 'new', data: 'NEW' } }] },
  ]
  const body = await buildBody({ messages }, { resolveImage: async (b) => `data:image/png;base64,${b.attachment.data}`, maxHistoryImages: 1 })
  const urls = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p.type === 'image_url')
    .map((p) => p.image_url.url)
  assert.deepEqual(urls, ['data:image/png;base64,NEW'], '只保留最近那张（工具结果里的）')
})

test('图片读不出来（resolveImage 返回 null）→ 换成文字占位，整轮不失败', async () => {
  const messages = [{
    role: 'user',
    content: [{ type: 'text', text: '看这张' }, { type: 'image', attachment: { attachmentId: 'sha256:bad', mediaType: 'image/png' } }],
  }]
  const body = await buildBody({ messages }, { resolveImage: async () => null })
  const flat = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  assert.equal(flat.filter((p) => p.type === 'image_url').length, 0, '不该发空 data URL')
  assert.ok(allText(body).includes(UNREADABLE_IMAGE_NOTE), '要留下可读的占位说明')
  // 用户原话必须还在
  assert.ok(allText(body).some((t) => t.includes('看这张')))
})

test('只有部分图读不出来时，能读的照发，读不到的换占位', async () => {
  const messages = [{
    role: 'user',
    content: [
      { type: 'image', attachment: { attachmentId: 'sha256:ok', mediaType: 'image/png' } },
      { type: 'image', attachment: { attachmentId: 'sha256:bad', mediaType: 'image/png' } },
      { type: 'text', text: '两张图对比一下' },
    ],
  }]
  const resolveImage = async (block) => (block.attachment.attachmentId === 'sha256:ok' ? 'data:image/png;base64,QUJD' : null)
  const body = await buildBody({ messages }, { resolveImage })
  const flat = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  const urls = flat.filter((p) => p.type === 'image_url').map((p) => p.image_url.url)
  assert.deepEqual(urls, ['data:image/png;base64,QUJD'])
  assert.ok(allText(body).includes(UNREADABLE_IMAGE_NOTE))
})

test('工具结果里的图读不出来 → 也换占位，不整轮失败', async () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '读图' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_image', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '结果' }, { type: 'image', attachment: { attachmentId: 'sha256:bad' } }] },
  ]
  const body = await buildBody({ messages }, { resolveImage: async () => null })
  const flat = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  assert.equal(flat.filter((p) => p.type === 'image_url').length, 0)
  assert.ok(allText(body).includes(TOOL_IMAGE_NOTE), '工具图用专门占位，不提示用户重新附加')
  // 工具消息本身仍然完整
  assert.ok(body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1'))
})

test('并行工具的多个结果必须连续，中间不许插图片 user 消息（上游 11148）', async () => {
  const image = { type: 'image', attachment: { attachmentId: 'sha256:shot', mediaType: 'image/png' } }
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'A', name: 'read_image', arguments: '{}' }, { type: 'tool-call', id: 'B', name: 'read_image', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'A', content: [{ type: 'text', text: '结果 A' }, image] },
    { role: 'tool', toolCallId: 'B', content: [{ type: 'text', text: '结果 B' }, image] },
    { role: 'user', content: [{ type: 'text', text: '看清了吗' }] },
  ]
  const body = await buildBody({ messages }, { resolveImage: async () => 'data:image/png;base64,QUJD' })
  const roles = body.messages.map((m) => `${m.role}${m.tool_call_id ? ':' + m.tool_call_id : ''}`)
  // 两条 tool 必须紧挨着；图片消息只能出现在它们之后
  const ia = roles.findIndex((r) => r === 'tool:A')
  const ib = roles.findIndex((r) => r === 'tool:B')
  assert.equal(ib, ia + 1, `工具结果被别的消息隔开了：${roles.join(' → ')}`)
  assert.ok(body.messages.slice(0, ib + 1).every((m) => m.role !== 'user'), '结果之前不该有 user')
  // 攒着的图片在两条结果之后才出现，且合并成一条
  const imgAfter = body.messages.slice(ib + 1).filter((m) => m.role === 'user'
    && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))
  assert.equal(imgAfter.length, 1, '两张工具图片应合并成一条 user 消息')
  assert.equal(imgAfter[0].content.filter((p) => p.type === 'image_url').length, 2)
})

test('读取失败的图片也不许插在并行工具结果中间', async () => {
  const image = { type: 'image', attachment: { attachmentId: 'sha256:bad', mediaType: 'image/png' } }
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'A', name: 'read_image', arguments: '{}' }, { type: 'tool-call', id: 'B', name: 'read_image', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'A', content: [{ type: 'text', text: '结果 A' }, image] },
    { role: 'tool', toolCallId: 'B', content: [{ type: 'text', text: '结果 B' }, image] },
  ]
  const body = await buildBody({ messages }, { resolveImage: async () => null })
  const roles = body.messages.map((m) => m.role + (m.tool_call_id ? ':' + m.tool_call_id : ''))
  const ia = roles.indexOf('tool:A')
  const ib = roles.indexOf('tool:B')
  assert.equal(ib, ia + 1, `工具结果被占位消息隔开了：${roles.join(' → ')}`)
  // 占位消息在末尾，没插进结果之间
  const tail = body.messages[body.messages.length - 1]
  assert.equal(tail.role, 'user')
  // 两张图各留一个占位，但都在同一条消息里（不在结果之间）
  const notes = allText(body).filter((t) => t.includes('读取失败'))
  assert.equal(notes.length, 2)
  assert.equal(tail.content.filter((p) => p.type === 'text' && p.text.includes('读取失败')).length, 2)
})

test('单个工具结果带图：图片仍在该结果之后、下一条消息之前', async () => {
  const image = { type: 'image', attachment: { attachmentId: 'sha256:one', mediaType: 'image/png' } }
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'A', name: 'read_image', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'A', content: [{ type: 'text', text: '结果 A' }, image] },
    { role: 'user', content: [{ type: 'text', text: '然后呢' }] },
  ]
  const body = await buildBody({ messages }, { resolveImage: async () => 'data:image/png;base64,QUJD' })
  const roles = body.messages.map((m) => m.role)
  const iTool = roles.indexOf('tool')
  assert.equal(roles[iTool + 1], 'user', '图片消息应紧跟单个工具结果')
  assert.ok(body.messages[iTool + 1].content.some((p) => p.type === 'image_url'))
})

test('reasoningMeta：多档位映射成 DSH 的 efforts + defaultEffort，单档位不暴露', async () => {
  const meta = reasoningMeta({ efforts: ['low', 'high', 'max'], defaultEffort: 'high' })
  assert.deepEqual(meta, {
    efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }, { id: 'max', name: '极致' }],
    defaultEffort: 'high',
  })
  // 五档位（MiniMax-M4 / GPT-6 系列）也都有中文名
  const five = reasoningMeta({ efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' })
  assert.deepEqual(five.efforts.map((e) => e.name), ['低', '中', '高', '超高', '极致'])
  // 单档位（Hy4 / auto）不暴露：宿主会多出一个只有一项的菜单
  assert.equal(reasoningMeta({ efforts: ['high'], defaultEffort: 'high' }), undefined)
  assert.equal(reasoningMeta(undefined), undefined)
  // 未知 id 原样保留；defaultEffort 不在档位里就丢掉
  assert.deepEqual(
    reasoningMeta({ efforts: ['low', 'weird'], defaultEffort: 'nope' }).efforts,
    [{ id: 'low', name: '低' }, { id: 'weird', name: 'weird' }],
  )
  assert.equal(reasoningMeta({ efforts: ['low', 'high'], defaultEffort: 'nope' }).defaultEffort, undefined)
})

test('buildBody：reasoningEffort 透传为上游 reasoning_effort，未选时不发', async () => {
  const body = await buildBody({ model: 'm', reasoningEffort: 'max', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  assert.equal(body.reasoning_effort, 'max')
  const plain = await buildBody({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  assert.equal('reasoning_effort' in plain, false)
})
