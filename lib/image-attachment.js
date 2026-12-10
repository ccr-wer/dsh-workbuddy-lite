/**
 * 图片附件 → data URL：WorkBuddy 与订阅适配器共用的一条取图路径。
 *
 * 为什么单独抽一层：
 *
 * 1. dsh 的附件服务有两套读取 API。
 *    - `readImage(ref, signal)` 读的是**原始大图**（实测 1920×1200、300KB+）。
 *    - `readImageRequest(ref, target, signal)` 按路由 target 派生**压缩后的请求版本**，
 *      才是官方 adapter 用的那条路。原始大图 base64 后体积翻倍，部分上游会拒收
 *      或截断，模型那边就只看到「空占位符 image.png」。
 *    必须优先走压缩版；服务没实现投影（ATTACHMENT_PROJECTION_UNSUPPORTED）或
 *    环境缺编码器时才退回原图。
 *
 * 2. 以前订阅路径写的是 `stored?.data ?? new Uint8Array()` —— 拿不到字节时
 *    **静默拼一张空图**发出去，不报错。上游收到 `data:image/png;base64,`
 *    这种空 data URL，只会说「图没上传来，只收到空占位符」，用户完全不知道
 *    该做什么。现在是硬错误：要么给出真实字节，要么明确告诉用户重新附加。
 *
 * 3. dsh 把被压缩离载的图片块标成 `offloaded: true`，并要求每路由发占位文本。
 *    订阅路径以前没检查这个标记，会把离载图也当图片硬发。
 *
 * `target` 由 adapter 自己的 `imageRequestTarget(provider, model, image)` 决定，
 * 与 dsh 官方定价/路由共用同一套尺寸选择，不在这里写死数字。
 *
 * @module dsh-workbuddy/image-attachment
 */

/** 从附件服务拿到的各类对象里取出真实字节；没有任何可用字节返回 null。 */
function bytesOf(value) {
  if (!value || typeof value !== 'object') return null
  const data = value.data
  if (data instanceof Uint8Array) return data.byteLength > 0 ? data : null
  if (Buffer.isBuffer(data)) return data.length > 0 ? data : null
  if (Array.isArray(data) && data.length > 0) return Uint8Array.from(data)
  return null
}

/** 错误码 → 是否属于"退回原图还能救"的投影失败。 */
function canFallbackToRaw(error) {
  const code = error?.code ?? error?.name
  return code === 'ATTACHMENT_PROJECTION_UNSUPPORTED'
    || /projection|not implemented|not supported/i.test(String(error?.message ?? ''))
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
 * @returns {Promise<string>} `data:<mediaType>;base64,<真实字节>`
 * @throws {LlmError} IMAGE_OFFLOAD_REQUIRED / IMAGE_UNAVAILABLE
 */
export async function imageToDataUrl(store, block, { LlmError, provider, model, imageRequestTarget, signal } = {}) {
  if (!store || typeof store.readImage !== 'function') {
    throw new LlmError(
      '这条消息带了图片，但当前环境没有可用的附件服务（cordis "attachments"），图片发不出去。请更新 DSH，或改用纯文本。',
      'IMAGE_UNAVAILABLE',
    )
  }
  if (block?.offloaded === true) {
    throw new LlmError('这张图片已被会话压缩离载，本轮发不出去。请重新附加图片。', 'IMAGE_OFFLOAD_REQUIRED')
  }

  const ref = block?.attachment
  if (!ref) {
    throw new LlmError('图片附件引用缺失，本轮发不出去。请重新附加图片。', 'IMAGE_UNAVAILABLE')
  }

  const fail = (code, reason, cause) => {
    const message = `图片附件读取失败（${reason}），请重新附加这张图片。`
    throw new LlmError(message, code, cause === undefined ? undefined : { cause })
  }

  let payload = null
  let mediaType = ref.mediaType ?? 'image/png'

  // 优先走官方的"请求版本"：按路由 target 压缩，体积可控。
  if (typeof store.readImageRequest === 'function') {
    let target
    try {
      const choose = typeof imageRequestTarget === 'function' ? imageRequestTarget : null
      target = choose ? choose.call(null, provider, model, ref) : null
    } catch { target = null }
    // 没有 target 也要给一个保守值：目标大于源图时服务会保留源尺寸，不会放大。
    if (!target || !Number.isFinite(target.width) || !Number.isFinite(target.height) || !Number.isFinite(target.maxBytes)) {
      target = { width: 1568, height: 1568, maxBytes: 1_000_000 }
    }
    try {
      const projected = await store.readImageRequest(ref, target, signal)
      const bytes = bytesOf(projected)
      if (bytes) {
        payload = bytes
        mediaType = projected.mediaType ?? mediaType
      }
    } catch (error) {
      // 投影不可用（服务没实现 / 缺编码器）→ 退回原图；其它错误（ corrupt / not found ）直接报。
      if (!canFallbackToRaw(error)) fail('IMAGE_UNAVAILABLE', error?.code ?? error?.message ?? String(error), error)
    }
  }

  // 退回原图（或从没提供 readImageRequest 的老服务读取）。
  if (!payload) {
    try {
      const stored = await store.readImage(ref, signal)
      const bytes = bytesOf(stored)
      if (!bytes) fail('IMAGE_UNAVAILABLE', '附件服务返回空字节', undefined)
      payload = bytes
      mediaType = stored?.ref?.mediaType ?? mediaType
    } catch (error) {
      const code = error?.code
      if (code === 'ATTACHMENT_NOT_FOUND' || code === 'ATTACHMENT_CORRUPT' || code === 'ATTACHMENT_READ_FAILED') {
        fail('IMAGE_UNAVAILABLE', code, error)
      }
      throw error
    }
  }

  // 到这里 payload 一定非空；再兜一道，杜绝空 data URL 溜到上游。
  if (!payload || payload.byteLength === 0) {
    fail('IMAGE_UNAVAILABLE', '无有效字节', undefined)
  }
  return `data:${mediaType};base64,${Buffer.from(payload).toString('base64')}`
}
