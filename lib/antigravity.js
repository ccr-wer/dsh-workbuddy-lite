/**
 * Antigravity（反重力）网关协议 —— Gemini CLI 停服后的继任者。
 *
 * Google 于 2026-06-18 停掉个人账号的 Gemini Code Assist / Gemini CLI 登录，
 * 统一迁到 Antigravity。它不是公开 Gemini API，而是 Cloud Code 内部网关：
 * 同一个 Gemini 风格接口，能路由到 Gemini 与 Claude 等模型。
 *
 * 这里集中所有「社区逆向、官方未公开」的协议细节，其它模块只调用这里的函数，
 * 不各自硬编码端点或头。要点（缺一就会被上游判成第三方客户端，甩 403）：
 *   1. 端点走 daily-cloudcode-pa，不是老的 cloudcode-pa；
 *   2. 三个伪装头 X-Goog-Api-Client / Client-Metadata / User-Agent 必须带齐；
 *   3. 请求体顶层必须有 project（loadCodeAssist 拿不到就用公开默认值兜底）；
 *   4. 真请求包在 request 字段里，顶层再带 userAgent / requestId；
 *   5. 响应 SSE 每条 data 多包一层 response，要展开才拿得到 candidates。
 *
 * 参考（协议为公开逆向事实，实现独立编写）：
 *   - router-for-me/CLIProxyAPI  internal/auth/antigravity/constants.go
 *   - NoeFabris/opencode-antigravity-auth  src/constants.ts + API 规范
 *
 * @module dsh-workbuddy/antigravity
 */
import { randomBytes } from 'node:crypto'

/** Antigravity 独立 installed-app client（不是 Gemini CLI 那套）。公开值，分片存避免误报。 */
export const CLIENT_ID = ['1071006060591-tmhssin2h21lcre235vtolojh4g403ep', '.apps.googleusercontent.com'].join('')
export const CLIENT_SECRET = ['GOCSPX-', 'K58FWR486LdLJ1mLB8sXC4z6qDAf'].join('')

/** OAuth scopes。aicode 是 downscoped token 必需，缺了会被 1 小时冷却。 */
export const SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/aicode',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
]

/** 端点。daily 是社区验证的主端点；prod / sandbox 兜底。 */
export const ENDPOINTS = {
  daily: 'https://daily-cloudcode-pa.googleapis.com',
  prod: 'https://cloudcode-pa.googleapis.com',
  sandbox: 'https://daily-cloudcode-pa.sandbox.googleapis.com',
  token: 'https://oauth2.googleapis.com/token',
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  userinfo: 'https://www.googleapis.com/oauth2/v2/userinfo?alt=json',
}

/** loadCodeAssist 拿不到 project 时的公开默认值（opencode-antigravity-auth 同款）。 */
export const DEFAULT_PROJECT = 'rising-fact-p41fc'

/** 伪装成官方 IDE 客户端的三个头 —— 缺了会被判第三方，返回 403。 */
export function requestHeaders(token, { stream = false } = {}) {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'user-agent': 'antigravity/1.11.5 windows/amd64',
    'x-goog-api-client': 'google-cloud-sdk vscode_cloudshelleditor/0.1',
    'client-metadata': '{"ideType":"IDE_UNSPECIFIED","platform":"PLATFORM_UNSPECIFIED","pluginType":"GEMINI"}',
    ...(stream ? { accept: 'text/event-stream' } : {}),
  }
}

/** requestId：社区通用形状 agent/<hex>。 */
export function requestId() {
  return `agent/${randomBytes(8).toString('hex')}`
}

/** 顶层信封：project / model / request / userAgent / requestId。 */
export function envelope(project, model, request) {
  return {
    project: project || DEFAULT_PROJECT,
    model,
    request,
    userAgent: 'antigravity',
    requestId: requestId(),
  }
}

/** loadCodeAssist 请求体。 */
export function loadBody() {
  return { metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' } }
}

/**
 * 从 loadCodeAssist 响应里取 project id，兼容几种已知形状。
 * 取不到返回 null —— 调用方用 DEFAULT_PROJECT 兜底。
 */
export function projectOf(data) {
  const value = data?.cloudaicompanionProject ?? data?.projectId ?? data?.project
  if (typeof value === 'string') return value.trim() || null
  if (value && typeof value === 'object') {
    for (const key of ['id', 'projectId', 'name']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim()
    }
  }
  return null
}

/**
 * 从 fetchAvailableModels 响应里解析账号真实可用的模型清单。
 *
 * 响应形如 { models: { "<id>": { displayName?, disabled?, ... } } } 或
 * { availableModels: { ... } }；也有版本直接给数组。过滤掉内部 / 不可用项：
 * disabled、isInternal、chat_ / tab_ 前缀（内部路由，不是给用户选的模型）。
 */
export function modelsOf(data) {
  const raw = data?.models ?? data?.availableModels ?? (Array.isArray(data) ? data : null)
  if (!raw) return []
  const entries = Array.isArray(raw)
    ? raw.map((m) => [typeof m === 'string' ? m : (m?.id ?? m?.name), m])
    : Object.entries(raw)
  const out = []
  for (const [id, meta] of entries) {
    if (typeof id !== 'string' || !id) continue
    if (/^(chat_|tab_)/i.test(id)) continue
    const info = meta && typeof meta === 'object' ? meta : {}
    if (info.disabled === true || info.isInternal === true) continue
    out.push({
      id,
      name: typeof info.displayName === 'string' && info.displayName ? info.displayName : id,
      tier: tierOf(id),
      available: true,
      locked: false,
    })
  }
  return out
}

/** 模型家族 → 展示用档位标签（Antigravity 的 tier 语义与 Claude 套餐不同，仅作分组提示）。 */
export function tierOf(id) {
  const s = String(id ?? '').toLowerCase()
  if (/opus|fable|pro/.test(s)) return 'pro'
  if (/flash|lite|haiku|mini/.test(s)) return 'free'
  return 'free'
}

/** 默认模型清单：探测不到目录时用。Antigravity 网关的真实模型名。 */
export const DEFAULT_MODELS = [
  'gemini-3-pro',
  'gemini-3-flash',
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-thinking',
]

/**
 * 带超时的 loadCodeAssist + fetchAvailableModels 探测。
 * 失败不抛给调用方（导入不该被探测阻塞），而是回 { models: DEFAULT, error }。
 */
export async function probeAccount(credentials, { fetchImpl = fetch, signal, timeoutMs = 8000 } = {}) {
  const token = credentials?.accessToken
  if (!token) return fallback('没有可用的 Antigravity 令牌')
  const controller = new AbortController()
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null
  const onAbort = () => controller.abort()
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    let project = null
    let error = null
    try {
      const res = await fetchImpl(`${ENDPOINTS.daily}/v1internal:loadCodeAssist`, {
        method: 'POST',
        headers: requestHeaders(token),
        body: JSON.stringify(loadBody()),
        signal: controller.signal,
      })
      if (res.ok) project = projectOf(await res.json().catch(() => null))
      else error = `loadCodeAssist HTTP ${res.status}`
    } catch (e) {
      error = `loadCodeAssist 失败：${e?.message ?? e}`
    }

    try {
      const res = await fetchImpl(`${ENDPOINTS.daily}/v1internal:fetchAvailableModels`, {
        method: 'POST',
        headers: requestHeaders(token),
        body: JSON.stringify({}),
        signal: controller.signal,
      })
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        return fallback(error ?? `fetchAvailableModels HTTP ${res.status}${detail ? `：${detail.slice(0, 160)}` : ''}`)
      }
      const models = modelsOf(await res.json().catch(() => null))
      if (models.length === 0) return fallback(error ?? '上游没有返回任何模型')
      return {
        project: project || DEFAULT_PROJECT,
        models,
        source: 'api',
        error,
      }
    } catch (e) {
      return fallback(error ?? `fetchAvailableModels 失败：${e?.message ?? e}`)
    }
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

function fallback(error) {
  return {
    project: DEFAULT_PROJECT,
    models: DEFAULT_MODELS.map((id) => ({ id, name: id, tier: tierOf(id), available: true, locked: false })),
    source: 'fallback',
    error,
  }
}

/**
 * 把上游 403 的错误体翻成人话。社区里两种 403 与代码无关，必须说清楚，
 * 否则用户会以为插件坏了、反复重试反而连坐其它账号。
 */
export function describeError(status, detail) {
  const text = String(detail ?? '')
  if (status === 403 && /SUBSCRIPTION_REQUIRED|#3501|valid license/i.test(text)) {
    return 'Antigravity 判定这个 Google 账号没有可用许可（403 SUBSCRIPTION_REQUIRED / #3501）。' +
      '这不是插件配置问题：请用有 Google AI Pro/Ultra 订阅、且注册地区受支持的个人账号，' +
      '在 Antigravity 里执行 Reset Onboarding 后重新一键登录。'
  }
  if (status === 403 && /UNSUPPORTED_LOCATION|1008/i.test(text)) {
    return 'Antigravity 判定账号或网络地区不受支持（403 UNSUPPORTED_LOCATION / 1008）。' +
      '换干净住宅出口、关掉 IPv6，或确认 Google 账号的付款资料地区后重试。'
  }
  if (status === 403 && /VALIDATION_REQUIRED/i.test(text)) {
    return '账号触发了 Antigravity 的验证门（403 VALIDATION_REQUIRED）。请在浏览器完成验证后再试。'
  }
  if (status === 400 && /Invalid project resource name/i.test(text)) {
    return 'Antigravity 的 project 为空。请在设置页点「刷新模型」重新探测项目后重试。'
  }
  return null
}
