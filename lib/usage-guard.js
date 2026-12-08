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
 * 同时认 dsh 的驼峰字段和 OpenAI / Anthropic / Gemini / TRAE 的蛇形字段，
 * 这样即使某个 adapter 忘了做字段映射，兜底也能把它救回来。
 *
 * dsh 的 `bucketsFrom()` 把三个输入桶视为互不重叠：
 *   inputTokens（未命中）+ cacheReadTokens（命中）+ cacheWriteTokens（写入）
 * 所以 OpenAI 兼容的 `prompt_tokens` / Gemini 的 `promptTokenCount` 这种
 * “总 prompt”必须先扣掉缓存，否则看板会把缓存 token 重复算一遍，命中率被低估。
 * Anthropic 的 `input_tokens` 本身就不含缓存，不能再扣。
 *
 * @param {unknown} usage - adapter 上报的原始 usage。
 * @returns {{inputTokens: number, outputTokens: number, totalTokens?: number,
 *   cacheReadTokens?: number, cacheWriteTokens?: number, reasoningTokens?: number} | undefined}
 *   归一后的 usage；完全无法识别时返回 undefined（调用方应丢弃这条）。
 */
export function sanitizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const raw = usage

  const cacheReadTokens = pick(
    raw.cacheReadTokens,
    raw.cache_read_input_tokens,
    raw.cache_read_tokens,
    raw.cached_tokens,
    raw.prompt_tokens_details?.cached_tokens,
    raw.input_tokens_details?.cached_tokens,
    raw.cachedContentTokenCount,
  )
  const cacheWriteTokens = pick(
    raw.cacheWriteTokens,
    raw.cache_creation_input_tokens,
    raw.cache_write_tokens,
    raw.cache_creation_tokens,
  )

  // 只有“总 prompt”口径才需要扣缓存；dsh 的 inputTokens 与 Anthropic 的
  // input_tokens 都已经是未命中输入，不能再扣。
  const promptIsTotal = raw.inputTokens === undefined && (
    raw.prompt_tokens !== undefined
    || raw.promptTokens !== undefined
    || raw.promptTokenCount !== undefined
    || (raw.input_tokens !== undefined && raw.input_tokens_details !== undefined)
  )
  let inputTokens = pick(
    raw.inputTokens,
    raw.input_tokens,
    raw.prompt_tokens,
    raw.promptTokens,
    raw.promptTokenCount,
  )
  if (inputTokens !== undefined && promptIsTotal) {
    inputTokens = Math.max(0, inputTokens - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0))
  }

  const outputTokens = pick(
    raw.outputTokens,
    raw.output_tokens,
    raw.completion_tokens,
    raw.completionTokens,
    raw.candidatesTokenCount,
  )
  // 两个必填字段一个都拿不到 → 这条 usage 没有意义，丢掉比伪造 0 更安全。
  if (inputTokens === undefined && outputTokens === undefined) return undefined

  const next = {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
  }

  if (cacheReadTokens !== undefined && cacheReadTokens > 0) next.cacheReadTokens = cacheReadTokens
  if (cacheWriteTokens !== undefined && cacheWriteTokens > 0) next.cacheWriteTokens = cacheWriteTokens

  // 总 token 按互不重叠的三个输入桶 + 输出重新算，避免沿用上游“总 prompt”
  // 把缓存重复计入。reasoning 是 output 的子集，不另加。
  next.totalTokens = next.inputTokens + (next.cacheReadTokens ?? 0)
    + (next.cacheWriteTokens ?? 0) + next.outputTokens

  const reasoningTokens = pick(
    raw.reasoningTokens,
    raw.reasoning_tokens,
    raw.completion_tokens_details?.reasoning_tokens,
    raw.thoughtsTokenCount,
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
 * 同一个 Proxy 还顺手做**出站消息准备**（`prepareMessages`）：工具结果剪枝这类
 * 「发出去之前统一改一遍」的活，也应该只有一个入口，否则新接一个上游就会漏。
 * 处理函数必须是纯的（同样的 messages 一定产出同样的字节），否则前缀缓存会失效。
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
 * @param {object} [options]
 * @param {(messages: ReadonlyArray<object>) => ReadonlyArray<object>} [options.prepareMessages]
 *   出站消息变换；不传就不改。
 * @returns {T}
 */
export function guardAdapter(adapter, { prepareMessages } = {}) {
  if (!adapter || typeof adapter.stream !== 'function') return adapter

  /** 把 options 里的 messages 换掉；没有变换函数或没有 messages 就原样返回。 */
  const withPreparedMessages = (options) => {
    if (typeof prepareMessages !== 'function' || !options || !Array.isArray(options.messages)) return options
    const messages = prepareMessages(options.messages)
    // 处理函数没改动时返回同一个引用，省掉一次对象复制。
    return messages === options.messages ? options : { ...options, messages }
  }

  return new Proxy(adapter, {
    get(target, prop, receiver) {
      if (prop === 'stream') {
        return function guardedStream(options) {
          return guardStream(target.stream(withPreparedMessages(options)), options)
        }
      }
      if (prop === 'prepareCall') {
        return async function guardedPrepareCall(...args) {
          const prepared = await target.prepareCall(...args)
          if (!prepared || typeof prepared.stream !== 'function') return prepared
          return {
            ...prepared,
            stream: (options) => guardStream(prepared.stream(withPreparedMessages(options)), options),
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
