/**
 * 工具结果剪枝（把超长的 tool 消息在中段挖掉，只留头尾）。
 *
 * 为什么要在插件侧再做一次：dsh 自己已经有
 * `@deepseek-ai/dsh-compaction-tool-result-pruner`（阈值 8192 / 头 4096 / 尾 1024），
 * 但它**只在 compaction 触发时才跑** —— 也就是 context pressure 或 overflow 那一刻。
 * 代价是：等到临界点才回头改写一条早期的工具结果，会让它后面**整段前缀缓存失效**，
 * 那一次请求要按全价重算。
 *
 * 这里改成「每条工具结果一进来就剪」：因为剪枝是**纯函数**（只看这条消息自己的
 * 内容，不看位置、不看时间、不看会话长度），同一段内容每轮算出来的字节完全一样，
 * 前缀天然稳定 —— 缓存既不会失效，也不需要真的改写会话日志。
 *
 * 和 dsh 的关系：**算法和 marker 完全一样，默认预算比它宽松**（16384 / 12288 / 4000
 * 对 8192 / 4096 / 1024）。宽松是刻意的 —— 默认配置优先保证不伤质量，只剪真正的
 * 异常值；代价是宿主 compaction 时再剪一遍会真的改变字节，那一次会产生一次前缀重读
 * （一次性，不是每轮）。想要「宿主再剪也字节不变」就把预算调回 8192/4096/1024。
 *
 * @module dsh-workbuddy/tool-result-prune
 */

/** 与 dsh `PRUNE_MARKER` 保持同一句，模型看到的省略标记只有一种。 */
export const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

/**
 * 默认预算：只剪「正常偏大以上」的结果。
 *
 * 依据是本机 5,636 条工具结果的真实分布：中位数 445 字符、90 分位 5,671、
 * 99 分位 14,502。取 16384 当阈值意味着只有约 0.7% 的结果会被动到 ——
 * 8K～16K 这一档（正常的大文件读取）一律不碰，剪完还保留 1.6 万字符。
 *
 * 注意 `headChars + marker + tailChars` 必须 ≤ `thresholdChars`
 * （12288 + 38 + 4000 = 16326），否则 resolvePruneConfig 会直接拒绝。
 */
export const PRUNE_DEFAULTS = Object.freeze({
  thresholdChars: 16384,
  headChars: 12288,
  tailChars: 4000,
})

const ALLOWED_KEYS = new Set(['thresholdChars', 'headChars', 'tailChars'])

/** 按 Unicode 码点数长度，不会把代理对（emoji / 生僻字）从中间劈开。 */
export function codePointLength(text) {
  return Array.from(text).length
}

/**
 * 校验并冻结剪枝预算。
 *
 * `headChars + marker + tailChars` 必须 ≤ `thresholdChars`，否则剪完还是超预算，
 * 会出现「剪了但没变小」的死循环，所以这里直接拒绝而不是悄悄修正。
 *
 * @param {object} [input] - 原始配置
 * @returns {{thresholdChars: number, headChars: number, tailChars: number}} 冻结后的配置
 * @throws {Error} 配置非法时抛出（宁可启动失败，也不要带着坏预算跑）
 */
export function resolvePruneConfig(input = {}) {
  for (const key of Object.keys(input ?? {})) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`toolResultPrune: 不认识的配置项 "${key}"（只支持 thresholdChars / headChars / tailChars）`)
    }
  }
  const resolved = {
    thresholdChars: input?.thresholdChars ?? PRUNE_DEFAULTS.thresholdChars,
    headChars: input?.headChars ?? PRUNE_DEFAULTS.headChars,
    tailChars: input?.tailChars ?? PRUNE_DEFAULTS.tailChars,
  }
  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`toolResultPrune: ${name} 必须是非负整数，收到 ${value}`)
    }
  }
  if (resolved.thresholdChars <= 0) {
    throw new Error(`toolResultPrune: thresholdChars 必须大于 0，收到 ${resolved.thresholdChars}`)
  }
  const emitted = resolved.headChars + codePointLength(PRUNE_MARKER) + resolved.tailChars
  if (emitted > resolved.thresholdChars) {
    throw new Error(`toolResultPrune: headChars + marker + tailChars (${emitted}) 不能超过 thresholdChars (${resolved.thresholdChars})`)
  }
  return Object.freeze(resolved)
}

/** 只数文本块；图片 / 文件等非文本块不计长度（也不动它们）。 */
function measureBlocks(blocks) {
  let chars = 0
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') chars += codePointLength(block.text)
  }
  return chars
}

/**
 * 把超预算的工具结果内容挖掉中段，保留头尾和原有块顺序。
 *
 * @param {ReadonlyArray<object>} blocks - 原始内容块
 * @param {{thresholdChars: number, headChars: number, tailChars: number}} config
 * @returns {Array<object>|null} 剪枝后的块；没超预算返回 null（调用方保持原对象）
 */
export function pruneToolContent(blocks, config) {
  if (!Array.isArray(blocks) || blocks.length === 0) return null
  const totalChars = measureBlocks(blocks)
  if (totalChars <= config.thresholdChars) return null

  // 所有文本块被当成一条连续的字符流来切：头 headChars、尾 tailChars，中间挖掉。
  const removedStart = config.headChars
  const removedEnd = totalChars - config.tailChars
  const pruned = []
  let consumed = 0
  let markerInserted = false

  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') {
      pruned.push(block)
      continue
    }
    const points = Array.from(block.text)
    const blockStart = consumed
    const blockEnd = blockStart + points.length
    // 这个块里要保留的头部终点 / 尾部起点（都是块内下标）
    const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart))
    const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart))
    const marker = blockStart < removedEnd && blockEnd > removedStart && !markerInserted ? PRUNE_MARKER : ''
    if (marker) markerInserted = true
    const text = points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join('')
    if (text.length > 0) pruned.push({ ...block, text })
    consumed = blockEnd
  }

  // 走到这里 totalChars > threshold，必然存在被挖掉的文本段；没有就是逻辑错了。
  if (!markerInserted) return null
  const after = measureBlocks(pruned)
  if (after >= totalChars) return null
  return pruned
}

/**
 * 批量处理一轮请求里的消息。
 *
 * 只碰 `role === 'tool'` 的消息；其余原样透传。**没有任何一条被改动时返回原数组
 * 引用** —— 上层可以据此判断「这次没动历史」，也少一次无意义的复制。
 *
 * @param {ReadonlyArray<object>} messages - dsh 传来的 RequestMessage[]
 * @param {{thresholdChars: number, headChars: number, tailChars: number}} config
 * @returns {ReadonlyArray<object>} 处理后的消息
 */
export function pruneMessages(messages, config) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  let changed = false
  const next = messages.map((message) => {
    if (message?.role !== 'tool') return message
    const content = pruneToolContent(message.content, config)
    if (content === null) return message
    changed = true
    return { ...message, content }
  })
  return changed ? next : messages
}
