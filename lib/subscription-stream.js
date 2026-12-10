/**
 * 订阅平台的 SSE 流 → dsh StreamChunk。
 *
 * 三个订阅平台的流格式不同：
 *   - claude: Anthropic Messages SSE（message_start / content_block_delta / …）
 *   - codex:  OpenAI Responses SSE（response.output_text.delta / …）
 *   - gemini: Code Assist SSE（{"candidates":[...]}）
 *
 * 这里只做「流 → StreamChunk」这一个方向，块序号按首次出现单调递增。
 *
 * @module dsh-workbuddy/subscription-stream
 */

async function* sseEvents(response) {
  const reader = response.body?.getReader?.()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        if (line.startsWith('event:')) {
          // Anthropic 把事件名放在 event: 行，data: 行只有 JSON。
          const event = line.slice(6).trim()
          // 往后找这条事件对应的 data:
          let dataLine = ''
          for (;;) {
            const at = buffer.indexOf('\n')
            if (at < 0) break
            const next = buffer.slice(0, at).trim()
            buffer = buffer.slice(at + 1)
            if (!next) break
            if (next.startsWith('data:')) { dataLine = next.slice(5).trim(); break }
          }
          if (dataLine && dataLine !== '[DONE]') {
            try { yield { event, data: JSON.parse(dataLine) } } catch { /* 忽略畸形帧 */ }
          }
          continue
        }
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim()
          if (!payload || payload === '[DONE]') return
          try { yield { event: undefined, data: JSON.parse(payload) } } catch { /* 忽略畸形帧 */ }
        }
      }
    }
  } finally {
    reader.releaseLock?.()
  }
}

/** 共用的块管理器：保证 index 单调递增、block-end 带完整块。 */
function createBlockWriter() {
  let next = 0
  const blocks = new Map()
  const order = []

  const start = function* (key, blockType, extra = {}) {
    if (blocks.has(key)) return blocks.get(key)
    const block = { index: next++, blockType, text: '', ...extra }
    blocks.set(key, block)
    order.push(key)
    yield { type: 'block-start', index: block.index, blockType }
    return block
  }
  const finish = function* () {
    for (const key of order) {
      const block = blocks.get(key)
      if (!block || block.closed) continue
      block.closed = true
      if (block.blockType === 'text') yield { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
      else if (block.blockType === 'reasoning') yield { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
      else if (block.blockType === 'tool-call') yield { type: 'block-end', index: block.index, block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments || '{}' } }
    }
  }
  return { start, finish }
}

/** 非负有限整数；非法值归 0，避免 NaN 污染 dsh 的 token 投影。 */
function positiveInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * Anthropic Messages SSE → StreamChunk。
 */
export async function* parseClaudeStream(response, options) {
  const { start, finish } = createBlockWriter()
  let usage
  let stopReason = 'end_turn'

  for await (const { event, data } of sseEvents(response)) {
    if (options.signal?.aborted) break
    if (!data || typeof data !== 'object') continue

    if (event === 'message_start' && data.message?.usage) {
      const u = data.message.usage
      usage = { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 }
      // Anthropic 的 input_tokens 本身不含缓存，直接并列上报两个缓存桶。
      const cacheRead = positiveInt(u.cache_read_input_tokens)
      if (cacheRead > 0) usage.cacheReadTokens = cacheRead
      const cacheWrite = positiveInt(u.cache_creation_input_tokens)
      if (cacheWrite > 0) usage.cacheWriteTokens = cacheWrite
    }
    if (event === 'message_delta') {
      if (data.delta?.stop_reason) stopReason = data.delta.stop_reason
      if (data.usage) usage = { ...(usage ?? {}), outputTokens: data.usage.output_tokens ?? usage?.outputTokens ?? 0 }
    }
    if (event === 'content_block_delta') {
      const delta = data.delta ?? {}
      const index = data.index ?? 0
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        const block = yield* start(`text:${index}`, 'text')
        block.text += delta.text
        yield { type: 'text-delta', index: block.index, text: delta.text }
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        const block = yield* start(`reason:${index}`, 'reasoning')
        block.text += delta.thinking
        yield { type: 'reasoning-delta', index: block.index, text: delta.thinking }
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const block = yield* start(`tool:${index}`, 'tool-call', { id: `tool_${index}`, name: '', arguments: '' })
        block.arguments += delta.partial_json
        yield { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: delta.partial_json, ...(block.name ? { name: block.name } : {}) }
      }
    }
    if (event === 'content_block_start' && data.content_block?.type === 'tool_use') {
      const index = data.index ?? 0
      const block = yield* start(`tool:${index}`, 'tool-call', { id: data.content_block.id, name: data.content_block.name, arguments: '' })
      yield { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: '', name: block.name }
    }
  }

  yield* finish()
  if (usage) yield { type: 'usage', usage: normalizeUsage(usage) }
  const kind = stopReason === 'tool_use' ? 'tool-calls' : stopReason === 'max_tokens' ? 'max-tokens' : 'stop'
  yield { type: 'finish', reason: { kind } }
}

/**
 * OpenAI Responses SSE → StreamChunk。
 * Codex 订阅走这个协议。
 */
export async function* parseResponsesStream(response, options) {
  const { start, finish } = createBlockWriter()
  let usage
  let completed = false

  for await (const { data } of sseEvents(response)) {
    if (options.signal?.aborted) break
    if (!data || typeof data !== 'object') continue
    const type = data.type ?? ''

    if (type === 'response.output_text.delta' && typeof data.delta === 'string') {
      const block = yield* start(`text:${data.output_index ?? 0}`, 'text')
      block.text += data.delta
      yield { type: 'text-delta', index: block.index, text: data.delta }
    } else if ((type === 'response.reasoning_summary_text.delta' || type === 'response.output_reasoning.delta')
      && typeof data.delta === 'string') {
      const block = yield* start(`reason:${data.output_index ?? 0}`, 'reasoning')
      block.text += data.delta
      yield { type: 'reasoning-delta', index: block.index, text: data.delta }
    } else if (type === 'response.function_call_arguments.delta' && typeof data.delta === 'string') {
      const key = data.item_id ?? `tool:${data.output_index ?? 0}`
      const block = yield* start(`tool:${key}`, 'tool-call', { id: data.item_id ?? key, name: '', arguments: '' })
      block.arguments += data.delta
      yield { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: data.delta, ...(block.name ? { name: block.name } : {}) }
    } else if (type === 'response.output_item.done' && data.item?.type === 'function_call') {
      const key = data.item.id ?? `tool:${data.output_index ?? 0}`
      const block = yield* start(`tool:${key}`, 'tool-call', { id: data.item.id, name: data.item.name, arguments: data.item.arguments ?? '' })
      block.arguments = data.item.arguments ?? block.arguments
    } else if (type === 'response.completed') {
      completed = true
      const u = data.response?.usage
      if (u) {
        // OpenAI Responses 的 input_tokens 是总输入，cached_tokens 是其中命中
        // 缓存的部分；dsh 要的是互不重叠的桶，所以这里先扣掉。
        const totalInput = positiveInt(u.input_tokens)
        const cacheRead = positiveInt(u.input_tokens_details?.cached_tokens
          ?? u.prompt_tokens_details?.cached_tokens)
        const cacheWrite = positiveInt(u.input_tokens_details?.cache_write_tokens
          ?? u.prompt_tokens_details?.cache_write_tokens)
        usage = {
          inputTokens: Math.max(0, totalInput - cacheRead - cacheWrite),
          outputTokens: positiveInt(u.output_tokens),
        }
        if (cacheRead > 0) usage.cacheReadTokens = cacheRead
        if (cacheWrite > 0) usage.cacheWriteTokens = cacheWrite
      }
    }
  }

  yield* finish()
  if (usage) yield { type: 'usage', usage: normalizeUsage(usage) }
  yield { type: 'finish', reason: { kind: completed ? 'stop' : 'stop' } }
}

/**
 * Antigravity / Gemini SSE → StreamChunk。
 *
 * 网关的每帧多包一层：{"response":{"candidates":[...],"usageMetadata":{...}},"traceId":"..."}。
 * 老 Gemini CLI 直接给 {"candidates":[...]}，两种都认。
 */
export async function* parseGeminiStream(response, options) {
  const { start, finish } = createBlockWriter()
  let usage

  for await (const { data: frame } of sseEvents(response)) {
    if (options.signal?.aborted) break
    if (!frame || typeof frame !== 'object') continue
    // 展开网关的 response 外层；没有就用帧本身（兼容老 Gemini CLI）。
    const data = frame.response && typeof frame.response === 'object' ? frame.response : frame
    if (data.usageMetadata) {
      const u = data.usageMetadata
      // Gemini 的 promptTokenCount 包含 cachedContentTokenCount，先拆成
      // “未命中输入 + 缓存读取”两个桶。
      const totalInput = positiveInt(u.promptTokenCount)
      const cacheRead = positiveInt(u.cachedContentTokenCount)
      usage = {
        inputTokens: Math.max(0, totalInput - cacheRead),
        outputTokens: positiveInt(u.candidatesTokenCount),
      }
      if (cacheRead > 0) usage.cacheReadTokens = cacheRead
    }
    const parts = data.candidates?.[0]?.content?.parts ?? []
    for (const part of parts) {
      // thought 块必须先判：它同样带 text，放后面会被当普通正文输出。
      if (part.thought === true && typeof part.text === 'string' && part.text) {
        const block = yield* start('reason:0', 'reasoning')
        block.text += part.text
        yield { type: 'reasoning-delta', index: block.index, text: part.text }
      } else if (typeof part.text === 'string' && part.text) {
        const block = yield* start('text:0', 'text')
        block.text += part.text
        yield { type: 'text-delta', index: block.index, text: part.text }
      } else if (part.functionCall) {
        const block = yield* start(`tool:${part.functionCall.name}`, 'tool-call', {
          id: `call_${Date.now()}`,
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        })
        yield { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: block.arguments, name: block.name }
      }
    }
  }

  yield* finish()
  if (usage) yield { type: 'usage', usage: normalizeUsage(usage) }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function normalizeUsage(u) {
  const out = {
    inputTokens: positiveInt(u.inputTokens),
    outputTokens: positiveInt(u.outputTokens),
  }
  const cacheRead = positiveInt(u.cacheReadTokens)
  if (cacheRead > 0) out.cacheReadTokens = cacheRead
  const cacheWrite = positiveInt(u.cacheWriteTokens)
  if (cacheWrite > 0) out.cacheWriteTokens = cacheWrite
  const total = out.inputTokens + cacheRead + cacheWrite + out.outputTokens
  if (total > 0) out.totalTokens = total
  return out
}
