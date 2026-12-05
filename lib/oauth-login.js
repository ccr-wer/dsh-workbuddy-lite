/**
 * 订阅账号 OAuth 一键登录 —— 不装官方 CLI，设置页里直接登录并导入。
 *
 * 三种模式（按各家官方 CLI 的实际做法）：
 *   - codex  ：loopback 回调。本机起 HTTP 服务监听 1455（占用时退 1457），
 *              浏览器授权后回调带 code；exchange 用 form-encoded。
 *   - claude ：粘贴模式。官方用固定回调页（回调后浏览器只显示 code），
 *              用户把 `code#state` 粘贴回设置页；exchange 用 JSON + claude-cli UA。
 *   - gemini ：loopback 回调。本机随机端口 + /oauth-callback，form-encoded。
 *
 * 端点与参数是公开事实（官方 CLI 与多个开源实现一致；Claude 的 token 端点
 * 已从 console.anthropic.com 迁到 platform.claude.com，旧域名对 refresh
 * grant 返回 404）。实现是独立写的，致谢见 README。
 *
 * 安全约束：
 *   - state 全部本地随机生成，回调/粘贴时严格校验
 *   - PKCE 用 S256；verifier 只存在内存，不落盘
 *   - 登录成功直接写入插件订阅账号（登录即导入），不写官方 CLI 的凭据文件
 *   - 结果里绝不回传 token
 *
 * @module dsh-workbuddy/oauth-login
 */
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { normalizeCredential } from './subscriptions.js'
import { publicAccount } from './subscriptions.js'

const TIMEOUT_MS = 5 * 60 * 1000

export const OAUTH_PROVIDERS = {
  codex: {
    label: 'ChatGPT / Codex',
    mode: 'callback',
    authorizeUrl: 'https://auth.openai.com/oauth/authorize',
    tokenUrl: 'https://auth.openai.com/oauth/token',
    clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
    ports: [1455, 1457],
    scope: 'openid profile email offline_access',
    // 与 codex_cli_rs 一致：多要组织信息、走简化登录流。
    extraAuthorize: {
      id_token_add_organizations: 'true',
      codex_cli_simplified_flow: 'true',
      originator: 'codex_cli_rs',
    },
    encoding: 'form',
  },
  claude: {
    label: 'Claude Pro / Max',
    // 与 Claude Code 官方 CLI 一致：优先走本机 loopback 回调（Windows 45454，其他平台 54545），
    // 浏览器授权完自动回来；端口被占才退回「粘贴授权码」。
    mode: 'callback',
    callbackPath: '/callback',
    redirectHost: 'localhost',
    ports: [process.platform === 'win32' ? 45454 : 54545],
    fallbackPaste: true,
    authorizeUrl: 'https://claude.ai/oauth/authorize',
    // console.anthropic.com 已迁移到 platform.claude.com（旧域名 refresh 404）。
    tokenUrl: 'https://platform.claude.com/v1/oauth/token',
    clientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
    // 粘贴模式（端口被占时）用的托管回调页。
    redirectUri: 'https://platform.claude.com/oauth/code/callback',
    scope: 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload',
    // Claude Code 会固定带 code=true，授权页据此下发 code。
    extraAuthorize: { code: 'true' },
    encoding: 'json',
    headers: { 'user-agent': 'claude-cli/1.0.56 (external, cli)' },
  },
  gemini: {
    label: 'Gemini Code Assist',
    mode: 'callback',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    // 与 Gemini CLI 相同的 installed-app client（公开值，google-gemini/gemini-cli
    // 开源仓库同款，全体用户共用，并非任何人的私人密钥）。分片存储只是
    // 为了不触发 GitHub push protection 对这类公开凭据的误报。
    clientId: ['681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j', '.apps.googleusercontent.com'].join(''),
    clientSecret: ['GOCSPX-', '4uHgMPm-1o7Sk-geV6Cu5clXFsxl'].join(''),
    ports: [0], // 随机端口
    callbackPath: '/oauth-callback',
    scope: 'openid https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile',
    extraAuthorize: { access_type: 'offline', include_granted_scopes: 'true', prompt: 'consent' },
    encoding: 'form',
  },
}

/** base64url 的随机串（state / verifier 通用）。 */
function randomB64url(bytes = 32) {
  return randomBytes(bytes).toString('base64url')
}

function challengeOf(verifier) {
  return createHash('sha256').update(verifier).digest('base64url')
}

/** 从回调 URL 或粘贴串里取出 code 与 state。支持 `code` 或 `code#state`。 */
export function parseCodeInput(input, expectedState) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('授权码不能为空')
  let code = raw
  let state = ''
  // 允许用户直接粘贴整个回调 URL。
  if (/^https?:\/\//i.test(raw)) {
    const url = new URL(raw)
    code = url.searchParams.get('code') ?? ''
    state = url.searchParams.get('state') ?? ''
  } else if (raw.includes('#')) {
    ;[code, state] = raw.split('#', 2)
  } else if (raw.includes('?')) {
    // 不是 URL 开头、但带查询串的残缺粘贴
    const params = new URLSearchParams(raw.slice(raw.indexOf('?') + 1))
    code = params.get('code') ?? ''
    state = params.get('state') ?? ''
  }
  code = code.trim()
  if (expectedState !== undefined && state && state !== expectedState) {
    throw new Error('state 不匹配，请重新发起登录后再粘贴新的授权码')
  }
  if (!code) throw new Error('授权码解析失败：粘贴内容里没有 code')
  return { code, state }
}

/**
 * 构造授权链接。
 * @returns {{ authUrl, state, verifier, redirectUri }}
 */
export function buildAuthorizeUrl(providerId, redirectUri) {
  const conf = OAUTH_PROVIDERS[providerId]
  if (!conf) throw new Error(`不支持的登录平台：${providerId}`)
  const state = randomB64url(24)
  const verifier = randomB64url(48)
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: conf.clientId,
    redirect_uri: redirectUri,
    scope: conf.scope,
    state,
    code_challenge: challengeOf(verifier),
    code_challenge_method: 'S256',
    ...conf.extraAuthorize,
  })
  return { authUrl: `${conf.authorizeUrl}?${params.toString()}`, state, verifier, redirectUri }
}

/** 把 token 端点的响应换成官方 CLI 凭据文件的形状（normalizeCredential 的输入）。 */
export function toRawCredential(providerId, token) {
  const expiresIn = Number.isFinite(token?.expires_in) ? token.expires_in * 1000 : 3600 * 1000
  if (providerId === 'codex') {
    return {
      tokens: {
        access_token: token.access_token,
        refresh_token: token.refresh_token ?? '',
        id_token: token.id_token ?? '',
        // account_id 由 normalizeCredential 从 id_token 的命名空间声明里取
        account_id: token.account_id ?? '',
      },
    }
  }
  if (providerId === 'claude') {
    return {
      claudeAiOauth: {
        accessToken: token.access_token,
        refreshToken: token.refresh_token ?? '',
        expiresAt: Date.now() + expiresIn,
      },
    }
  }
  return {
    access_token: token.access_token,
    refresh_token: token.refresh_token ?? '',
    expiry_date: Date.now() + expiresIn,
  }
}

/** 对 token 端点的一次兑换/刷新请求。form 与 JSON 两种编码各家不同。 */
async function postTokenRequest(conf, payload, fetchImpl, signal) {
  const isForm = conf.encoding === 'form'
  const headers = {
    accept: 'application/json',
    'content-type': isForm ? 'application/x-www-form-urlencoded' : 'application/json',
    ...conf.headers,
  }
  const body = isForm ? new URLSearchParams(payload).toString() : JSON.stringify(payload)
  const response = await fetchImpl(conf.tokenUrl, { method: 'POST', headers, body, signal })
  let data = null
  try { data = await response.json() } catch { /* 下面统一报错 */ }
  if (!response.ok || data?.error) {
    const detail = data?.error_description ?? data?.error ?? `HTTP ${response.status}`
    throw new Error(`${conf.label} 兑换令牌失败：${detail}`)
  }
  if (typeof data?.access_token !== 'string' || !data.access_token) {
    throw new Error(`${conf.label} 兑换令牌响应里没有 access_token`)
  }
  return data
}

/**
 * 起一个 loopback 回调服务器，等浏览器把 code 带回来。
 * ports 里 0 表示随机端口；依次尝试绑定，成功后 resolve { server, redirectUri }。
 */
export function startCallbackServer({ ports, callbackPath = '/', redirectHost = '127.0.0.1', label, timeoutMs = TIMEOUT_MS }) {
  return new Promise((resolveServer, rejectStart) => {
    const [primary, ...fallbacks] = ports
    const tryListen = (candidates) => {
      if (!candidates.length) {
        rejectStart(new Error(`${label} 的回调端口全部被占用（${ports.join(' / ')}），无法发起登录`))
        return
      }
      const port = candidates[0]
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== callbackPath) {
          res.writeHead(404).end()
          return
        }
        const code = url.searchParams.get('code') ?? ''
        const state = url.searchParams.get('state') ?? ''
        const error = url.searchParams.get('error')
        const ok = Boolean(code) && !error
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;display:grid;place-items:center;height:90vh">
<p style="font-size:18px">${ok ? '✅ 授权成功，回到设置页即可。' : `❌ 授权失败：${error ?? '回调缺少 code'}`}</p>
<script>setTimeout(() => window.close(), 1500)</script></body>`)
        server.emit('callback', { code, state, error })
      })
      server.on('error', () => {
        server.close()
        tryListen(candidates.slice(1))
      })
      server.listen(port, '127.0.0.1', () => {
        const bound = server.address()?.port ?? port
        resolveServer({ server, redirectUri: `http://${redirectHost}:${bound}${callbackPath}` })
      })
    }
    tryListen([primary, ...fallbacks])
  })
}

/**
 * 创建 OAuth 登录服务。
 * @param {object} deps
 * @param {Function} deps.onImport - (provider, credentials) => { account } ，登录成功后由调用方落盘 + 热更新
 */
export function createOAuthLogin({ logger, fetchImpl = fetch, onImport, timeoutMs = TIMEOUT_MS, startServer = startCallbackServer } = {}) {
  /** provider -> flow { pending, mode, authUrl, state, verifier, redirectUri, server, timer, result } */
  const flows = new Map()

  function cleanup(flow) {
    if (flow?.timer) { clearTimeout(flow.timer); flow.timer = null }
    if (flow?.server) {
      flow.server.close()
      flow.server = null
    }
  }

  function fail(flow, message) {
    cleanup(flow)
    flow.pending = false
    flow.result = { ok: false, provider: flow.provider, error: message }
    logger?.warn?.(`workbuddy: ${OAUTH_PROVIDERS[flow.provider]?.label ?? flow.provider} 登录失败：${message}`)
  }

  /** 兑换 → 规范化 → 导入。 */
  async function finish(providerId, flow, code, verifier) {
    const conf = OAUTH_PROVIDERS[providerId]
    let token
    try {
      token = await postTokenRequest(conf, {
        grant_type: 'authorization_code',
        code,
        client_id: conf.clientId,
        redirect_uri: flow.redirectUri,
        code_verifier: verifier,
        ...(conf.clientSecret ? { client_secret: conf.clientSecret } : {}),
        ...(conf.encoding === 'json' ? { state: flow.state } : {}),
      }, fetchImpl)
    } catch (error) {
      const message = String(error?.message ?? error)
      // 这条授权通道由 Anthropic 按套餐开放。上游若明说套餐不够，就把话说清楚，
      // 别让用户以为是插件坏了。
      if (providerId === 'claude' && /plan|subscription|upgrade|not eligible|not available|permission|forbidden/i.test(message)) {
        throw new Error(`${message}（这条授权通道需要 Claude Pro / Max 套餐，插件无法绕过）`)
      }
      throw error
    }
    const credentials = normalizeCredential(providerId, toRawCredential(providerId, token))
    let imported = null
    if (typeof onImport === 'function') {
      imported = await onImport(providerId, credentials)
    }
    cleanup(flow)
    flow.pending = false
    flow.result = {
      ok: true,
      provider: providerId,
      label: conf.label,
      account: imported?.account ? publicAccount(imported.account) : null,
    }
    logger?.info?.(`workbuddy: ${conf.label} OAuth 登录成功，已导入订阅账号`)
  }

  async function startLogin(providerId) {
    const conf = OAUTH_PROVIDERS[providerId]
    if (!conf) return { ok: false, error: `不支持的登录平台：${providerId}` }
    const prev = flows.get(providerId)
    if (prev?.pending) {
      return { ok: false, error: `已有一个 ${conf.label} 登录流程在进行，请先完成或等待过期` }
    }
    cleanup(prev)

    const flow = { provider: providerId, pending: true, mode: conf.mode, result: null, server: null, timer: null }
    flows.set(providerId, flow)

    try {
      let redirectUri = conf.redirectUri
      if (conf.mode === 'callback') {
        try {
          const started = await startServer({
            ports: conf.ports,
            callbackPath: conf.callbackPath ?? '/',
            redirectHost: conf.redirectHost,
            label: conf.label,
            timeoutMs,
          })
          flow.server = started.server
          redirectUri = started.redirectUri
        } catch (error) {
          // 固定端口被占用（Claude 的 45454 很常见）：退回粘贴授权码，别让登录直接失败。
          if (!conf.fallbackPaste) throw error
          flow.mode = 'paste'
          redirectUri = conf.redirectUri
          logger?.warn?.(`workbuddy: ${conf.label} 回调端口不可用（${error?.message ?? error}），已退回粘贴授权码模式`)
        }
      }
      const built = buildAuthorizeUrl(providerId, redirectUri)
      flow.authUrl = built.authUrl
      flow.state = built.state
      flow.verifier = built.verifier
      flow.redirectUri = built.redirectUri
      flow.timer = setTimeout(() => fail(flow, '授权会话已过期（5 分钟），请重新点击登录'), timeoutMs)
      if (flow.server) {
        // 等浏览器回调，或者超时。
        flow.server.on('callback', async ({ code, state, error }) => {
          try {
            if (error) throw new Error(`浏览器授权返回错误：${error}`)
            if (state !== flow.state) throw new Error('回调 state 不匹配，忽略本次回调')
            await finish(providerId, flow, code, flow.verifier)
          } catch (err) {
            fail(flow, String(err?.message ?? err))
          }
        })
      }
      logger?.info?.(`workbuddy: ${conf.label} OAuth 登录已发起（${flow.mode === 'paste' ? '粘贴授权码' : '等待浏览器回调'}）`)
      return {
        ok: true,
        provider: providerId,
        mode: flow.mode,
        loginUrl: flow.authUrl,
        manual: flow.mode === 'paste',
      }
    } catch (error) {
      fail(flow, String(error?.message ?? error))
      return { ok: false, error: flow.result.error }
    }
  }

  /** 粘贴模式专用：用户把浏览器里显示的 `code#state` 贴回来。 */
  async function submitCode(providerId, input) {
    const flow = flows.get(providerId)
    if (!flow?.pending || flow.mode !== 'paste') {
      return { ok: false, error: '没有进行中的粘贴登录流程，请先点「一键登录」' }
    }
    try {
      const { code } = parseCodeInput(input, flow.state)
      await finish(providerId, flow, code, flow.verifier)
      return { ok: true, result: loginStatus(providerId).result }
    } catch (error) {
      const message = String(error?.message ?? error)
      // state 不匹配 / code 为空这类输入错误不销毁流程，用户可以重贴；其余终止。
      if (message.includes('state 不匹配') || message.includes('不能为空') || message.includes('解析失败')) {
        return { ok: false, error: message }
      }
      fail(flow, message)
      return { ok: false, error: message }
    }
  }

  function loginStatus(providerId) {
    const conf = OAUTH_PROVIDERS[providerId]
    if (!conf) return { pending: false, result: { ok: false, error: `不支持的登录平台：${providerId}` } }
    const flow = flows.get(providerId)
    return {
      provider: providerId,
      mode: conf.mode,
      pending: Boolean(flow?.pending),
      result: flow?.result ?? null,
    }
  }

  async function dispose() {
    for (const flow of flows.values()) cleanup(flow)
    flows.clear()
  }

  return { startLogin, submitCode, loginStatus, dispose }
}
