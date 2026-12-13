/**
 * 图片附件 → data URL：WorkBuddy、TRAE/Qoder 与订阅适配器共用的一条取图路径。
 *
 * 读取链（每一级失败都往下一级走，绝不提前放弃）：
 *
 *   1. 内联字节：工具生成的图常把字节直接内联在 block 上，附件服务里没有，优先读。
 *   2. readImageRequest：宿主的压缩投影版，体积小、上游更接受。
 *   3. readImage：宿主原图。投影抛 INVALID_ATTACHMENT_REF 也要继续试这级。
 *   4. 本地磁盘兜底：按 attachmentId 的 sha256 直接读 objects / request-images。
 *      字节其实一直在磁盘上，宿主 API 的 scope 校验抽风挡不住这条。没有附件服务
 *      （纯 CLI / 服务名变更）时也靠这级。
 *
 * 三条规则：
 *
 * 1. **历史图读不到就算了。** 换成一句文字占位，对话继续，绝不让整轮失败。
 * 2. **本轮新发的图读不到要报错。** 用户刚附加的图如果悄悄丢掉，模型会假装看过，
 *    比失败更糟。所以最后一条 user 消息里的图走严格模式（其余一律降级占位）。
 * 3. **绝不静默发空图。** 拿不到字节时绝不拼空 data URL——上游只会说「只收到空
 *    占位符」。最终失败会落一条诊断到 <dsh>/workbuddy-image-debug.jsonl 便于排查。
 *
 * @module dsh-workbuddy/image-attachment
 */
import { readFile, appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 从附件服务拿到的各类对象里取出真实字节；没有任何可用字节返回 null。 */
function bytesOf(value) {
  if (!value || typeof value !== 'object') return null
  const data = value.data
  if (data instanceof Uint8Array) return data.byteLength > 0 ? data : null
  if (Buffer.isBuffer(data)) return data.length > 0 ? data : null
  if (Array.isArray(data) && data.length > 0) return Uint8Array.from(data)
  return null
}

/**
 * 工具生成的图片（截图 / 绘图结果）常把字节直接内联在 block 上，而不是
 * 走附件服务——附件服务里根本没有这张图，只拿 attachmentId 去读必然失败。
 * 这里先吃内联字节，吃不到再让 imageToDataUrl 回退到附件服务。
 *
 * 认三种形态：Uint8Array/Buffer/Array 字节、完整 data URL、裸 base64。
 * 返回 data URL 字符串；没有内联字节返回 null。
 */
function inlineImageUrl(block) {
  for (const holder of [block, block?.attachment]) {
    if (!holder || typeof holder !== 'object') continue
    const bytes = bytesOf(holder)
    if (bytes) {
      const mediaType = holder.mediaType ?? block?.mediaType ?? 'image/png'
      return `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`
    }
    const data = holder.data
    if (typeof data !== 'string' || data.length === 0) continue
    // 完整 data URL：原样透传，别二次 base64。
    if (/^data:image\/[a-zA-Z0-9.+-]+;base64,[\s\S]+$/.test(data)) return data
    // 裸 base64：只在长度够、字符集干净时认，避免把普通文本当图片。
    if (data.length >= 16 && /^[A-Za-z0-9+/=\r\n]+$/.test(data)) {
      const mediaType = holder.mediaType ?? block?.mediaType ?? 'image/png'
      return `data:${mediaType};base64,${data}`
    }
  }
  return null
}

/** dsh 数据目录。可用 DSH_HOME 覆盖，便于测试与非默认安装。 */
function dshDataDir() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * 一个 sha256 在本地可能的存储位置。实测（2026-12-13，555 个图片块 / 83 条映射记录）：
 *   - attachmentId（sha256）→ attachments/v1/objects/<前2>/<hash>：83/83 全命中，原图永远在
 *   - variantId → cache/attachments/request-images/<前2>/<hash>：压缩版，可能被 LRU 清掉
 * objects 是全局共享附件池（所有 provider 的图都在这），两个位置都试，成本极低。
 */
function attachmentCandidateFiles(hash) {
  const base = dshDataDir()
  const shard = hash.slice(0, 2)
  return [
    join(base, 'attachments', 'v1', 'objects', shard, hash),
    join(base, 'cache', 'attachments', 'request-images', shard, hash),
  ]
}

/**
 * 最后一道兜底：宿主附件服务的 readImage/readImageRequest 在切模型、会话重播种后
 * 会用 scope 校验把合法引用判成 INVALID_ATTACHMENT_REF——但字节其实还好端端躺在
 * 本地对象存储里。这里按 attachmentId 里的 sha256 直接读磁盘，绕开宿主 API 的
 * 校验层。没有附件服务（纯 CLI / 服务名变更）时也走这条路。
 *
 * 只认 64 位十六进制 hash（sha256:xxx 或裸 xxx），杜绝路径穿越。
 * @returns {Promise<{bytes: Uint8Array, mediaType: string}|null>}
 */
async function readFromDisk(ref, mediaType) {
  const id = typeof ref === 'string' ? ref : ref?.attachmentId
  if (typeof id !== 'string') return null
  const hash = id.startsWith('sha256:') ? id.slice(7) : id
  if (!/^[0-9a-fA-F]{64}$/.test(hash)) return null
  for (const file of attachmentCandidateFiles(hash)) {
    try {
      const bytes = await readFile(file)
      if (bytes?.length) return { bytes, mediaType: mediaType ?? 'image/png' }
    } catch { /* 这个位置没有就试下一个 */ }
  }
  return null
}

/**
 * 读图最终失败时落一条诊断，方便日后排查——不再靠用户截图猜。
 * 写到 <dsh 数据目录>/workbuddy-image-debug.jsonl，每次一行。
 * 诊断绝不影响主流程：任何写入失败都静默吞掉。
 */
function logImageFailure(info) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...info }) + '\n'
  const file = join(dshDataDir(), 'workbuddy-image-debug.jsonl')
  ;(async () => {
    try {
      await mkdir(dshDataDir(), { recursive: true })
      await appendFile(file, line)
    } catch { /* 忽略 */ }
  })()
}

/**
 * 读不出来的图片占位。
 *
 * 措辞要让模型能分辨「我主动没带这张图」和「带不上」——后者它会主动
 * 告诉用户重新发一张，而不是假装自己看过。
 */
export const UNREADABLE_IMAGE_NOTE = '[图片读取失败：这张图本轮没能加载，如需参考请重新附加]'

/**
 * 工具返回的图片读不到时的占位。
 *
 * 和 UNREADABLE_IMAGE_NOTE 分开：工具图没法让用户"重新附加"，只会误导。
 * 措辞要让模型知道可以重新调用工具生成，或请用户确认，而不是假装看过。
 */
export const TOOL_IMAGE_NOTE = '[工具返回的图片读取失败：这张图本轮没能加载，可重新运行工具生成，或请用户确认]'

/** 这个服务到底能不能读图：压缩版或原图读取，任一存在即可。 */
export function hasImageReader(store) {
  return Boolean(store)
    && (typeof store.readImage === 'function' || typeof store.readImageRequest === 'function')
}

/**
 * 最后一条 user 消息里的图片块（用对象身份比较）。
 *
 * 用来区分「本轮新发的图」和「历史图」：前者读不到要报错，后者读不到就跳过。
 */
export function latestUserImages(messages) {
  const set = new Set()
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'user') continue
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === 'image') set.add(block)
    }
    break
  }
  return set
}

/** 工具结果（role=tool）里返回的图片块集合。用对象身份比较。 */
export function toolImages(messages) {
  const set = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'tool') continue
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === 'image') set.add(block)
    }
  }
  return set
}

/**
 * 本轮"关键图"：本轮新发的图 + 工具结果里返回的图。
 *
 * 两类图读不到都不能静默降级——用户新发的图悄悄丢掉会让模型假装看过；
 * 工具返回的图（截图 / 绘图）读不到会让模型以为自己的看图工具坏了，
 * 然后转头去问用户。这两类都走 strict，读不到就明确报错。
 * 只有更早的历史图才允许降级成文字占位。
 */
export function criticalImages(messages) {
  const set = latestUserImages(messages)
  for (const block of toolImages(messages)) set.add(block)
  return set
}

/**
 * 取一个图片块，返回 data URL。
 *
 * @param {object} store - dsh 的 `ctx.attachments` 服务（cordis "attachments"）
 * @param {object} block - dsh 的 image block（含 attachment / offloaded）
 * @param {object} opts
 * @param {Function} opts.LlmError - 来自 loadDshLlm() 的错误类
 * @param {string} [opts.provider]
 * @param {string} [opts.model]
 * @param {Function} [opts.imageRequestTarget] - adapter 的 target 决策函数
 * @param {AbortSignal} [opts.signal]
 * @param {boolean} [opts.optional=true] - true 时读不到返回 null（调用方换文字占位）；
 *   false 时抛错。历史图传 true，本轮新图 / 工具结果图传 false。
 * @param {'user'|'tool'} [opts.source='user'] - 图片来源，仅用于错误文案：
 *   工具图读不到时提示"重新生成"，而不是让用户"重新附加"。
 * @param {Function} [opts.onSkip] - 降级时的回调（(block, reason) => void），用于日志
 * @returns {Promise<string|null>} `data:<mediaType>;base64,<真实字节>`，或 null
 * @throws {LlmError} IMAGE_UNAVAILABLE / IMAGE_OFFLOAD_REQUIRED（非 optional 时）
 */
export async function imageToDataUrl(store, block, opts = {}) {
  const { LlmError, provider, model, imageRequestTarget, signal, onSkip } = opts
  const optional = opts.optional !== false
  const retryHint = opts.source === 'tool'
    ? '请重新运行该工具拿到图片'
    : '请重新附加这张图片'

  // 工具生成的图常把字节内联在 block 上，附件服务里没有它。
  // 内联字节优先，拿不到再回退到附件服务读取。
  const inline = inlineImageUrl(block)
  if (inline) return inline

  const hasStore = hasImageReader(store)
  const refForLog = block?.attachment?.attachmentId ?? block?.attachmentId ?? null

  const skip = (reason, cause) => {
    // 最终读不到才落诊断（内联/原图/磁盘都失败），帮助日后定位，不靠截图。
    logImageFailure({
      attachmentId: refForLog,
      mediaType: block?.attachment?.mediaType ?? block?.mediaType ?? null,
      offloaded: block?.offloaded === true,
      hasStore,
      source: opts.source ?? 'user',
      optional,
      reason,
    })
    if (optional) {
      onSkip?.(block, reason)
      return null
    }
    throw new LlmError(
      `图片附件读取失败（${reason}），${retryHint}。`,
      'IMAGE_UNAVAILABLE',
      cause === undefined ? undefined : { cause },
    )
  }

  // dsh 自己认为这张图不必重发（压缩离载的历史图）。这是主动离载、不是读取失败，
  // 保持不重发——重发会违背压缩意图、白白撑大请求体。新发的图不会被 offloaded。
  if (block?.offloaded === true) {
    if (optional) { onSkip?.(block, 'offloaded'); return null }
    throw new LlmError(
      `这张图片已被会话压缩离载，本轮发不出去。${retryHint}。`,
      'IMAGE_OFFLOAD_REQUIRED',
    )
  }

  const ref = block?.attachment ?? block?.attachmentId
  if (!ref) return skip('附件引用缺失')

  // 压缩版的目标尺寸：优先问 adapter，拿不到就给保守值
  // （目标大于源图时服务会保留源尺寸，不会放大）。
  let target
  try {
    target = typeof imageRequestTarget === 'function'
      ? imageRequestTarget.call(null, provider, model, ref)
      : null
  } catch { target = null }
  if (!target || !Number.isFinite(target.width) || !Number.isFinite(target.height) || !Number.isFinite(target.maxBytes)) {
    target = { width: 1568, height: 1568, maxBytes: 1_000_000 }
  }

  let payload = null
  let mediaType = block?.attachment?.mediaType ?? 'image/png'
  // 没有附件服务时给一个明确原因，磁盘兜底失败后排错用得上。
  let lastError = hasStore ? null : { code: 'no-store', message: '无附件服务' }

  // 先压缩版。任何失败都不放弃——对齐官方适配器：投影失败后一定继续读原图。
  // 之前的 bug：投影抛 INVALID_ATTACHMENT_REF 就直接 skip，可字节根本没丢，
  // 只是宿主 API 的 scope 校验抽风，原图/磁盘都还读得到。
  // store 可能为 undefined（无附件服务），用可选链保护，随后靠磁盘兜底。
  if (typeof store?.readImageRequest === 'function') {
    try {
      const projected = await store.readImageRequest(ref, target, signal)
      const bytes = bytesOf(projected)
      if (bytes) {
        payload = bytes
        mediaType = projected?.mediaType ?? mediaType
      }
    } catch (error) {
      lastError = error
    }
  }

  // 退回原图。同样不因失败就中断——后面还有磁盘兜底。
  if (!payload && typeof store?.readImage === 'function') {
    try {
      const stored = await store.readImage(ref, signal)
      const bytes = bytesOf(stored)
      if (bytes) {
        payload = bytes
        mediaType = stored?.ref?.mediaType ?? mediaType
      }
    } catch (error) {
      lastError = error
    }
  }

  // 最后兜底：绕开宿主 API，按 sha256 从本地对象存储直接读字节。
  // 这是针对 INVALID_ATTACHMENT_REF 的治本——图从来没丢，只是宿主 API 读不到。
  if (!payload) {
    const fromDisk = await readFromDisk(ref, mediaType)
    if (fromDisk) {
      payload = fromDisk.bytes
      mediaType = fromDisk.mediaType
    }
  }

  // 兜一道：绝不让空 data URL 溜到上游。
  if (!payload || payload.byteLength === 0) {
    const reason = lastError ? (lastError.code ?? lastError.message ?? String(lastError)) : '无有效字节'
    return skip(reason, lastError ?? undefined)
  }

  return `data:${mediaType};base64,${Buffer.from(payload).toString('base64')}`
}
