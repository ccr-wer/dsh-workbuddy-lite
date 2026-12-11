/**
 * Qoder 网关 SSE → OpenAI SSE chunk。
 *
 * 网关帧形状：`data: {"body":"<JSON 字符串>",...}` —— 双层 JSON，
 * wrapper.body 是字符串化的 OpenAI 形状 chunk（choices[].delta / usage）。
 * 网关关流时没有显式 stop 帧，flush 补一条带 usage 的收尾 chunk + [DONE]。
 *
 * 与 trae-stream.js 同接口（feed(line)/finish()），server.js 可复用同一段逐行读取逻辑。
 *
 * @module dsh-workbuddy/scripts/qoder-cn-bridge/qoder-stream
 */

const DETAIL_LIMIT = 700

/**
 * 上游「Billing daily count exceeded」是**当日调用次数**用尽，不是套餐余额。
 * 设置页显示的「剩余 460」是 credits 余额，两者是两套计数——所以看着还有额度
 * 却照样 403。翻成中文，避免用户以为是订阅失效或插件坏了。
 */
const BILLING_DAILY_RE = /billing\s+daily\s+count\s+exceeded/i
const BILLING_DAILY_ZH = '当日计费次数已用完（Qoder 每日限额，通常次日重置）'

/** 上游额度类错误统一识别口，adapter 靠它决定是否切下一个账号。 */
const QUOTA_ERROR_RE = /额度|订阅|quota|credit|insufficient|billing|daily\s+count|usage\s+limit|计费|当日/i
export function isQoderQuotaError(message) {
  return QUOTA_ERROR_RE.test(String(message ?? ''))
}

/** `details` 里常塞着 `data: {...}` 的二次信封，尽量拆到真正能读的那一层。 */
function parseNested(value) {
  if (typeof value !== 'string') return value
  let text = value.trim()
  for (let i = 0; i < 4 && text; i++) {
    const data = /^data\s*:\s*([\s\S]+)$/i.exec(text)
    if (data) {
      text = data[1].trim()
      continue
    }
    if (text === '[DONE]') return null
    try { return JSON.parse(text) } catch { return text }
  }
  return text
}

/**
 * 从上游错误信封里挖出可读原因。
 *
 * Qoder 的错误经常长这样：
 *   { code: 'provider_error', message: 'Error in upstream response',
 *     details: 'data: {"error":{"code":"invalid_parameter_error","message":"..."}}' }
 * 只看 message 会丢掉真正的原因，这里递归拆 details / error / message / code。
 */
export function qoderUpstreamDetail(value) {
  const parts = []
  const seen = new Set()
  const visit = (node, depth = 0) => {
    if (node == null || depth > 5 || parts.length >= 5) return
    if (typeof node === 'string') {
      const parsed = parseNested(node)
      if (parsed !== node && typeof parsed !== 'string') return visit(parsed, depth + 1)
      const raw = String(parsed ?? '').replace(/\s+/g, ' ').trim()
      if (!raw || raw === '[DONE]') return
      const text = BILLING_DAILY_RE.test(raw) ? BILLING_DAILY_ZH : raw
      if (seen.has(text)) return
      seen.add(text)
      parts.push(text)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    if (typeof node !== 'object') return
    if (typeof node.pricingUrl === 'string' && node.pricingUrl) {
      const text = `账号没有可用额度或订阅（官方定价页：${node.pricingUrl}）`
      if (!seen.has(text)) { seen.add(text); parts.push(text) }
    }
    for (const key of ['error', 'message', 'detail', 'details', 'reason', 'description', 'code']) {
      if (node[key] != null) visit(node[key], depth + 1)
    }
  }
  visit(value)
  return parts.join('；').slice(0, DETAIL_LIMIT) || '未返回错误详情'
}

/** 统一错误文案：带 HTTP 状态时保留状态，详情永远取到最内层。 */
export function formatQoderUpstreamError(wrapper) {
  const rawStatus = Number(wrapper?.statusCodeValue ?? wrapper?.status)
  const status = Number.isFinite(rawStatus) && rawStatus >= 400
    ? `HTTP ${rawStatus}${wrapper?.statusCode ? ` ${wrapper.statusCode}` : ''}`
    : ''
  const prefix = status ? `Qoder 上游错误（${status}）` : 'Qoder 上游错误'
  return `${prefix}：${qoderUpstreamDetail(wrapper?.body ?? wrapper?.error ?? wrapper)}`.slice(0, DETAIL_LIMIT + 80)
}

/**
 * 探测原始 SSE 文本里的流内错误信封。
 *
 * 业务错误（如 403 额度不足 code=112、400 参数非法）会伪装成 200 的 SSE 帧出现：
 * `data:{"headers":...,"body":"<错误JSON>","statusCodeValue":400,"statusCode":"BAD_REQUEST"}`
 * 不识别就会变成「HTTP 200 但零内容」的静默失败。返回错误描述字符串，无错误返回 null。
 */
export function detectUpstreamError(text) {
  for (const line of String(text ?? '').split('\n')) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    const payload = t.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    let wrapper
    try { wrapper = JSON.parse(payload) } catch { continue }
    const code = Number(wrapper?.statusCodeValue)
    if (Number.isFinite(code) && code >= 400) return formatQoderUpstreamError(wrapper)
    if (wrapper?.error) return formatQoderUpstreamError(wrapper)
  }
  return null
}

export function createQoderStreamConverter({ model = '', id = '' } = {}) {
  const state = {
    id: id || `chatcmpl-${Date.now()}`,
    model,
    created: Math.floor(Date.now() / 1000),
    finish: null,
    sawContent: false,
    usage: null,
  }

  const chunk = (delta, finish, withUsage = false) => {
    const payload = {
      id: state.id,
      object: 'chat.completion.chunk',
      created: state.created,
      model: state.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }
    if (withUsage && state.usage) payload.usage = state.usage
    return `data: ${JSON.stringify(payload)}\n\n`
  }

  const onInner = (inner) => {
    if (!inner || typeof inner !== 'object') return ''
    // usage 两种形态：独立末帧（choices 空）或挂在内容帧上。
    if (inner.usage && typeof inner.usage === 'object') {
      const u = inner.usage
      const prompt = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0
      const completion = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0
      state.usage = {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: typeof u.total_tokens === 'number' ? u.total_tokens : prompt + completion,
        prompt_tokens_details: { cached_tokens: Number(u?.prompt_tokens_details?.cached_tokens ?? 0) },
        completion_tokens_details: { reasoning_tokens: Number(u?.completion_tokens_details?.reasoning_tokens ?? 0) },
      }
      state.sawContent = true
    }
    if (typeof inner.id === 'string' && inner.id && state.id.startsWith('chatcmpl-')) state.id = inner.id
    // inner.model 忽略：网关回 'auto' 占位，不是真模型名。

    const choices = Array.isArray(inner.choices) ? inner.choices : []
    if (choices.length === 0) return ''
    const choice = choices[0]
    const delta = choice?.delta ?? {}
    const out = {}
    if (typeof delta.role === 'string' && delta.role) out.role = delta.role
    if (typeof delta.content === 'string' && delta.content) out.content = delta.content
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) out.reasoning_content = delta.reasoning_content
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) out.tool_calls = delta.tool_calls
    const finish = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null
    if (finish) state.finish = finish
    if (Object.keys(out).length === 0) return ''
    state.sawContent = true
    return chunk(out, finish)
  }

  return {
    /** 喂一行（不含换行）。返回应写给客户端的字符串，可能是空串。 */
    feed(line) {
      const text = String(line ?? '').trim()
      if (!text.startsWith('data:')) return ''
      const payload = text.slice(5).trim()
      if (!payload || payload === '[DONE]') return ''
      let wrapper
      try { wrapper = JSON.parse(payload) } catch { return '' }
      if (wrapper?.error) {
        return `data: ${JSON.stringify({ error: { message: formatQoderUpstreamError(wrapper), type: 'upstream_error' } })}\n\n`
      }
      const bodyStr = wrapper?.body
      if (typeof bodyStr !== 'string' || !bodyStr) return ''
      let inner
      try { inner = JSON.parse(bodyStr) } catch { return '' }
      return onInner(inner)
    },
    /** 流结束时补收尾帧（带 usage）+ [DONE]。一帧内容都没有则不伪造成功。 */
    finish() {
      if (!state.sawContent) return ''
      return chunk({}, state.finish ?? 'stop', true) + 'data: [DONE]\n\n'
    },
  }
}
