/**
 * 压缩摘要降级守卫 + 摘要事件写入兜底。
 *
 * DSH 的压缩摘要固定走 cordis.patch.yml 里配的 summarizationProvider/Model
 * （本机是 deepseek-account / deepseek-flash）。摘要提交时 DSH 会把
 * session.append('compaction/summary', data) 交给 snapshotJsonValue 校验，
 * 该校验比 JSON.stringify 严格得多：
 *   - 拒绝 NaN / Infinity / -0（哪怕 JSON.stringify 只会把 NaN 写成 null）；
 *   - 拒绝值为 undefined / 函数 / symbol / bigint 的字段（哪怕 JSON.stringify 只会静默丢键）；
 *   - 拒绝非 plain 原型、symbol 键或不可枚举自有键、稀疏数组与数组多余键、循环引用。
 * 一旦 data 里任何字段踩中，append 抛
 * `session event "compaction/summary" carries non-JSON-serializable data`，
 * 整个压缩事务回滚，界面只显示一句笼统的 "Compaction did not finish cleanly"。
 *
 * 这里做三层防护（不动 DSH 安装包、不改本机 cordis.patch.yml）：
 * 1) llm/stream 守卫（global: true 确保跨 fiber 命中）对 purpose=compaction 的流
 *    每个 chunk 做深度无损净化，覆盖 block-end.block / usage 等所有来源；
 * 2) session.append 写入前兜底：压缩请求进入时把活跃 session 的 append 包一层，
 *    提交 compaction/summary 前用与 walkJsonValue 完全一致的规则预检，发现脏值
 *    先洗净再写入，保证压缩事务不会因脏字段回滚；
 * 3) 取证：每次实际触发清洗时，把脏字段的精确路径与值描述写入 logger 并追加到
 *    os.tmpdir()/dsh-workbuddy-compaction.log，便于事后确认根因字段。
 *
 * 另外保留 Flash→Pro 降级：摘要流抛错 / error finish / 无可见文本时自动换 Pro 重试
 * 一次（最多一次、不递归）；主动取消（AbortError / signal.aborted）直接透传不降级。
 */

import { appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const RETRY = Symbol('dsw.compactionFallbackRetry')
const WRAPPED = Symbol('dsw.compactionAppendWrapped')

/** 诊断日志文件路径（仅记录字段路径与类型，不记录摘要正文内容）。 */
export function compactionDiagLogPath() {
  return join(tmpdir(), 'dsh-workbuddy-compaction.log')
}

function writeDiagLog(line) {
  try {
    const file = compactionDiagLogPath()
    try {
      if (statSync(file).size > 512 * 1024) return
    } catch { /* 文件不存在，正常创建 */ }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch { /* 诊断写盘失败绝不影响主流程 */ }
}

/** 判断 prototype 是否为某个 realm 的原生 Object.prototype（跨 VM realm 安全）。 */
function isIntrinsicObjectPrototype(prototype) {
  if (prototype === null) return true
  if (typeof prototype !== 'object' || Object.getPrototypeOf(prototype) !== null) return false
  try {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'constructor')
    const ctor = descriptor?.value
    return typeof ctor === 'function'
      && ctor.name === 'Object'
      && ctor.prototype === prototype
      && Function.prototype.toString.call(ctor) === Function.prototype.toString.call(Object)
  } catch {
    return false
  }
}

/** 判断 value 是否使用原生 Array.prototype（跨 VM realm 安全）。 */
function hasPlainArrayPrototype(value) {
  const proto = Object.getPrototypeOf(value)
  if (!Array.isArray(proto) || !isIntrinsicObjectPrototype(Object.getPrototypeOf(proto))) return false
  try {
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value
    return typeof ctor === 'function'
      && ctor.name === 'Array'
      && ctor.prototype === proto
      && Function.prototype.toString.call(ctor) === Function.prototype.toString.call(Array)
  } catch {
    return false
  }
}

/**
 * 与 @deepseek-ai/dsh-util-values 的 walkJsonValue 逐条对齐的无损 JSON 检查器。
 * 返回第一个非法值的「路径: 原因」字符串；全部合法时返回 null。
 * @param value - 待检查值
 * @param ancestors - 内部递归用祖先集合（只拒循环引用，允许非循环共享引用）
 */
export function findJsonIssue(value, ancestors = new Set(), path = 'data') {
  if (value === null) return null
  const t = typeof value
  if (t === 'boolean' || t === 'string') return null
  if (t === 'number') {
    if (!Number.isFinite(value)) return `${path}: 非有限数字 (${value})`
    if (Object.is(value, -0)) return `${path}: -0`
    return null
  }
  if (t !== 'object') return `${path}: 非法类型 ${t} (${String(value).slice(0, 40)})`
  if (ancestors.has(value)) return `${path}: 循环引用`
  if (Array.isArray(value)) {
    if (!hasPlainArrayPrototype(value)) return `${path}: 非原生数组原型`
    const length = value.length
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.length !== length + 1) return `${path}: 数组含多余键（ownKeys=${ownKeys.length}, length=${length}）`
    ancestors.add(value)
    try {
      for (let i = 0; i < length; i++) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) return `${path}[${i}]: 稀疏数组空位`
        const issue = findJsonIssue(value[i], ancestors, `${path}[${i}]`)
        if (issue) return issue
      }
    } finally {
      ancestors.delete(value)
    }
    return null
  }
  // 普通对象：原型必须是 null 或原生 Object.prototype（任意 realm）
  const proto = Object.getPrototypeOf(value)
  if (proto !== null && !isIntrinsicObjectPrototype(proto)) {
    return `${path}: 非 plain 原型（constructor=${proto?.constructor?.name ?? 'unknown'}）`
  }
  const keys = Reflect.ownKeys(value)
  for (const key of keys) {
    if (typeof key !== 'string') return `${path}: 含 symbol 键 ${String(key)}`
    if (!Object.prototype.propertyIsEnumerable.call(value, key)) return `${path}: 含不可枚举键 "${key}"`
  }
  ancestors.add(value)
  try {
    for (const key of keys) {
      const childPath = /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
      const issue = findJsonIssue(value[key], ancestors, childPath)
      if (issue) return issue
    }
  } finally {
    ancestors.delete(value)
  }
  return null
}

/**
 * 把任意值转换成满足 walkJsonValue 规则的无损 JSON 值：
 * NaN / Infinity / -0 归零；undefined / 函数 / symbol / bigint 在对象中删键、
 * 数组中置 null（稀疏空位填 null）；非 plain 原型重建为普通对象；symbol 键 /
 * 不可枚举键 / 数组多余键 / 循环引用全部消除。
 * 用 Object.defineProperty 写键，确保 "__proto__" 键也只是普通数据属性而不改原型。
 */
export function losslessJson(value, ancestors = new Set()) {
  if (value === null) return null
  const t = typeof value
  if (t === 'boolean' || t === 'string') return value
  if (t === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? value : 0
  if (t !== 'object') return undefined
  if (ancestors.has(value)) return undefined
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (let i = 0; i < value.length; i++) {
        const item = losslessJson(value[i], ancestors)
        out.push(item === undefined ? null : item)
      }
      return out
    }
    const out = {}
    for (const key of Object.keys(value)) {
      const item = losslessJson(value[key], ancestors)
      if (item !== undefined) {
        Object.defineProperty(out, key, { value: item, enumerable: true, configurable: true, writable: true })
      }
    }
    return out
  } finally {
    ancestors.delete(value)
  }
}

/** 净化一个摘要流 chunk：把整块转成无损 JSON，并保留 chunk 顶层结构。 */
export function sanitizeChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return chunk
  const clean = losslessJson(chunk)
  return clean === undefined ? chunk : clean
}

/** 摘要流是否产出了可见正文（文本块）。 */
function hasVisibleText(chunks) {
  for (const chunk of chunks) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.trim() !== '') return true
    if (chunk?.type === 'block-end' && chunk.block?.type === 'text'
      && typeof chunk.block.text === 'string' && chunk.block.text.trim() !== '') return true
  }
  return false
}

/** 判定一次摘要流是否健康，可用于决定是否降级。 */
export function isCompactionStreamHealthy(chunks, error) {
  if (error) return false
  let finishKind
  for (const chunk of chunks) {
    if (chunk?.type === 'finish') finishKind = chunk.reason?.kind
  }
  if (finishKind !== undefined && finishKind !== 'stop' && finishKind !== 'max-tokens') return false
  return hasVisibleText(chunks)
}

/** 用户 / 宿主主动取消（AbortError）不算上游失败，不应触发降级重试。 */
export function isAbortFailure(error, request) {
  if (request?.signal?.aborted) return true
  if (!error) return false
  return error.name === 'AbortError'
    || error.code === 'ERR_ABORTED'
    || /aborted/i.test(String(error.message ?? ''))
}

async function* sanitized(iterable) {
  for await (const chunk of iterable) yield sanitizeChunk(chunk)
}

/** 正整数安全上限判定：NaN / Infinity / undefined / <=0 都视为非法。 */
function isValidMaxTokens(value) {
  return Number.isSafeInteger(value) && value > 0
}

/** 从摘要流 chunks 与异常里提炼真实失败原因（不再把 finish:error 统称「无可见文本」）。 */
export function describeStreamFailure(chunks, error) {
  if (error?.message) return error.message
  for (let i = chunks.length - 1; i >= 0; i--) {
    const c = chunks[i]
    if (c?.type === 'finish') {
      const kind = c.reason?.kind ?? 'unknown'
      const detail = c.reason?.failure?.message ?? c.reason?.failure?.code ?? ''
      const suffix = hasVisibleText(chunks) ? '' : '（无可见文本）'
      return `finish:${kind}${detail ? ` ${detail}` : ''}${suffix}`
    }
  }
  return hasVisibleText(chunks) ? '流提前中断' : '无可见文本'
}

function getSessionsService(ctx) {
  try {
    if (typeof ctx?.get === 'function') {
      const viaGet = ctx.get('sessions')
      if (viaGet) return viaGet
    }
  } catch { /* 服务未就绪 */ }
  try { return ctx?.sessions ?? null } catch { return null }
}

/**
 * 包住当前已存在的所有 session 的 append：仅在 compaction/summary 提交前做
 * 无损 JSON 预检 + 必要时净化，其它事件类型完全零改动直通。
 * 返回 { ensureWrapped, dispose }：dispose 恢复全部原 append。
 */
export function attachSummaryAppendGuard(ctx, logger) {
  /** @type {Map<object, Function>} */
  const originals = new Map()

  const wrapSession = (session) => {
    if (!session || (typeof session !== 'object' && typeof session !== 'function')) return
    if (session[WRAPPED] || typeof session.append !== 'function') return
    const original = session.append
    if (originals.has(session)) return
    try {
      const wrapped = function (type, data, ...opts) {
        if (type === 'compaction/summary' && data && typeof data === 'object') {
          let issue = null
          try { issue = findJsonIssue(data) } catch { issue = null }
          if (issue) {
            const clean = losslessJson(data)
            // maxTokens 只是记录字段，NaN 被通用规则归零不好看，给回合理默认 65536
            if (clean && typeof clean === 'object' && !isValidMaxTokens(clean.maxTokens)) clean.maxTokens = 65536
            const after = findJsonIssue(clean)
            const msg = `workbuddy: compaction/summary 检出非无损 JSON 字段 [${issue}]${after ? `（净化后仍有 ${after}）` : '（已净化后写入）'}`
            logger?.warn?.(msg)
            writeDiagLog(msg)
            if (!after) return Reflect.apply(original, this, [type, clean, ...opts])
          }
        }
        return Reflect.apply(original, this, [type, data, ...opts])
      }
      Object.defineProperty(session, 'append', {
        value: wrapped, enumerable: false, configurable: true, writable: true,
      })
      try { Object.defineProperty(session, WRAPPED, { value: true, configurable: true }) } catch { /* 忽略 */ }
      originals.set(session, original)
    } catch { /* 单个 session 不可写不影响其它 */ }
  }

  const ensureWrapped = () => {
    const service = getSessionsService(ctx)
    if (!service || typeof service.list !== 'function') return
    let list
    try { list = service.list() } catch { return }
    if (!Array.isArray(list)) return
    for (const session of list) wrapSession(session)
  }

  ensureWrapped()

  return {
    ensureWrapped,
    dispose() {
      for (const [session, original] of originals) {
        try {
          Object.defineProperty(session, 'append', {
            value: original, enumerable: false, configurable: true, writable: true,
          })
          delete session[WRAPPED]
        } catch { /* 忽略 */ }
      }
      originals.clear()
    },
  }
}

/**
 * 注册 llm/stream 守卫 + session.append 兜底，返回 dispose 函数。
 * @param ctx - cordis Context（需能调 ctx.on('llm/stream') 与 ctx.llm.stream）
 * @param options - { provider, fallbackModel }
 * @param logger - 可选日志器
 */
export function attachCompactionFallback(ctx, options, logger) {
  const provider = options?.provider ?? 'deepseek-account'
  const fallbackModel = options?.fallbackModel ?? 'deepseek-v4-pro'
  const repairedMaxTokens = isValidMaxTokens(options?.maxTokens) ? options.maxTokens : 65536
  if (typeof ctx?.on !== 'function') return () => {}

  const appendGuard = attachSummaryAppendGuard(ctx, logger)

  // 对一次已确保 maxTokens 合法的请求执行净化 + 失败降级。
  const runGuarded = (request, makeStream) => {
    // 已是降级模型或重试请求：只净化，不再降级，避免递归。
    if (request[RETRY] || request.model === fallbackModel) return sanitized(makeStream())

    return (async function* () {
      const chunks = []
      let error
      try {
        for await (const chunk of sanitized(makeStream())) chunks.push(chunk)
      } catch (caught) {
        error = caught
      }
      if (isCompactionStreamHealthy(chunks, error)) {
        yield* chunks
        return
      }
      // 主动取消直接透传，不降级（否则会给一次用户取消打「降级」日志、白跑重试）
      if (isAbortFailure(error, request)) {
        if (error) throw error
        yield* chunks
        return
      }
      const msg = `workbuddy: 压缩摘要 ${request.model} 失败（${describeStreamFailure(chunks, error)}），降级到 ${fallbackModel}`
      logger?.warn?.(msg)
      writeDiagLog(msg)
      const retry = { ...request, model: fallbackModel, [RETRY]: true }
      for await (const chunk of sanitized(ctx.llm.stream(retry))) yield chunk
    })()
  }

  const off = ctx.on('llm/stream', (request, next) => {
    if (!request || request.purpose !== 'compaction' || request.provider !== provider) return next()
    // 压缩开始流式请求时，确保目标 session（含新建会话）的 append 已被兜底包住。
    appendGuard.ensureWrapped()

    // 修复非法 maxTokens：DSH summarizeOnce 的 fittedOutputCap 会产出 NaN，
    // 作为 max_tokens:null 发给上游会让流异常（空流 / transport failed），落盘也会被拒。
    // 原地可写则原地修（adapterStream 闭包读同一引用）；对象被冻结则克隆重发。
    // 重入时 maxTokens 已合法，不会再次进入此分支，无递归风险。
    if (!isValidMaxTokens(request.maxTokens)) {
      const badValue = String(request.maxTokens)
      let patchedInPlace = false
      try {
        request.maxTokens = repairedMaxTokens
        patchedInPlace = isValidMaxTokens(request.maxTokens)
      } catch { patchedInPlace = false }
      const msg = `workbuddy: 压缩请求 maxTokens 非法（${badValue}），已修正为 ${repairedMaxTokens}${patchedInPlace ? '（原地修正）' : '（克隆重发）'}`
      logger?.warn?.(msg)
      writeDiagLog(msg)
      if (!patchedInPlace) {
        const repaired = { ...request, maxTokens: repairedMaxTokens }
        return runGuarded(repaired, () => ctx.llm.stream(repaired))
      }
    }
    return runGuarded(request, next)
  }, { global: true })

  return () => {
    try { off?.() } catch { /* 忽略 */ }
    appendGuard.dispose()
  }
}
