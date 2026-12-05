/**
 * usage 兜底：任何 adapter 产出的 usage 都要先过这里。
 *
 * dsh 的 `bucketsFrom()`（@deepseek-ai/dsh-token-meter）只读
 * `inputTokens` / `outputTokens`，而且投影状态要过
 * `z.number().int().nonnegative()` 校验。只要上游给了 `undefined`、`NaN`、
 * 字符串或负数字段，累加后整个会话的 tokenUsage 投影就会变成 `NaN`，
 * 表现为「历史加载失败：received NaN」，且是**持久性损坏** —— 坏值会写进
 * session 日志，之后每次加载都失败。
 *
 * 所以这里做最后一道闸：不管 adapter 写错字段名、漏字段还是给了脏值，
 * 出去前一定被归一成有限非负整数，绝不会把 NaN 传给 dsh。
 *
 * @module dsh-workbuddy/usage-guard
 */

/** 任意值 → 非负有限整数；不合法返回 undefined（不是 0，好区分「没有」和「是 0」）。 */
function toInt(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return undefined
    return Math.floor(value)
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) return undefined
    return Math.floor(n)
  }
  return undefined
}

/** 第一个能解析成合法整数的候选值。 */
function pick(...values) {
  for (const value of values) {
    const n = toInt(value)
    if (n !== undefined) return n
  }
  return undefined
}

/**
 * 归一化一条 usage。
 *
 * 同时认 dsh 的驼峰字段和 OpenAI / Anthropic / TRAE 的蛇形字段，
 * 这样即使某个 adapter 忘了做字段映射，兜底也能把它救回来。
 *
 * @param {unknown} usage - adapter 上报的原始 usage。
 * @returns {{inputTokens: number, outputTokens: number, totalTokens?: number,
 *   cacheReadTokens?: number, cacheWriteTokens?: number, reasoningTokens?: number} | undefined}
 *   归一后的 usage；完全无法识别时返回 undefined（调用方应丢弃这条）。
 */
export function sanitizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const raw = usage

  const inputTokens = pick(
    raw.inputTokens,
    raw.input_tokens,
    raw.prompt_tokens,
    raw.promptTokens,
  )
  const outputTokens = pick(
    raw.outputTokens,
    raw.output_tokens,
    raw.completion_tokens,
    raw.completionTokens,
  )
  // 两个必填字段一个都拿不到 → 这条 usage 没有意义，丢掉比伪造 0 更安全。
  if (inputTokens === undefined && outputTokens === undefined) return undefined

  const next = {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
  }

  const totalTokens = pick(raw.totalTokens, raw.total_tokens)
  next.totalTokens = totalTokens ?? next.inputTokens + next.outputTokens

  const cacheReadTokens = pick(
    raw.cacheReadTokens,
    raw.cache_read_input_tokens,
    raw.cache_read_tokens,
    raw.cached_tokens,
    raw.prompt_tokens_details?.cached_tokens,
  )
  if (cacheReadTokens !== undefined && cacheReadTokens > 0) next.cacheReadTokens = cacheReadTokens

  const cacheWriteTokens = pick(
    raw.cacheWriteTokens,
    raw.cache_creation_input_tokens,
    raw.cache_write_tokens,
  )
  if (cacheWriteTokens !== undefined && cacheWriteTokens > 0) next.cacheWriteTokens = cacheWriteTokens

  const reasoningTokens = pick(
    raw.reasoningTokens,
    raw.reasoning_tokens,
    raw.completion_tokens_details?.reasoning_tokens,
  )
  if (reasoningTokens !== undefined && reasoningTokens > 0) next.reasoningTokens = reasoningTokens

  return next
}

/**
 * 包一层 adapter，把 `stream()` 里所有 usage chunk 都过一遍 `sanitizeUsage()`。
 *
 * 在 `ctx.llm.registerAdapter()` 处统一套用，所以任何 adapter —— 包括以后新加的
 * —— 都绕不过这道闸，不需要各自记得写归一逻辑。
 *
 * 用 Proxy 而不是子类：adapter 上的私有方法（`#credential` 等）和后续新增的
 * 方法都能原样透传，dsh 也没有 `instanceof` 校验。
 *
 * 两个入口都要包：
 *   - `stream(options)`：直接调用。
 *   - `prepareCall(provider, model, signal)`：dsh 的 agent loop 走这条，
 *     基类实现是 `stream: (options) => this.stream(options)`，内部 `this` 是
 *     原对象，会绕过 Proxy —— 所以必须把返回的 stream 再包一次。
 *
 * @template T
 * @param {T} adapter
 * @returns {T}
 */
export function guardAdapter(adapter) {
  if (!adapter || typeof adapter.stream !== 'function') return adapter
  return new Proxy(adapter, {
    get(target, prop, receiver) {
      if (prop === 'stream') {
        return function guardedStream(options) {
          return guardStream(target.stream(options), options)
        }
      }
      if (prop === 'prepareCall') {
        return async function guardedPrepareCall(...args) {
          const prepared = await target.prepareCall(...args)
          if (!prepared || typeof prepared.stream !== 'function') return prepared
          return {
            ...prepared,
            stream: (options) => guardStream(prepared.stream(options), options),
          }
        }
      }
      const value = Reflect.get(target, prop, receiver)
      // 方法必须绑回原对象，否则 Proxy 拿不到实例字段 / 私有字段。
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * 逐条过滤 StreamChunk 里的 usage。
 *
 * 无法识别的 usage 直接丢弃，而不是补 0 —— 补 0 会让 dsh 认为这一轮真的
 * 消耗了 0 token，污染上下文压力估算；丢掉只是少一次采样，dsh 会沿用上一次。
 *
 * @param {AsyncIterable<object>} source
 * @param {object} [context] - 只用于错误信息里的定位。
 */
export async function* guardStream(source, context = {}) {
  for await (const chunk of source) {
    if (chunk?.type !== 'usage') {
      yield chunk
      continue
    }
    const usage = sanitizeUsage(chunk.usage)
    if (usage === undefined) {
      // 静默丢弃：上游偶尔会发空 usage 帧，不值得打断整轮对话。
      continue
    }
    yield { ...chunk, usage }
  }
}
