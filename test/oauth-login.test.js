/**
 * lib/oauth-login.js —— 一键 OAuth 登录。
 *
 * 全链路用 mock fetch + 真实 loopback 回调（codex/gemini 起的是真的 HTTP 服务，
 * 测试直接向它发回调请求），只有上游 token 端点是假的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createOAuthLogin, buildAuthorizeUrl, parseCodeInput, toRawCredential,
  startCallbackServer, OAUTH_PROVIDERS,
} from '../lib/oauth-login.js'
import { normalizeCredential } from '../lib/subscriptions.js'

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')

/** 最小可用 codex JWT（exp 在一年后，带命名空间声明）。access_token / id_token 都是 JWT。 */
const codexJwt = [
  b64url({ alg: 'RS256', typ: 'JWT' }),
  b64url({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-001' } }),
  'sig',
].join('.')

function mockFetch(handler) {
  return async (url, init) => {
    const response = handler(new URL(String(url)), init ?? {})
    // 模拟 Response：测试里只需要 ok / json()。
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => response.body,
    }
  }
}

test('buildAuthorizeUrl：codex 带官方扩展参数与 S256 PKCE', async () => {
  const { createHash } = await import('node:crypto')
  const out = buildAuthorizeUrl('codex', 'http://127.0.0.1:1455/')
  const url = new URL(out.authUrl)
  assert.equal(url.origin + url.pathname, 'https://auth.openai.com/oauth/authorize')
  assert.equal(url.searchParams.get('client_id'), OAUTH_PROVIDERS.codex.clientId)
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('originator'), 'codex_cli_rs')
  assert.ok(url.searchParams.get('scope').includes('offline_access'))
  // PKCE 配对：challenge == S256(verifier)
  assert.equal(
    url.searchParams.get('code_challenge'),
    createHash('sha256').update(out.verifier).digest('base64url'),
  )
  assert.equal(out.redirectUri, 'http://127.0.0.1:1455/')
})

test('buildAuthorizeUrl：PKCE challenge 与 verifier 配对（三家通用）', async () => {
  const { createHash } = await import('node:crypto')
  for (const provider of ['codex', 'claude', 'gemini']) {
    const out = buildAuthorizeUrl(provider, OAUTH_PROVIDERS[provider].redirectUri ?? 'http://127.0.0.1:9/x')
    const url = new URL(out.authUrl)
    assert.equal(
      url.searchParams.get('code_challenge'),
      createHash('sha256').update(out.verifier).digest('base64url'),
    )
    assert.ok(url.searchParams.get('state').length >= 20)
  }
})

test('buildAuthorizeUrl：claude 走本机 loopback 回调（带 code=true），gemini 带 offline/consent', () => {
  // 与 Claude Code 官方 CLI 一致：默认本机回调，端口按平台固定。
  assert.equal(OAUTH_PROVIDERS.claude.mode, 'callback')
  assert.equal(OAUTH_PROVIDERS.claude.callbackPath, '/callback')
  assert.equal(OAUTH_PROVIDERS.claude.redirectHost, 'localhost')
  assert.deepEqual(OAUTH_PROVIDERS.claude.ports, [process.platform === 'win32' ? 45454 : 54545])
  assert.equal(OAUTH_PROVIDERS.claude.fallbackPaste, true)

  const claude = new URL(buildAuthorizeUrl('claude', 'http://localhost:45454/callback').authUrl)
  assert.equal(claude.origin + claude.pathname, 'https://claude.ai/oauth/authorize')
  assert.equal(claude.searchParams.get('redirect_uri'), 'http://localhost:45454/callback')
  assert.equal(claude.searchParams.get('code'), 'true')

  const gemini = new URL(buildAuthorizeUrl('gemini', 'http://127.0.0.1:9/oauth-callback').authUrl)
  assert.equal(gemini.origin + gemini.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(gemini.searchParams.get('access_type'), 'offline')
  // 强制选账号，避免静默登进默认（可能没订阅）的账号
  assert.equal(gemini.searchParams.get('prompt'), 'select_account consent')
  // Antigravity 网关必需的 scope
  assert.ok(gemini.searchParams.get('scope').includes('cloud-platform'))
  assert.ok(gemini.searchParams.get('scope').includes('/auth/aicode'))
})

test('parseCodeInput：code / code#state / 完整 URL / 校验 state', () => {
  assert.deepEqual(parseCodeInput('abc123'), { code: 'abc123', state: '' })
  assert.deepEqual(parseCodeInput('abc123#st-1'), { code: 'abc123', state: 'st-1' })
  assert.deepEqual(
    parseCodeInput('https://platform.claude.com/oauth/code/callback?code=xyz&state=st-2'),
    { code: 'xyz', state: 'st-2' },
  )
  // state 校验
  assert.deepEqual(parseCodeInput('abc#st-9', 'st-9'), { code: 'abc', state: 'st-9' })
  assert.throws(() => parseCodeInput('abc#wrong', 'expected'), /state 不匹配/)
  assert.throws(() => parseCodeInput(''), /不能为空/)
})

test('toRawCredential + normalizeCredential：三家形状互认', () => {
  const codex = normalizeCredential('codex', toRawCredential('codex', {
    access_token: codexJwt, refresh_token: 'rt-1', id_token: codexJwt, expires_in: 3600,
  }))
  assert.equal(codex.accountId, 'acct-001')
  assert.equal(codex.refreshToken, 'rt-1')
  assert.ok(Number.isFinite(codex.expiresAt))

  const claude = normalizeCredential('claude', toRawCredential('claude', {
    access_token: 'at-2', refresh_token: 'rt-2', expires_in: 7200,
  }))
  assert.equal(claude.accessToken, 'at-2')
  assert.ok(claude.expiresAt > Date.now())

  const gemini = normalizeCredential('gemini', toRawCredential('gemini', {
    access_token: 'at-3', refresh_token: 'rt-3', expires_in: 3600,
  }))
  assert.equal(gemini.refreshToken, 'rt-3')
  assert.ok(gemini.expiresAt > Date.now())
})

test('createOAuthLogin：codex 回调模式全链路（真实 loopback 回调 + mock 兑换 + 自动导入）', async () => {
  const imported = []
  const oauthLogin = createOAuthLogin({
    fetchImpl: mockFetch(() => ({
      status: 200,
      body: { access_token: codexJwt, refresh_token: 'cx-rt', id_token: codexJwt, expires_in: 3600 },
    })),
    onImport: (provider, credentials) => { imported.push({ provider, credentials }) },
  })
  const out = await oauthLogin.startLogin('codex')
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'callback')

  // 授权链接里带 redirect_uri 参数；真实回调服务器就落在那个端口上
  const authUrl = new URL(out.loginUrl)
  assert.equal(authUrl.origin + authUrl.pathname, 'https://auth.openai.com/oauth/authorize')
  assert.ok(out.loginUrl.includes('redirect_uri=http%3A%2F%2F127.0.0.1%3A'))
  const state = authUrl.searchParams.get('state')
  const port = new URL(authUrl.searchParams.get('redirect_uri')).port

  const response = await fetch(`http://127.0.0.1:${port}/?code=real-code&state=${encodeURIComponent(state)}`)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /授权成功/)
  await new Promise((r) => setTimeout(r, 50))

  const status = oauthLogin.loginStatus('codex')
  assert.equal(status.pending, false)
  assert.equal(status.result?.ok, true)
  assert.equal(status.result?.label, 'ChatGPT / Codex')
  assert.equal(imported.length, 1)
  assert.equal(imported[0].provider, 'codex')
  assert.equal(imported[0].credentials.accountId, 'acct-001')
  assert.ok(imported[0].credentials.expiresAt > Date.now())
  await oauthLogin.dispose()
})

test('createOAuthLogin：codex 兑换请求是 form-encoded，字段齐全', async () => {
  let captured = null
  const oauthLogin = createOAuthLogin({
    fetchImpl: mockFetch((url, init) => {
      captured = { url: String(url), headers: init.headers, body: String(init.body) }
      return { status: 200, body: { access_token: codexJwt, refresh_token: 'rt', id_token: codexJwt, expires_in: 3600 } }
    }),
    onImport: () => ({}),
  })
  const out = await oauthLogin.startLogin('codex')
  const authUrl = new URL(out.loginUrl)
  const state = authUrl.searchParams.get('state')
  const port = new URL(authUrl.searchParams.get('redirect_uri')).port
  await fetch(`http://127.0.0.1:${port}/?code=c1&state=${encodeURIComponent(state)}`)
  await new Promise((r) => setTimeout(r, 50))

  assert.ok(captured.url.startsWith('https://auth.openai.com/oauth/token'))
  assert.match(captured.headers['content-type'], /x-www-form-urlencoded/)
  const params = new URLSearchParams(captured.body)
  assert.equal(params.get('grant_type'), 'authorization_code')
  assert.equal(params.get('code'), 'c1')
  assert.equal(params.get('client_id'), OAUTH_PROVIDERS.codex.clientId)
  assert.equal(params.get('redirect_uri'), authUrl.searchParams.get('redirect_uri'))
  assert.ok(params.get('code_verifier').length >= 40)
  await oauthLogin.dispose()
})

test('createOAuthLogin：claude 回调端口被占 → 自动退回粘贴模式（state 校验 + JSON 兑换 + 自动导入）', async () => {
  let captured = null
  const imported = []
  const oauthLogin = createOAuthLogin({
    // 模拟 45454 被别的程序占用：回调服务起不来
    startServer: async () => { throw new Error('Claude Pro / Max 的回调端口全部被占用（45454），无法发起登录') },
    fetchImpl: mockFetch((url, init) => {
      captured = { url: String(url), body: init.body, headers: init.headers }
      return { status: 200, body: { access_token: 'cl-at', refresh_token: 'cl-rt', expires_in: 7200 } }
    }),
    onImport: (provider, credentials) => { imported.push({ provider, credentials }) },
  })
  const out = await oauthLogin.startLogin('claude')
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'paste')
  assert.equal(out.manual, true)
  // 退回粘贴模式时用托管回调页，而不是 localhost
  assert.equal(new URL(out.loginUrl).searchParams.get('redirect_uri'), 'https://platform.claude.com/oauth/code/callback')

  const state = new URL(out.loginUrl).searchParams.get('state')

  // 错误 state：报错且流程保持 pending，可重贴
  const bad = await oauthLogin.submitCode('claude', 'somecode#wrongstate')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /state 不匹配/)
  assert.equal(oauthLogin.loginStatus('claude').pending, true)

  // 正确粘贴（code#state 格式）
  const good = await oauthLogin.submitCode('claude', `pasted-code#${state}`)
  assert.equal(good.ok, true)
  assert.equal(imported.length, 1)
  assert.equal(imported[0].provider, 'claude')
  assert.equal(imported[0].credentials.accessToken, 'cl-at')

  // 兑换是 JSON 编码 + claude-cli UA + platform.claude.com 端点
  assert.equal(captured.url, 'https://platform.claude.com/v1/oauth/token')
  assert.match(captured.headers['content-type'], /application\/json/)
  assert.equal(captured.headers['user-agent'], 'claude-cli/1.0.56 (external, cli)')
  const body = JSON.parse(captured.body)
  assert.equal(body.grant_type, 'authorization_code')
  assert.equal(body.code, 'pasted-code')
  assert.equal(body.code_verifier.length >= 40, true)

  const status = oauthLogin.loginStatus('claude')
  assert.equal(status.pending, false)
  assert.equal(status.result?.ok, true)
  await oauthLogin.dispose()
})

test('createOAuthLogin：claude 本机回调全链路（localhost 回调 + JSON 兑换 + 自动导入）', async () => {
  let captured = null
  const imported = []
  const oauthLogin = createOAuthLogin({
    // 真实回调服务，但用随机端口，避免测试里抢 45454
    startServer: (opts) => startCallbackServer({ ...opts, ports: [0] }),
    fetchImpl: mockFetch((url, init) => {
      captured = { url: String(url), body: init.body }
      return { status: 200, body: { access_token: 'cl-at', refresh_token: 'cl-rt', expires_in: 7200 } }
    }),
    onImport: (provider, credentials) => { imported.push({ provider, credentials }) },
  })
  const out = await oauthLogin.startLogin('claude')
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'callback')
  assert.equal(out.manual, false)

  const authUrl = new URL(out.loginUrl)
  const redirect = authUrl.searchParams.get('redirect_uri')
  // 对外声明的回调必须是 localhost（和官方 CLI 一致），路径 /callback
  assert.match(redirect, /^http:\/\/localhost:\d+\/callback$/)
  assert.equal(authUrl.searchParams.get('code'), 'true')

  const state = authUrl.searchParams.get('state')
  const port = new URL(redirect).port
  // 浏览器回来：带上 code 与 state
  const res = await fetch(`http://127.0.0.1:${port}/callback?code=real-claude-code&state=${encodeURIComponent(state)}`)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /授权成功/)
  await new Promise((r) => setTimeout(r, 80))

  const status = oauthLogin.loginStatus('claude')
  assert.equal(status.pending, false)
  assert.equal(status.result?.ok, true)
  assert.equal(imported.length, 1)
  assert.equal(imported[0].credentials.accessToken, 'cl-at')

  // 兑换请求：JSON + 与授权时一致的 redirect_uri + state
  assert.equal(captured.url, 'https://platform.claude.com/v1/oauth/token')
  const body = JSON.parse(captured.body)
  assert.equal(body.grant_type, 'authorization_code')
  assert.equal(body.code, 'real-claude-code')
  assert.equal(body.redirect_uri, redirect)
  assert.equal(body.state, state)
  await oauthLogin.dispose()
})

test('createOAuthLogin：gemini 随机端口回调 + form 兑换（带 client_secret）', async () => {
  let captured = null
  const imported = []
  const oauthLogin = createOAuthLogin({
    fetchImpl: mockFetch((url, init) => {
      captured = { url: String(url), body: String(init.body) }
      return { status: 200, body: { access_token: 'g-at', refresh_token: 'g-rt', expires_in: 3600 } }
    }),
    onImport: (provider, credentials) => { imported.push({ provider, credentials }) },
  })
  const out = await oauthLogin.startLogin('gemini')
  assert.equal(out.ok, true)
  const authUrl = new URL(out.loginUrl)
  const redirectUri = authUrl.searchParams.get('redirect_uri')
  assert.match(redirectUri, /http:\/\/127\.0\.0\.1:\d+\/oauth-callback/)
  const state = authUrl.searchParams.get('state')

  await fetch(`${redirectUri}?code=g-code&state=${encodeURIComponent(state)}`)
  await new Promise((r) => setTimeout(r, 50))

  assert.equal(captured.url, 'https://oauth2.googleapis.com/token')
  const params = new URLSearchParams(captured.body)
  assert.equal(params.get('client_id'), OAUTH_PROVIDERS.gemini.clientId)
  assert.equal(params.get('client_secret'), OAUTH_PROVIDERS.gemini.clientSecret)
  assert.equal(params.get('code'), 'g-code')
  assert.equal(imported.length, 1)
  assert.equal(imported[0].credentials.refreshToken, 'g-rt')
  await oauthLogin.dispose()
})

test('createOAuthLogin：兑换失败 → result 标记错误，不导入', async () => {
  const imported = []
  const oauthLogin = createOAuthLogin({
    fetchImpl: mockFetch(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'code expired' } })),
    onImport: (p, c) => { imported.push(p) },
  })
  const out = await oauthLogin.startLogin('codex')
  const authUrl = new URL(out.loginUrl)
  const state = authUrl.searchParams.get('state')
  const port = new URL(authUrl.searchParams.get('redirect_uri')).port
  await fetch(`http://127.0.0.1:${port}/?code=c&state=${encodeURIComponent(state)}`)
  await new Promise((r) => setTimeout(r, 50))
  const status = oauthLogin.loginStatus('codex')
  assert.equal(status.result?.ok, false)
  assert.match(status.result?.error, /code expired/)
  assert.equal(imported.length, 0)
  await oauthLogin.dispose()
})

test('startCallbackServer：端口占用自动退备选', async () => {
  // 先占住 1455
  const { createServer } = await import('node:http')
  const blocker = createServer()
  await new Promise((r) => blocker.listen(1455, '127.0.0.1', r))
  try {
    const started = await startCallbackServer({ ports: [1455, 1457], label: 'test' })
    assert.equal(new URL(started.redirectUri).port, '1457')
    started.server.close()
  } finally {
    await new Promise((r) => blocker.close(r))
  }
})
