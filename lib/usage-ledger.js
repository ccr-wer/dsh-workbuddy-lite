/**
 * 用量总览账本：从 DSH 会话日志里汇总所有 provider 的真实 token 消耗。
 *
 * 为什么从会话日志取数：
 *   - 各上游的额度单位不统一（WorkBuddy 积分 / Qoder 额度 / Claude 百分比 / TRAE 积分），
 *     没有可靠的换算汇率；但每次请求真实消耗的 token 都会由 DSH 记进会话日志
 *     （assistant/message 的 data.usage + data.message.source；压缩/摘要调用记在
 *     compaction/summary 的 data.usage + data.provider/model），这是唯一
 *     跨 Agent 统一、可追溯的口径。
 *   - 不需要额外埋点，历史记录也能直接统计出来。
 *   - 统计范围是日志里出现的全部 provider（WorkBuddy / TRAE / Qoder / 订阅账号 /
 *     DeepSeek 官方登录账号 deepseek-account / 自定义供应商如 ccr1），不设白名单，
 *     以后新增供应商也会自动计入。
 *
 * 口径统一：不同上游的 usage 字段含义并不一致 —— 有的把缓存命中算在 inputTokens 里
 * （totalTokens = input + output），有的把缓存单列（totalTokens = input + cacheRead + output）。
 * 但所有上游的 totalTokens 都等于「提示侧总量（含缓存）+ 输出」，所以这里统一换算成：
 *   prompt = totalTokens - outputTokens
 *   inputTokens = max(0, prompt - cacheReadTokens - cacheWriteTokens)  // 未命中缓存的输入
 * 保证「输入 + 缓存读取 + 缓存写入 + 输出 = 合计」，跨 provider 可直接相加比较。
 *
 * 会话日志是 zstd 多帧拼接容器（每批事件一帧），这里按 DSH 自己的帧结构切分后逐帧解压；
 * 每帧异步解压，避免长扫描卡住宿主事件循环。每个文件按 mtime/size 缓存解析结果，
 * 追加写入时只解压新增帧；缓存落在 ~/.dsh/dsh-workbuddy-usage-cache.json。
 *
 * @module dsh-workbuddy/usage-ledger
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
const ZSTD_MAGIC = 0xFD2FB528
// v2：放开 provider 白名单 + 统一 token 口径；v3：计入 compaction/summary 的压缩调用。
// 旧缓存里是过滤 / 缺项后的数据，必须失效重扫。
const CACHE_VERSION = 3

/** 是否计入账本：日志里出现的所有 provider 都统计（空值 / 缺失才跳过）。 */
export function isLedgerProvider(provider) {
  return typeof provider === 'string' && provider.trim() !== ''
}

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/** 本地时区的 YYYY-MM-DD。 */
export function localDateKey(ms) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * 定位 zstd 拼接容器里每个完整帧的字节范围（不依赖解压结果）。
 * 末尾不完整的帧会被忽略（正在写入的会话文件常见），不会让整次统计失败。
 *
 * @param {Buffer} buffer
 * @returns {{frames: Array<{start: number, end: number}>, tornStart: number|null}}
 */
export function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) return { frames, tornStart: start }
    offset += 4
    if (offset >= buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) return { frames, tornStart: start }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    let complete = false
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) return { frames, tornStart: start }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) { complete = true; break }
    }
    if (!complete) return { frames, tornStart: start }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames, tornStart: null }
}

const rowKey = (row) => `${row.date}\u0000${row.provider}\u0000${row.model}`

function addRow(map, row) {
  const key = rowKey(row)
  let target = map.get(key)
  if (!target) {
    target = {
      date: row.date,
      provider: row.provider,
      model: row.model,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    }
    map.set(key, target)
  }
  target.requests += row.requests
  target.inputTokens += row.inputTokens
  target.outputTokens += row.outputTokens
  target.cacheReadTokens += row.cacheReadTokens
  target.cacheWriteTokens += row.cacheWriteTokens
  target.totalTokens += row.totalTokens
}

function consumeEvent(map, event) {
  // 两类事件会消耗模型 token：
  //   - assistant/message：正常对话回合，来源在 data.message.source；
  //   - compaction/summary：上下文压缩 / 摘要调用（DSH 的 summarizationProvider，
  //     本机配置成 deepseek-account / deepseek-flash），来源在 data.provider/model。
  // 只统计 assistant/message 会漏掉压缩调用，导致 DeepSeek 官方账号在某些天显示 0。
  let usage
  let providerRaw
  let modelRaw
  if (event?.type === 'assistant/message') {
    usage = event.data?.usage
    const source = event.data?.message?.source
    providerRaw = source?.provider
    modelRaw = source?.model
  } else if (event?.type === 'compaction/summary') {
    usage = event.data?.usage
    providerRaw = event.data?.provider
    modelRaw = event.data?.model
  } else {
    return
  }
  if (!usage || typeof usage !== 'object') return
  const provider = typeof providerRaw === 'string' ? providerRaw.trim() : ''
  if (!isLedgerProvider(provider)) return
  const time = Number(event.time)
  if (!Number.isFinite(time)) return
  const model = typeof modelRaw === 'string' && modelRaw ? modelRaw : '(unknown)'
  const rawInput = num(usage.inputTokens)
  const output = num(usage.outputTokens)
  const cacheRead = num(usage.cacheReadTokens)
  const cacheWrite = num(usage.cacheWriteTokens)
  const total = num(usage.totalTokens) || rawInput + output + cacheRead + cacheWrite
  // 统一口径：totalTokens 是「提示侧（含缓存）+ 输出」，inputTokens 归一为未命中缓存的输入。
  const prompt = Math.max(0, total - output)
  const input = Math.max(0, prompt - cacheRead - cacheWrite)
  addRow(map, {
    date: localDateKey(time),
    provider,
    model,
    requests: 1,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: total,
  })
}

/**
 * 解析一个会话文件。带 cached 且文件只是追加变长时，只解压新增的帧。
 *
 * @returns {Promise<{frameCount: number, lastFrameEnd: number, rows: Array<object>}|null>}
 */
export async function parseSessionFile(file, cached = null) {
  let buffer
  try { buffer = readFileSync(file) } catch { return null }
  const { frames } = scanZstdFrames(buffer)
  const map = new Map()
  let startIndex = 0
  if (
    cached &&
    Number.isFinite(cached.size) &&
    buffer.length > cached.size &&
    cached.frameCount > 0 &&
    frames.length >= cached.frameCount &&
    frames[cached.frameCount - 1]?.end === cached.lastFrameEnd
  ) {
    startIndex = cached.frameCount
    for (const row of cached.rows ?? []) addRow(map, row)
  }
  // 逐帧同步解压比每帧异步调度快得多（三万多帧时约 4s vs 11s）；
  // 每 128 帧让出一次事件循环，避免长扫描卡住设置页请求。
  for (let i = startIndex; i < frames.length; i += 1) {
    const frame = frames[i]
    let text
    try { text = zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8') } catch { continue }
    for (const line of text.split('\n')) {
      if (!line) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      consumeEvent(map, event)
    }
    if ((i & 127) === 127) await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    frameCount: frames.length,
    lastFrameEnd: frames.length > 0 ? frames[frames.length - 1].end : 0,
    rows: [...map.values()],
  }
}

function listSessionFiles(dir) {
  const out = []
  const walk = (current) => {
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name === 'session.v4.jsonl.zstd') out.push(full)
    }
  }
  walk(dir)
  return out
}

function readCache(file) {
  try {
    if (!existsSync(file)) return { version: CACHE_VERSION, files: {} }
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw?.version === CACHE_VERSION && raw.files && typeof raw.files === 'object') return raw
  } catch { /* 缓存损坏就当空缓存 */ }
  return { version: CACHE_VERSION, files: {} }
}

function writeCache(file, cache) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(cache))
    try { renameSync(tmp, file) } catch { writeFileSync(file, JSON.stringify(cache)) }
  } catch { /* 缓存写失败不影响统计 */ }
}

/**
 * 创建用量账本。默认读取 ~/.dsh/sessions，缓存写到 ~/.dsh/dsh-workbuddy-usage-cache.json。
 *
 * @param {object} [options]
 * @param {string} [options.sessionsDir]
 * @param {string} [options.cacheFile]
 * @param {number} [options.memoryTtlMs] - 内存结果复用窗口，默认 15 秒
 * @param {() => number} [options.now]
 */
export function createUsageLedger({
  sessionsDir = join(homedir(), '.dsh', 'sessions'),
  cacheFile = join(homedir(), '.dsh', 'dsh-workbuddy-usage-cache.json'),
  memoryTtlMs = 15_000,
  now = Date.now,
} = {}) {
  let memory = null
  let inflight = null

  async function scan({ refresh = false } = {}) {
    if (!refresh && memory && now() - memory.at < memoryTtlMs) return memory.value
    const cache = readCache(cacheFile)
    const files = listSessionFiles(sessionsDir)
    const present = new Set(files)
    for (const key of Object.keys(cache.files)) {
      if (!present.has(key)) delete cache.files[key]
    }
    let parsedFiles = 0
    let reusedFiles = 0
    let errors = 0
    let cacheDirty = false
    const merged = new Map()
    for (const file of files) {
      let stat
      try { stat = statSync(file) } catch { errors += 1; continue }
      let entry = cache.files[file]
      const unchanged = entry && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs
      if (!unchanged) {
        try {
          const next = await parseSessionFile(file, entry ?? null)
          if (!next) { errors += 1; continue }
          entry = {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            frameCount: next.frameCount,
            lastFrameEnd: next.lastFrameEnd,
            rows: next.rows,
          }
          cache.files[file] = entry
          cacheDirty = true
          parsedFiles += 1
        } catch {
          errors += 1
          continue
        }
      } else {
        reusedFiles += 1
      }
      for (const row of entry.rows ?? []) addRow(merged, row)
    }
    if (cacheDirty) writeCache(cacheFile, cache)
    const rows = [...merged.values()].sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1
      if (a.provider !== b.provider) return a.provider.localeCompare(b.provider)
      return a.model.localeCompare(b.model)
    })
    const value = {
      ok: true,
      generatedAt: now(),
      stats: { files: files.length, parsedFiles, reusedFiles, errors, rows: rows.length },
      rows,
    }
    memory = { at: now(), value }
    return value
  }

  return {
    collect(options = {}) {
      if (inflight) return inflight
      inflight = scan(options).finally(() => { inflight = null })
      return inflight
    },
  }
}
