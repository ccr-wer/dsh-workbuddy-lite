/**
 * 订阅账号凭据：发现本机官方 CLI 的登录态、规范化、刷新、构造上游请求。
 *
 * 这里接的是「用户已经付费的订阅账号」（ChatGPT Plus/Pro、Claude Pro/Max、
 * Gemini Code Assist），不是 API Key，也不需要我们去实现登录界面 ——
 * 用户在本机跑一次官方 CLI 登录，本模块读取它写下的凭据文件即可。
 *
 * 协议端点来自公开事实（官方 CLI 与多个开源实现一致）；实现是独立写的，
 * 致谢见 README。
 *
 * 安全约束：
 *   - 凭据文件只认普通文件、拒绝软链、拒绝超大文件
 *   - publicRow() 永不输出 token
 *
 * @module dsh-workbuddy/subscriptions
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { planLabelOf } from './claude-models.js'
import { CLIENT_ID as AGY_CLIENT_ID, CLIENT_SECRET as AGY_CLIENT_SECRET, ENDPOINTS as AGY_ENDPOINTS, DEFAULT_PROJECT, requestHeaders as agyHeaders, projectOf, envelope as agyEnvelope } from './antigravity.js'

/** 官方 CLI 存放凭据的位置（相对 home）。 */
const NATIVE_PATHS = {
  codex: ['.codex', 'auth.json'],
  claude: ['.claude', '.credentials.json'],
  gemini: ['.gemini', 'oauth_creds.json'],
}

const NATIVE_LABELS = {
  codex: 'ChatGPT / Codex',
  claude: 'Claude Pro / Max',
  gemini: 'Antigravity（反重力）',
}

/**
 * Gemini CLI 已于 2026-06-18 停服，这条通道现在走它的继任者 Antigravity。
 * 内部仍沿用 provider id `gemini`（兼容已落盘账号与 sub:<id> 路由），
 * 但端点、OAuth client、请求头、请求体全部按 Antigravity 网关协议。
 * 协议细节集中在 lib/antigravity.js。
 *
 * 本机凭据仍读 ~/.gemini/oauth_creds.json —— Antigravity 桌面端与 Gemini CLI
 * 共用同一个 Google 登录态目录；设置页一键登录会用 Antigravity 自己的
 * client id 重新授权，无需装官方客户端。
 */
/** 未登录时直接告诉用户该跑哪条官方 CLI 命令。 */
const CLI_LOGIN_HINT = {
  codex: 'codex login（选 ChatGPT 账号，不要 API Key）',
  claude: 'claude login',
  gemini: '在设置页点 Antigravity 的「一键登录」（Google 账号授权）',
}

/** 桌面端 / 内置路由：只显示状态，不走导入流程。 */
const BUILTIN_LABELS = {
  'workbuddy-cn': 'WorkBuddy 国内版',
  'workbuddy-global': 'WorkBuddy 国际版',
  'workbuddy-desktop': 'WorkBuddy 桌面版',
}

/** 订阅请求端点。 */
export const ENDPOINTS = {
  codexToken: 'https://auth.openai.com/oauth/token',
  codexResponses: 'https://chatgpt.com/backend-api/codex/responses',
  codexQuota: 'https://chatgpt.com/backend-api/wham/usage',
  claudeMessages: 'https://api.anthropic.com/v1/messages',
  claudeQuota: 'https://api.anthropic.com/api/oauth/usage',
  geminiToken: AGY_ENDPOINTS.token,
  // Antigravity 网关：daily 是社区验证的主端点；路径与原 Gemini CLI 相同但语义不同。
  geminiLoad: `${AGY_ENDPOINTS.daily}/v1internal:loadCodeAssist`,
  geminiModels: `${AGY_ENDPOINTS.daily}/v1internal:fetchAvailableModels`,
  geminiGenerate: `${AGY_ENDPOINTS.daily}/v1internal:streamGenerateContent?alt=sse`,
}

// Gemini / Antigravity 的 OAuth client 已迁到 lib/antigravity.js（同一套协议）。
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
// Claude Code 的公开 installed-app client（官方 CLI 同款，全体用户共用）。
// access token 只有 8 小时，不刷新的话每天都要重新导入一次。
const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const CLAUDE_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'
const CLAUDE_CLI_UA = 'claude-cli/1.0.56 (external, cli)'
const MAX_CREDENTIAL_BYTES = 4 * 1024 * 1024

/** 读私钥文件：拒绝软链、目录、超大文件。 */
function readPrivate(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CREDENTIAL_BYTES) {
    throw new Error('凭据文件不可读')
  }
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** 解析 JWT 的 payload（只看 exp / 账号 id，不验签——签名由上游验）。 */
export function jwtPayload(token) {
  try {
    const parts = String(token).split('.')
    if (parts.length < 2) return {}
    const value = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch { return {} }
}

/** dsh 的真 home；设置页和登录脚本都按这个规则找令牌。 */
function dshHome(home = homedir()) {
  return process.env.DSH_HOME || join(home, '.dsh')
}

/**
 * 扫桌面端登录态。它们不是 API Key 网关，也不走订阅导入：
 * WorkBuddy 已经由默认 adapter 接入，Qoder 没有公开订阅端点，只报告状态。
 */
export function desktopCandidates(home = homedir()) {
  const found = []
  const dsh = dshHome(home)

  const workbuddyFiles = [
    ['workbuddy-cn', 'workbuddy-auth.json'],
    ['workbuddy-global', 'workbuddy-auth-global.json'],
  ]
  for (const [provider, file] of workbuddyFiles) {
    const full = join(dsh, file)
    try {
      if (!existsSync(full)) continue
      const auth = readPrivate(full)
      if (!auth.accessToken) continue
      found.push({
        provider,
        label: BUILTIN_LABELS[provider],
        kind: 'builtin',
        importable: false,
        status: 'enabled',
        file: full,
        expiresAt: Number.isFinite(auth.expiresAt) ? auth.expiresAt : null,
        account: auth.nickname || auth.uid || null,
        note: '默认已启用，无需导入',
      })
    } catch {
      // 令牌文件损坏或权限不对时静默跳过，不把内容暴露到 UI。
    }
  }

  const wbDesktop = join(home, '.workbuddy-ai', 'workbuddy.db')
  if (existsSync(wbDesktop)) {
    found.push({
      provider: 'workbuddy-desktop',
      label: BUILTIN_LABELS['workbuddy-desktop'],
      kind: 'desktop',
      importable: false,
      status: 'detected',
      file: wbDesktop,
      note: '检测到桌面版登录态；模型走默认 WorkBuddy 路由',
    })
  }

  return found
}

/**
 * 从本机发现可用的订阅凭据与桌面端登录态。
 * 只返回「有没有、什么类型、过期时间」，不返回 token。
 */
export function discover(home = homedir()) {
  const found = []
  for (const [provider, parts] of Object.entries(NATIVE_PATHS)) {
    const file = join(home, ...parts)
    const base = {
      provider,
      label: NATIVE_LABELS[provider],
      kind: 'cli',
      file,
      expiresAt: null,
      canRefresh: false,
    }

    // 即使没登录也返回一行，让用户知道「缺什么、该跑什么」，而不是面对空白页。
    if (!existsSync(file)) {
      found.push({
        ...base,
        importable: false,
        status: 'missing',
        note: `未登录：运行 ${CLI_LOGIN_HINT[provider]}`,
      })
      continue
    }

    try {
      const credential = normalizeCredential(provider, readPrivate(file))
      found.push({
        ...base,
        importable: true,
        status: 'available',
        note: {
          codex: 'ChatGPT 订阅，可直接导入',
          claude: 'Claude Pro / Max，可直接导入',
          gemini: 'Antigravity（反重力），可直接导入',
        }[provider] ?? '',
        expiresAt: credential.expiresAt ?? null,
        // 只回一个布尔：有没有 refresh token。不回值。
        canRefresh: Boolean(credential.refreshToken),
      })
    } catch {
      // 文件存在但格式不对 → 不暴露原因（可能含敏感信息），只给重登指引。
      found.push({
        ...base,
        importable: false,
        status: 'invalid',
        note: `凭据不可用：请重新运行 ${CLI_LOGIN_HINT[provider]}`,
      })
    }
  }
  found.push(...desktopCandidates(home))
  return found
}

/** 从本机读取并规范化某个平台的凭据（供导入用，含 token）。 */
export function readNativeCredential(provider, home = homedir()) {
  const parts = NATIVE_PATHS[provider]
  if (!parts) throw new Error(`不支持的订阅平台：${provider}`)
  const file = join(home, ...parts)
  if (!existsSync(file)) throw new Error(`本机没有 ${NATIVE_LABELS[provider]} 的登录凭据；请先在官方 CLI 里登录`)
  return normalizeCredential(provider, readPrivate(file))
}

/** 把各家原始凭据文件规范化成统一形状。 */
export function normalizeCredential(provider, raw) {
  if (!raw || typeof raw !== 'object') throw new Error('凭据格式不正确')

  if (provider === 'codex') {
    // 新版 Codex CLI 有 auth_mode=apikey，那是 API Key 不是订阅，不能当订阅接。
    if (String(raw.auth_mode ?? '') === 'apikey' || raw.OPENAI_API_KEY) {
      throw new Error('本机 Codex 用的是 API Key 模式，不是 ChatGPT 订阅。请改用 `codex login` 走 ChatGPT 账号登录')
    }
    const tokens = raw.tokens
    if (!tokens || typeof tokens.access_token !== 'string' || !tokens.access_token) {
      throw new Error('Codex auth.json 里没有 access_token')
    }
    const claims = jwtPayload(tokens.access_token)
    const identity = jwtPayload(tokens.id_token ?? '')['https://api.openai.com/auth']
    const accessIdentity = claims['https://api.openai.com/auth']
    return {
      provider,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      idToken: tokens.id_token || null,
      accountId: tokens.account_id || identity?.chatgpt_account_id || accessIdentity?.chatgpt_account_id || null,
      expiresAt: Number.isFinite(claims.exp) ? claims.exp * 1000 : null,
      plan: null,
      project: null,
    }
  }

  if (provider === 'claude') {
    const oauth = raw.claudeAiOauth
    if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken) {
      throw new Error('Claude .credentials.json 里没有 claudeAiOauth.accessToken')
    }
    return {
      provider,
      accessToken: oauth.accessToken,
      refreshToken: oauth.refreshToken || null,
      idToken: null,
      accountId: null,
      expiresAt: Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null,
      plan: oauth.subscriptionType || null,
      project: null,
    }
  }

  if (provider === 'gemini') {
    const accessToken = typeof raw.access_token === 'string' ? raw.access_token : null
    const refreshToken = typeof raw.refresh_token === 'string' ? raw.refresh_token : null
    if (!accessToken && !refreshToken) throw new Error('Gemini oauth_creds.json 里没有可用的 token')
    return {
      provider,
      accessToken,
      refreshToken,
      idToken: null,
      accountId: null,
      expiresAt: Number.isFinite(raw.expiry_date) ? raw.expiry_date : null,
      plan: null,
      project: typeof raw.project === 'string' ? raw.project : null,
    }
  }

  throw new Error(`不支持的订阅平台：${provider}`)
}

/**
 * 对外输出：绝不携带 token。
 *
 * `modelList` 是探测出来的完整清单（含 locked 的付费型号），设置页据此画
 * 「可用 / 需升级」；`models` 保留纯 id 数组，兼容早期前端。
 */
export function publicAccount(account) {
  const modelList = Array.isArray(account.modelList) ? account.modelList : []
  const plan = account.plan ?? account.credentials?.plan ?? null
  const usable = modelList.length > 0
    ? modelList.filter((m) => !m.locked).length
    : (account.models ?? []).length
  return {
    id: account.id,
    provider: account.provider,
    label: account.label,
    models: account.models ?? [],
    modelList,
    usable,
    enabled: account.enabled !== false,
    expiresAt: account.credentials?.expiresAt ?? null,
    plan,
    planLabel: planLabelOf(plan),
    probedAt: account.probedAt ?? null,
    canRefresh: Boolean(account.credentials?.refreshToken),
  }
}

/** token 是否快过期（提前 30 秒刷新）。 */
export function tokenDue(account) {
  const c = account.credentials
  return !c.accessToken || (c.expiresAt !== null && c.expiresAt <= Date.now() + 30_000)
}

/**
 * 刷新 token。Codex 与 Gemini 有公开 refresh 端点；Claude 由官方 CLI 自己管，
 * 过期就提示重新导入。
 */
export async function refreshToken(account, { fetchImpl = fetch, signal } = {}) {
  const c = account.credentials
  if (!c.refreshToken) {
    const error = new Error(account.provider === 'claude'
      ? 'Claude 订阅凭据里没有 refresh token，请在设置页重新登录一次'
      : '订阅凭据需要重新导入')
    error.code = 'AUTH_REQUIRED'
    throw error
  }

  // Claude：JSON 编码 + claude-cli UA（与官方 CLI 一致），token 端点已迁到
  // platform.claude.com（console.anthropic.com 对 refresh grant 返回 404）。
  if (account.provider === 'claude') {
    const response = await fetchImpl(CLAUDE_TOKEN_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': CLAUDE_CLI_UA,
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: c.refreshToken,
        client_id: CLAUDE_CLIENT_ID,
      }),
      signal,
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || typeof data?.access_token !== 'string' || !data.access_token) {
      const error = new Error(`Claude 令牌刷新失败（HTTP ${response.status}）：请在设置页重新登录一次`)
      error.code = 'AUTH_REQUIRED'
      throw error
    }
    return {
      ...account,
      credentials: {
        ...c,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || c.refreshToken,
        expiresAt: Number.isFinite(data.expires_in) ? Date.now() + data.expires_in * 1000 : null,
      },
    }
  }

  const form = {
    grant_type: 'refresh_token',
    refresh_token: c.refreshToken,
    client_id: account.provider === 'codex' ? CODEX_CLIENT_ID : AGY_CLIENT_ID,
    ...(account.provider === 'gemini' ? { client_secret: AGY_CLIENT_SECRET } : {}),
  }
  const url = account.provider === 'codex' ? ENDPOINTS.codexToken : ENDPOINTS.geminiToken
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal,
  })
  if (!response.ok) {
    const error = new Error(`刷新订阅 token 失败（HTTP ${response.status}）`)
    error.code = 'AUTH_REQUIRED'
    throw error
  }
  const fresh = await response.json()
  if (typeof fresh.access_token !== 'string' || !fresh.access_token) {
    const error = new Error('订阅 token 刷新响应里没有 access_token')
    error.code = 'AUTH_REQUIRED'
    throw error
  }
  const expiresAt = Number.isFinite(fresh.expires_in) ? Date.now() + fresh.expires_in * 1000 : null
  return {
    ...account,
    credentials: {
      ...c,
      accessToken: fresh.access_token,
      refreshToken: fresh.refresh_token || c.refreshToken,
      idToken: fresh.id_token || c.idToken,
      expiresAt,
    },
  }
}

/**
 * 构造一次订阅请求的端点、头与 wire 协议。
 * 返回的对象不含 token 之外的敏感字段；token 由调用方放进 Authorization。
 */
export async function resolveSubscription(account, model, { fetchImpl = fetch, signal, getToken } = {}) {
  const token = await getToken(account, signal)
  let current = account

  // Antigravity 需要 project id，缓存在账号里；拿不到用公开默认值兜底，
  // 不能让一次 loadCodeAssist 抖动就卡死整个通道。
  if (account.provider === 'gemini' && !current.credentials.project) {
    try {
      const response = await fetchImpl(ENDPOINTS.geminiLoad, {
        method: 'POST',
        headers: agyHeaders(token),
        body: JSON.stringify({ metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' } }),
        signal,
      })
      if (response.ok) {
        const project = projectOf(await response.json().catch(() => null))
        if (project && project.length <= 256) {
          current = { ...current, credentials: { ...current.credentials, project } }
        }
      }
    } catch { /* 探测失败：下面用默认 project，不影响发送 */ }
  }

  const endpoint = account.provider === 'codex' ? ENDPOINTS.codexResponses
    : account.provider === 'claude' ? ENDPOINTS.claudeMessages
    : ENDPOINTS.geminiGenerate

  const headers = account.provider === 'gemini'
    ? agyHeaders(token, { stream: true })
    : {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...(account.provider === 'claude' ? {
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20',
        } : {}),
        ...(account.provider === 'codex' && account.credentials.accountId
          ? { 'chatgpt-account-id': account.credentials.accountId } : {}),
      }

  return {
    account: current,
    token,
    model,
    endpoint,
    headers,
    wire: account.provider === 'codex' ? 'responses'
      : account.provider === 'claude' ? 'messages' : 'gemini',
    project: account.provider === 'gemini'
      ? (current.credentials.project || DEFAULT_PROJECT)
      : (current.credentials.project ?? null),
  }
}
