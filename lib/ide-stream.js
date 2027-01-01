/**
 * TRAE SOLO 的 SSE → dsh StreamChunk。
 *
 * 国内版是命名事件（event: output / token_usage / done / error），国际版
 * 大部分帧只有 data: 没有 event:，所以这里按「有 event 用 event，没有就看
 * JSON 字段推断」处理，两版共用一条转换链。
 *
 * 块序号按首次出现单调递增：正文、思维链、每个 tool_call 各占一块。
 *
 * @module dsh-workbuddy/ide-stream
 */

import { traeV3ToolCalls } from './trae-agent-v3.js'

/** 增量 SSE 行解析：空行结束一个事件。 */
export class SseState {
  constructor() {
    this.event = ''
    this.data = ''
  }

  reset() {
    this.event = ''
    this.data = ''
  }

  scan(line) {
    const text = String(line ?? '').replace(/\r$/, '')
    if (text === '') {
      if (!this.event && !this.data) { this.reset(); return null }
      const out = { event: this.event.trim(), data: this.data }
      this.reset()
      return out
    }
    if (text.startsWith('event:')) this.event = text.slice(6).trim()
    else if (text.startsWith('data:')) this.data += text.slice(5).trimStart()
    return null
  }

  flush() {
    if (!this.event && !this.data) return null
    const out = { event: this.event.trim(), data: this.data }
    this.reset()
    return out
  }
}

/** 无 event: 时按字段推断事件类型（国际版）。 */
function inferEvent(json) {
  if (!json || typeof json !== 'object') return null
  if ('response' in json || 'reasoning_content' in json || 'tool_calls' in json) return 'output'
  if ('prompt_tokens' in json || 'completion_tokens' in json || 'total_tokens' in json) return 'token_usage'
  if ('finish_reason' in json && !('choices' in json)) return 'done'
  if (json.code !== undefined && json.message !== undefined) return 'error'
  return null
}

/**
 * TRAE 的 token_usage → dsh 的 TokenUsage。
 *
 * 上游字段是 `prompt_tokens` / `completion_tokens` / `cache_read_input_tokens`，
 * 而 dsh 的 `bucketsFrom()` 只读 `inputTokens` / `outputTokens`。原样透传会让
 * `uncachedInputTokens` 变成 `undefined`，累加后是 `NaN`，最终整个会话的
 * tokenUsage 投影校验失败 —— 表现就是「历史加载失败：received NaN」。
 *
 * 所以这里必须显式归一，并且保证两个必填字段一定是有限非负整数。
 */
function normalizeTraeUsage(json) {
  const int = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  const prompt = int(json.prompt_tokens)
  const outputTokens = int(json.completion_tokens)
  const cacheRead = int(json.cache_read_input_tokens)
  const cacheWrite = int(json.cache_creation_input_tokens)
  // dsh 的 inputTokens 是「未命中输入」；TRAE 的 prompt_tokens 是总输入，
  // 必须扣掉缓存读取/写入，否则看板命中率会被低估。
  const inputTokens = Math.max(0, prompt - cacheRead - cacheWrite)
  const usage = { inputTokens, outputTokens }
  usage.totalTokens = inputTokens + cacheRead + cacheWrite + outputTokens
  if (cacheRead > 0) usage.cacheReadTokens = cacheRead
  if (cacheWrite > 0) usage.cacheWriteTokens = cacheWrite
  const reasoning = int(json.reasoning_tokens)
  if (reasoning > 0) usage.reasoningTokens = reasoning
  return usage
}

/** 一个事件 → 归一化的输出片段。 */
export function parseTraeEvent(event) {
  const raw = String(event?.data ?? '').trim()
  if (!raw || raw === '[DONE]') return null
  let json
  try { json = JSON.parse(raw) } catch { return null }
  const kind = String(event.event ?? '').trim() || inferEvent(json)
  if (kind === 'output' || kind === 'message') {
    const content = typeof json.response === 'string'
      ? json.response
      : (typeof json.content === 'string' ? json.content : '')
    return {
      type: 'output',
      content,
      reasoning: typeof json.reasoning_content === 'string' ? json.reasoning_content : '',
      toolCalls: json.tool_calls ?? null,
    }
  }
  // agent-v3（create_agent_task）：thought 同时可能承载思考片段和最终答案
  // （末尾那个非空 `thought` 就是答案文本）。
  if (kind === 'thought') {
    return {
      type: 'output',
      content: typeof json.thought === 'string' ? json.thought : '',
      reasoning: typeof json.reasoning_content === 'string' ? json.reasoning_content : '',
      toolCalls: null,
    }
  }
  if (kind === 'tool_call') {
    return {
      type: 'output',
      content: '',
      reasoning: '',
      toolCalls: traeV3ToolCalls(json),
    }
  }
  if (kind === 'token_usage') {
    const src = json.usage && typeof json.usage === 'object' ? json.usage : json
    return { type: 'usage', usage: normalizeTraeUsage(src) }
  }
  if (kind === 'done' || kind === 'turn_completion' || kind === 'chat_done') {
    const finish = json.finish_reason ?? json.stop_reason ?? ''
    return { type: 'done', finishReason: String(finish) }
  }
  if (kind === 'error') {
    return { type: 'error', message: String(json.message ?? '上游错误'), code: json.code }
  }
  return null
}

/** 流式里多次 token_usage 累加（agent-v3 一次任务可能有多轮 LLM 消耗）。 */
function mergeUsage(a, b) {
  const sum = (key) => {
    if (!(key in a) && !(key in b)) return undefined
    return (Number(a[key]) || 0) + (Number(b[key]) || 0)
  }
  const merged = {
    inputTokens: sum('inputTokens') ?? 0,
    outputTokens: sum('outputTokens') ?? 0,
  }
  merged.totalTokens = sum('totalTokens') ?? (merged.inputTokens + merged.outputTokens)
  for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const value = sum(key)
    if (value > 0) merged[key] = value
  }
  return merged
}

/** 上游 tool_calls → OpenAI 形状（去掉 namespace / partial_arguments 等私有字段）。 */
function cleanTools(raw) {
  const arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : [])
  const out = []
  for (const call of arr) {
    if (!call || typeof call !== 'object') continue
    const next = { ...call }
    if (next.function_call) { next.function = next.function_call; delete next.function_call }
    if (next.function && typeof next.function === 'object') {
      delete next.function.namespace
      delete next.function.partial_arguments
      if (!String(next.function.name ?? '').trim()) delete next.function.name
    }
    if (!String(next.id ?? '').trim()) delete next.id
    if (!String(next.type ?? '').trim()) delete next.type
    out.push(next)
  }
  return out
}

/**
 * TRAE SSE 响应 → dsh StreamChunk 异步序列。
 * @param {Response} response
 */
export async function* traeChunks(response, { signal, accumulateUsage = false } = {}) {
  const reader = response?.body?.getReader?.()
  if (!reader) return
  const decoder = new TextDecoder()
  const state = new SseState()
  let buffer = ''
  let nextIndex = 0
  let textBlock
  let reasoningBlock
  const toolBlocks = new Map()
  const toolOrder = []
  let usage
  let finishReason = 'stop'
  let sawToolCall = false
  let upstreamError = null

  function* closeText() {
    if (!textBlock) return
    yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
    textBlock = undefined
  }
  function* closeReasoning() {
    if (!reasoningBlock) return
    yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
    reasoningBlock = undefined
  }

  function* consume(event) {
    const value = parseTraeEvent(event)
    if (!value) return
    if (value.type === 'usage') {
      if (!usage || !accumulateUsage) usage = value.usage
      else usage = mergeUsage(usage, value.usage)
      return
    }
    if (value.type === 'error') { upstreamError = value; return }
    if (value.type === 'done') {
      finishReason = sawToolCall ? 'tool-calls' : (value.finishReason || 'stop')
      return
    }
    if (value.reasoning) {
      if (!reasoningBlock) {
        reasoningBlock = { index: nextIndex++, text: '' }
        yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
      }
      reasoningBlock.text += value.reasoning
      yield { type: 'reasoning-delta', index: reasoningBlock.index, text: value.reasoning }
    }
    if (value.content) {
      yield* closeReasoning()
      if (!textBlock) {
        textBlock = { index: nextIndex++, text: '' }
        yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
      }
      textBlock.text += value.content
      yield { type: 'text-delta', index: textBlock.index, text: value.content }
    }
    if (value.toolCalls) {
      for (const call of cleanTools(value.toolCalls)) {
        const key = call.index ?? toolOrder.length
        let block = toolBlocks.get(key)
        if (!block) {
          yield* closeReasoning()
          yield* closeText()
          block = {
            index: nextIndex++,
            id: call.id ?? `call_${key}_${Date.now()}`,
            name: call.function?.name ?? '',
            arguments: '',
          }
          toolBlocks.set(key, block)
          toolOrder.push(block)
          sawToolCall = true
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        }
        if (call.id && !block.id) block.id = call.id
        if (call.function?.name && !block.name) block.name = call.function.name
        const argumentsDelta = call.function?.arguments ?? ''
        block.arguments += argumentsDelta
        const chunk = { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta }
        if (block.name) chunk.name = block.name
        yield chunk
      }
    }
  }

  try {
    while (true) {
      if (signal?.aborted) break
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let at
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        const event = state.scan(line)
        if (event) yield* consume(event)
      }
    }
    const tail = state.flush()
    if (tail) yield* consume(tail)
  } finally {
    reader.releaseLock?.()
  }

  yield* closeReasoning()
  yield* closeText()
  for (const block of toolOrder) {
    yield {
      type: 'block-end',
      index: block.index,
      block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments || '{}' },
    }
  }
  if (upstreamError) {
    // dsh 的 error finish 必须带 reason.failure；只给 message/code 会让内核读
    // `reason.failure.code` 时抛「Cannot read properties of undefined」。
    const upstreamCode = upstreamError.code
    const message = upstreamCode == null
      ? upstreamError.message
      : `${upstreamError.message}（上游 code=${upstreamCode}）`
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message, code: 'UPSTREAM_ERROR' },
      },
    }
    return
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: finishReason } }
}

/** 测试用：把整段 SSE 文本直接转换。 */
export async function* traeChunksFromText(text, opts = {}) {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(String(text ?? ''))
  let offset = 0
  const response = {
    body: {
      getReader() {
        return {
          async read() {
            if (offset >= bytes.length) return { done: true, value: undefined }
            const value = bytes.subarray(offset, offset + Math.min(4096, bytes.length - offset))
            offset += value.length
            return { done: false, value }
          },
          releaseLock() {},
        }
      },
    },
  }
  yield* traeChunks(response, opts)
}
