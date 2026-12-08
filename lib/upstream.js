/**
 * WorkBuddy 上游协议常量与请求头。
 *
 * 对齐官方 WorkBuddy 桌面端（CN 版 5.5.4 / CLI 2.137.1）的出站指纹：
 * 风控闸门头 X-CodeBuddy-Request、会话头族 X-Conversation-*、归属头 X-IDE-*。
 * 缺这些头上游会按「网关特征」拒绝或降级，所以这里逐条照抄而不是精简。
 *
 * @module dsh-workbuddy/upstream
 */

const REALMS = {
  cn: {
    chatBase: 'https://copilot.tencent.com',
    origin: 'https://www.codebuddy.cn',
    lang: 'zh-CN',
    uaPlatform: 'WorkBuddy',
  },
  global: {
    chatBase: 'https://www.workbuddy.ai',
    origin: 'https://www.workbuddy.ai',
    lang: 'en-US',
    uaPlatform: 'WorkBuddy AI',
  },
}

export const CLIENT_VERSION = '5.5.4'
const CLI_VERSION = '2.137.1'

/**
 * 一次对话里的会话头族；同一轮 user send 的所有请求复用同一组。
 * `conversationId` 可由会话键稳定派生，跨轮复用才能命中上游缓存；
 * `conversationRequestId` 仍按请求随机，避免上游把两轮当成同一个请求。
 */
export function newConversationIds({ conversationId } = {}) {
  return {
    conversationId: conversationId ?? randomHex(32),
    conversationRequestId: randomHex(32),
  }
}

function randomHex(length) {
  const bytes = new Uint8Array(Math.ceil(length / 2))
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, length)
}

export function realmConfig(realm) {
  const cfg = REALMS[realm] ?? REALMS.cn
  // 自建网关 / 联调时改上游地址；正常用不到。
  const override = process.env.WORKBUDDY_UPSTREAM_BASE
  return override ? { ...cfg, chatBase: override.replace(/\/+$/, '') } : cfg
}

/** 通用头：登录、刷新、模型目录、chat 共用。 */
export function commonHeaders(realm) {
  const cfg = realmConfig(realm)
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'Accept-Language': cfg.lang,
    'X-Requested-With': 'XMLHttpRequest',
    Origin: cfg.origin,
    Referer: `${cfg.origin}/`,
    'User-Agent': `WorkBuddy/${CLIENT_VERSION} ${cfg.uaPlatform}/${CLIENT_VERSION} CLI/${CLI_VERSION}`,
    'X-CodeBuddy-Request': '1',
  }
}

/** chat 专属头：在通用头之上叠账号、归属、会话头族。 */
export function chatHeaders(realm, auth, ids, extra = {}) {
  const messageId = randomHex(32)
  const convReqId = ids?.conversationRequestId ?? randomHex(32)
  const conversationId = ids?.conversationId ?? randomHex(32)
  const headers = {
    ...commonHeaders(realm),
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${auth.accessToken}`,
    'X-User-Id': auth.uid || '',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': CLIENT_VERSION,
    'X-Product': 'WorkBuddy',
    'X-Conversation-ID': conversationId,
    'X-Conversation-Request-ID': convReqId,
    'X-Conversation-Message-ID': messageId,
    'X-Request-ID': messageId,
    'X-Root-Request-ID': convReqId,
    'X-Trace-ID': convReqId,
    'X-B3-TraceId': convReqId,
    'X-B3-SpanId': messageId.slice(0, 16),
    'X-B3-Sampled': '1',
    ...extra,
  }
  if (!auth.uid) delete headers['X-User-Id']
  if (auth.enterpriseId) headers['X-Enterprise-Id'] = auth.enterpriseId
  else headers['X-No-Enterprise-Id'] = '1'
  if (auth.domain) headers['X-Domain'] = auth.domain
  else headers['X-No-Department-Info'] = '1'
  return headers
}

/**
 * 请求体归一化。上游只认这几样，其余原样透传：
 * - `stream` 必须为 true（上游拒绝非流式）
 * - `max_completion_tokens` 是 OpenAI 新别名，上游只认 `max_tokens`
 * - `tool_choice` 只接受字符串，对象形态报 400 / code=11101
 * - `stream_options.include_usage` 才会在末帧回 usage
 */
export function prepareBody(body) {
  const out = { ...body }
  out.stream = true
  if (!out.stream_options) out.stream_options = { include_usage: true }
  if (out.max_completion_tokens !== undefined) {
    const alias = out.max_completion_tokens
    delete out.max_completion_tokens
    if (out.max_tokens === undefined && Number.isFinite(alias) && alias > 0) out.max_tokens = Math.trunc(alias)
  }
  if (out.tool_choice && typeof out.tool_choice === 'object') {
    out.tool_choice = out.tool_choice.type === 'function' ? 'required' : 'auto'
  }
  return out
}

/** 上游 {code,msg,data} 信封：code!==0 一律按失败抛出。 */
export function unwrapEnvelope(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('上游返回了非 JSON 响应')
  if (payload.code !== undefined && payload.code !== 0) {
    const error = new Error(`上游返回 code=${payload.code}${payload.msg ? ` msg=${payload.msg}` : ''}`)
    error.upstreamCode = payload.code
    throw error
  }
  return payload.data
}

/** 逐帧读取 SSE，产出解析后的 JSON 对象；[DONE] 结束。 */
export async function* readSse(response) {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let boundary = buffer.indexOf('\n')
    while (boundary >= 0) {
      const line = buffer.slice(0, boundary).trim()
      buffer = buffer.slice(boundary + 1)
      boundary = buffer.indexOf('\n')
      if (!line || line.startsWith(':')) continue
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') return
      try {
        yield JSON.parse(data)
      } catch {
        // 半帧/畸形帧：跳过，不让整条流塌掉
      }
    }
  }
}
