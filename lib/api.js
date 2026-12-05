/**
 * 设置页的后端 API（精简版）。
 *
 * 挂在 dsh 的 webServer 上，同源 `/api/dsh-workbuddy/*`。
 * 前端 client.js 走 fetch 调这里；这里负责订阅账号落盘 + 热更新 adapter。
 *
 * @module dsh-workbuddy/api
 */
import {
  discover as discoverSubscriptions,
  readNativeCredential,
  publicAccount,
  normalizeCredential,
} from './subscriptions.js'
import { DEFAULT_MODELS, subscriptionProvider } from './subscription-adapter.js'
import { probeClaudeAccount } from './claude-models.js'
import { collectUsage } from './usage.js'
import { balanceOf, claimDaily, renewAuth } from './credits.js'
import { sharedWorkBuddyAuth } from './auth.js'
import { describeIdePlatforms, startQoderLogin, pollQoderLogin, refreshIdeCredential, publicIdeAccounts, fetchIdeUsage, getIdeCredential, summarizeUsage as summarizeIdeUsage, IDE_PLATFORMS } from './ide-platforms.js'
import { activateAccount, removeAccount, resetAccount } from './ide-accounts.js'

const API_PATH = '/api/dsh-workbuddy'
/** 前端用它判断后端是否为带订阅接口的新版本。改接口时 +1。 */
export const API_VERSION = 9

/** 各订阅平台的默认模型。 */
const SUB_LABELS = { codex: 'ChatGPT / Codex', claude: 'Claude Pro / Max', gemini: 'Gemini Code Assist' }

/**
 * 探测账号真实能用的模型。
 *
 * 目前只有 Claude 有公开目录端点（`GET /v1/models`，只会返回账号够得着的
 * 型号）；Codex / Gemini 没有，原样返回。探测失败不影响导入 —— 退回内置目录，
 * 只是没有「需升级」的锁定标记。
 */
export async function probeSubscriptionAccount(account, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  if (account?.provider !== 'claude') return account
  const out = await probeClaudeAccount(account.credentials, { fetchImpl, timeoutMs })
  const usable = out.models.filter((m) => !m.locked)
  return {
    ...account,
    plan: out.plan ?? account.plan ?? null,
    planLabel: out.planLabel ?? null,
    modelList: out.models,
    models: usable.map((m) => m.id),
    probedAt: new Date().toISOString(),
    probeError: out.error ?? null,
  }
}

/** 用 token 前 32 位的哈希做账号去重标识，绝不回传原文。 */
function fingerprintOf(credentials) {
  const seed = [credentials.accessToken, credentials.refreshToken, credentials.accountId]
    .filter(Boolean).join('|')
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0
  }
  return `${credentials.provider}:${(hash >>> 0).toString(16)}`
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 把一份规范化凭据写进订阅账号（落盘 + 热更新）。
 * 导入路由与 OAuth 一键登录共用这段逻辑；重复账号返回 duplicate 标记。
 */
export async function importSubscription(provider, credentials, { getSubscriptions, saveSubscriptions, applySubscriptions, logger, fetchImpl, probeAccount } = {}) {
  if (typeof getSubscriptions !== 'function') {
    throw new Error('当前宿主不支持订阅账号')
  }
  const accounts = getSubscriptions()
  const fingerprint = fingerprintOf(credentials)
  const existing = accounts.find((a) => a.provider === provider && a.fingerprint === fingerprint)
  if (existing) {
    return { ok: false, duplicate: true, account: existing }
  }
  let account = {
    id: globalThis.crypto?.randomUUID?.() ?? `sub-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    provider,
    label: SUB_LABELS[provider],
    credentials,
    fingerprint,
    models: DEFAULT_MODELS[provider],
    enabled: true,
    createdAt: new Date().toISOString(),
  }
  // 导入时就问一次「这个账号能用哪些模型」：Opus / Fable 按套餐补齐。
  // 失败不阻塞导入（退回内置目录）。
  try {
    account = await (probeAccount ?? probeSubscriptionAccount)(account, { fetchImpl })
  } catch (error) {
    logger?.warn?.(`workbuddy: 探测 ${provider} 模型目录失败（用内置目录）：${error?.message ?? error}`)
  }
  const next = [...accounts, account]
  saveSubscriptions(next)
  applySubscriptions?.(next)
  logger?.info?.(`workbuddy: 已导入订阅账号 ${provider} -> ${subscriptionProvider(account)}`)
  return { ok: true, account }
}

/**
 * 创建 handler。
 * @param {object} deps
 * @param {Function} [deps.getRoutes] - () => 静态路由（只读展示用）
 * @param {Function} deps.getSubscriptions - () => 已导入的订阅账号
 * @param {Function} deps.saveSubscriptions - (accounts) => void
 * @param {Function} deps.applySubscriptions - (accounts) => void，热更新订阅 provider
 * @param {object} [deps.oauthLogin] - 三家订阅的一键 OAuth 登录服务
 * @param {object} [deps.workbuddyLogin] - WorkBuddy 设备授权登录服务
 */
export function createApiHandler({ getRoutes, getSubscriptions, saveSubscriptions, applySubscriptions, oauthLogin, workbuddyLogin, getWorkBuddyAuth, home, fetchImpl = fetch, probeAccount, ideAdapters, logger }) {
  // 积分面板的账号态：默认按 realm 取共享单例（adapter / 登录服务同一实例）。
  const authFor = getWorkBuddyAuth ?? ((realm) => sharedWorkBuddyAuth({ realm, logger }))
  return async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      // 有的宿主会把 prefix 剥掉后再交给 handler，有的不会；两种都兼容。
      let path = url.pathname.startsWith(API_PATH)
        ? url.pathname.slice(API_PATH.length)
        : url.pathname
      path = path.replace(/^\/+/, '').replace(/\/+$/, '')
      const method = (req.method ?? 'GET').toUpperCase()

      // GET /meta —— 前端探测后端是否就绪
      if (method === 'GET' && path === 'meta') {
        return json(res, 200, {
          ok: true,
          version: API_VERSION,
          apiPath: API_PATH,
          subscriptions: true,
          oauthLogin: Boolean(oauthLogin),
          workbuddyLogin: Boolean(workbuddyLogin),
          usage: true,
          idePlatforms: IDE_PLATFORMS.map((p) => p.id),
        })
      }

      // GET /ide/platforms —— TRAE / Qoder 四张平台卡的状态（不回显任何 token）
      if (method === 'GET' && path === 'ide/platforms') {
        const modelCounts = {}
        for (const adapter of Object.values(ideAdapters ?? {})) {
          for (const id of IDE_PLATFORMS.map((p) => p.id)) {
            try {
              const list = await adapter.listModels(id)
              if (list?.length) modelCounts[id] = list.length
            } catch { /* 某个 adapter 不认识这个 provider，跳过 */ }
          }
        }
        const platforms = await describeIdePlatforms({ home, fetchImpl, modelCounts })
        return json(res, 200, { ok: true, platforms })
      }

      // GET /ide/usage?id= —— 动态读取额度/积分（设置页「刷新额度」按钮）
      if (method === 'GET' && path === 'ide/usage') {
        const id = url.searchParams.get('id') ?? ''
        if (!IDE_PLATFORMS.some((p) => p.id === id)) return json(res, 400, { error: '未知平台' })
        try {
          const cred = getIdeCredential(id, { home })
          if (!cred) return json(res, 200, { ok: true, usage: null, connected: false })
          const raw = await fetchIdeUsage(id, cred, { fetchImpl })
          return json(res, 200, { ok: true, connected: true, usage: summarizeIdeUsage(id, raw), at: new Date().toISOString() })
        } catch (error) {
          return json(res, 200, { ok: false, error: String(error?.message ?? error).slice(0, 300) })
        }
      }

      // GET /ide/models?id= —— 某平台的模型清单（折叠区用）
      if (method === 'GET' && path === 'ide/models') {
        const id = url.searchParams.get('id') ?? ''
        const models = []
        for (const adapter of Object.values(ideAdapters ?? {})) {
          try {
            const list = await adapter.listModels(id)
            if (list?.length) models.push(...list)
          } catch { /* 不认识这个 provider */ }
        }
        const seen = new Set()
        return json(res, 200, {
          ok: true,
          models: models.filter((m) => !seen.has(m.id) && seen.add(m.id)),
        })
      }

      // GET /ide/accounts?id= —— 某平台的账号池（脱敏，绝不回显 token）
      if (method === 'GET' && path === 'ide/accounts') {
        const id = url.searchParams.get('id') ?? ''
        return json(res, 200, { ok: true, accounts: publicIdeAccounts(id, { home }) })
      }

      // POST /ide/accounts —— 一键切换 / 移除 / 重试额度耗尽的账号
      if (method === 'POST' && path === 'ide/accounts') {
        const input = await readJson(req)
        const id = String(input.id ?? '')
        const accountId = String(input.accountId ?? '')
        const action = String(input.action ?? '')
        let ok = false
        if (!IDE_PLATFORMS.some((p) => p.id === id)) return json(res, 400, { error: '未知平台' })
        if (action === 'activate') ok = activateAccount(id, accountId, { home })
        else if (action === 'remove') { removeAccount(id, accountId, { home }); ok = true }
        else if (action === 'retry') ok = resetAccount(id, accountId, { home })
        else return json(res, 400, { error: '未知操作' })
        for (const adapter of Object.values(ideAdapters ?? {})) adapter.invalidate?.(id)
        return json(res, ok ? 200 : 404, { ok, accounts: publicIdeAccounts(id, { home }) })
      }

      // POST /ide/login —— 发起 Qoder 设备授权，返回浏览器授权链接
      if (method === 'POST' && path === 'ide/login') {
        const input = await readJson(req)
        const id = String(input.id ?? '')
        const platform = IDE_PLATFORMS.find((p) => p.id === id)
        if (!platform || platform.kind !== 'qoder') {
          return json(res, 400, { error: '这个平台不需要在插件里登录' })
        }
        const out = startQoderLogin(id, { home })
        return json(res, 200, { ok: true, ...out })
      }

      // GET /ide/login?id=&token= —— 轮询授权结果；成功时只回账号名
      if (method === 'GET' && path === 'ide/login') {
        const out = await pollQoderLogin(url.searchParams.get('token') ?? '', { fetchImpl })
        for (const adapter of Object.values(ideAdapters ?? {})) adapter.invalidate?.(out.id)
        return json(res, out.kind === 'error' ? 500 : 200, out)
      }

      // POST /ide/refresh —— 清掉模型目录缓存，下次打开设置页重新拉
      if (method === 'POST' && path === 'ide/refresh') {
        const input = await readJson(req)
        const id = String(input.id ?? '')
        for (const adapter of Object.values(ideAdapters ?? {})) adapter.invalidate?.(id || undefined)
        if (id?.startsWith('qoder-')) {
          try { await refreshIdeCredential(id, { home, fetchImpl }) } catch { /* 续期失败不阻塞 */ }
        }
        return json(res, 200, { ok: true })
      }

      // POST /workbuddy/login —— WorkBuddy 国内版/国际版设备授权（复用官方流程）
      if (method === 'POST' && path === 'workbuddy/login') {
        if (!workbuddyLogin) return json(res, 501, { error: '这个后端不支持设置页内登录，请完全退出 dsh 再启动' })
        const input = await readJson(req)
        const out = await workbuddyLogin.startLogin(String(input.realm ?? 'cn'))
        return json(res, out.ok ? 200 : 400, out)
      }

      // POST /workbuddy/logout —— 退出指定版本
      if (method === 'POST' && path === 'workbuddy/logout') {
        if (!workbuddyLogin) return json(res, 501, { error: '这个后端不支持设置页内登录，请完全退出 dsh 再启动' })
        const input = await readJson(req)
        return json(res, 200, workbuddyLogin.logout(String(input.realm ?? 'cn')))
      }

      // GET /workbuddy/login?realm= —— 轮询登录状态（不回显 token）
      if (method === 'GET' && path === 'workbuddy/login') {
        if (!workbuddyLogin) return json(res, 501, { error: '这个后端不支持设置页内登录，请完全退出 dsh 再启动' })
        return json(res, 200, workbuddyLogin.loginStatus(url.searchParams.get('realm') ?? 'cn'))
      }

      // GET /workbuddy/credits?realm= —— 该账号的剩余积分（登录后真实查询）
      if (method === 'GET' && path === 'workbuddy/credits') {
        const realm = url.searchParams.get('realm') === 'global' ? 'global' : 'cn'
        const auth = authFor(realm)
        if (!auth.loggedIn) {
          return json(res, 200, { ok: true, realm, loggedIn: false, balance: null })
        }
        try {
          const balance = await balanceOf(auth, fetchImpl)
          return json(res, 200, { ok: true, realm, loggedIn: true, account: auth.summary(), balance })
        } catch (error) {
          logger?.warn?.(`workbuddy: ${realm} 积分查询失败：${error?.message}`)
          return json(res, 200, { ok: true, realm, loggedIn: true, balance: null, error: String(error?.message ?? error) })
        }
      }

      // POST /workbuddy/claim —— 一键领取每日积分
      if (method === 'POST' && path === 'workbuddy/claim') {
        const input = await readJson(req)
        const realm = input.realm === 'global' ? 'global' : 'cn'
        const auth = authFor(realm)
        try {
          const out = await claimDaily(auth, { fetchImpl })
          logger?.info?.(`workbuddy: ${realm} 每日领取 → ${out.outcome}${out.credit ? ` (+${out.credit})` : ''}`)
          return json(res, 200, { ok: true, realm, ...out })
        } catch (error) {
          return json(res, 200, { ok: false, realm, outcome: 'failed', message: String(error?.message ?? error) })
        }
      }

      // POST /workbuddy/renew —— 续期：强制刷新一次令牌（轮换写回）
      if (method === 'POST' && path === 'workbuddy/renew') {
        const input = await readJson(req)
        const realm = input.realm === 'global' ? 'global' : 'cn'
        const auth = authFor(realm)
        try {
          const summary = await renewAuth(auth)
          return json(res, 200, { ok: true, realm, summary })
        } catch (error) {
          return json(res, 200, { ok: false, realm, message: String(error?.message ?? error) })
        }
      }

      // GET /workbuddy/models?realm= —— 该账号可用的模型列表（前端展开「模型」折叠时拉）
      if (method === 'GET' && path === 'workbuddy/models') {
        const realm = url.searchParams.get('realm') === 'global' ? 'global' : 'cn'
        const auth = authFor(realm)
        if (!auth.loggedIn) return json(res, 200, { ok: true, realm, loggedIn: false, models: [] })
        try {
          const { fetchModels } = await import('./catalog.js')
          // fetchModels 要的是纯对象（{accessToken, uid, ...}），
          // 不能把 WorkBuddyAuth 实例直接塞进去（auth.accessToken 是方法，会被 toString）。
          const accessToken = await auth.accessToken()
          const models = await fetchModels({ realm, auth: { ...auth.state, accessToken } })
          return json(res, 200, { ok: true, realm, loggedIn: true, models: models.map((m) => m.id ?? m.model ?? String(m)) })
        } catch (error) {
          return json(res, 200, { ok: true, realm, loggedIn: true, models: [], error: String(error?.message ?? error) })
        }
      }

      // GET /usage —— 各 Agent 动态额度（能查的真实查，查不到的如实标注）
      if (method === 'GET' && path === 'usage') {
        const data = await collectUsage({ home, fetchImpl })
        return json(res, 200, data)
      }

      // ── 订阅账号 ────────────────────────────────────────────

      // GET /subscriptions/discover —— 扫本机官方 CLI 凭据（不返回 token）
      if (method === 'GET' && path === 'subscriptions/discover') {
        const candidates = discoverSubscriptions()
        const imported = new Set((getSubscriptions?.() ?? []).map((a) => a.provider))
        return json(res, 200, {
          candidates: candidates.map((c) => ({ ...c, imported: imported.has(c.provider) })),
        })
      }

      // GET /subscriptions —— 已导入的订阅账号（脱敏）
      if (method === 'GET' && path === 'subscriptions') {
        const accounts = typeof getSubscriptions === 'function' ? getSubscriptions() : []
        return json(res, 200, { accounts: accounts.map(publicAccount) })
      }

      // POST /subscriptions/login —— 三家订阅的一键登录（Codex/Claude/Gemini OAuth）
      // Codex/Gemini 返回 loginUrl 后台等浏览器回调；Claude 是粘贴模式（manual: true）。
      if (method === 'POST' && path === 'subscriptions/login') {
        if (!oauthLogin) return json(res, 501, { error: '这个后端不支持设置页内一键登录，请完全退出 dsh 再启动' })
        const input = await readJson(req)
        const out = await oauthLogin.startLogin(String(input.provider ?? ''))
        return json(res, out.ok ? 200 : 400, out)
      }

      // POST /subscriptions/login/submit —— Claude 粘贴模式：贴回浏览器显示的授权码
      if (method === 'POST' && path === 'subscriptions/login/submit') {
        if (!oauthLogin) return json(res, 501, { error: '这个后端不支持设置页内一键登录，请完全退出 dsh 再启动' })
        const input = await readJson(req)
        const out = await oauthLogin.submitCode(String(input.provider ?? ''), String(input.code ?? ''))
        return json(res, out.ok ? 200 : 400, out)
      }

      // GET /subscriptions/login?provider= —— 轮询一键登录状态（不回显 token）
      if (method === 'GET' && path === 'subscriptions/login') {
        if (!oauthLogin) return json(res, 501, { error: '这个后端不支持设置页内一键登录，请完全退出 dsh 再启动' })
        const provider = url.searchParams.get('provider') ?? ''
        return json(res, 200, oauthLogin.loginStatus(provider))
      }

      // POST /subscriptions/import —— 从本机官方 CLI 导入订阅
      if (method === 'POST' && path === 'subscriptions/import') {
        const input = await readJson(req)
        const provider = String(input.provider ?? '')
        if (!['codex', 'claude', 'gemini'].includes(provider)) {
          return json(res, 400, { error: 'provider 必须是 codex / claude / gemini' })
        }
        let credentials
        try {
          credentials = input.credentials
            ? normalizeCredential(provider, input.credentials)
            : readNativeCredential(provider)
        } catch (error) {
          return json(res, 400, { error: error.message })
        }
        let out
        try {
          out = await importSubscription(provider, credentials, { getSubscriptions, saveSubscriptions, applySubscriptions, logger, fetchImpl, probeAccount })
        } catch (error) {
          return json(res, 501, { error: error.message })
        }
        if (!out.ok && out.duplicate) {
          return json(res, 409, { error: '这个订阅账号已经导入过了', account: publicAccount(out.account) })
        }
        return json(res, 200, { account: publicAccount(out.account), provider: subscriptionProvider(out.account) })
      }

      // POST /subscriptions/<id>/refresh —— 重新探测套餐与可用模型
      // 升级套餐后点一下就能解锁 Opus / Fable。
      if (method === 'POST' && path.startsWith('subscriptions/') && path.endsWith('/refresh')) {
        const id = decodeURIComponent(path.slice('subscriptions/'.length, -'/refresh'.length))
        const accounts = getSubscriptions?.() ?? []
        const index = accounts.findIndex((a) => a.id === id)
        if (index < 0) return json(res, 404, { error: '订阅账号不存在' })
        try {
          const probed = await (probeAccount ?? probeSubscriptionAccount)(accounts[index], { fetchImpl })
          const next = accounts.slice()
          next[index] = probed
          saveSubscriptions(next)
          applySubscriptions?.(next)
          return json(res, 200, { ok: true, account: publicAccount(probed) })
        } catch (error) {
          return json(res, 200, { ok: false, error: String(error?.message ?? error) })
        }
      }

      // DELETE /subscriptions/<id> —— 删除已导入的订阅
      if (method === 'DELETE' && path.startsWith('subscriptions/')) {
        const id = decodeURIComponent(path.slice('subscriptions/'.length))
        const accounts = getSubscriptions?.() ?? []
        const index = accounts.findIndex((a) => a.id === id)
        if (index < 0) return json(res, 404, { error: '订阅账号不存在' })
        const next = accounts.filter((a) => a.id !== id)
        saveSubscriptions(next)
        applySubscriptions?.(next)
        return json(res, 200, { ok: true })
      }

      // GET /routes —— 当前静态路由（只读，精简版不支持动态网关）
      if (method === 'GET' && path === 'routes') {
        const all = typeof getRoutes === 'function' ? getRoutes() : []
        return json(res, 200, {
          routes: all.map((r) => ({ provider: r.provider, displayName: r.displayName, realm: r.realm ?? null })),
        })
      }

      return json(res, 404, { error: `未知接口 ${method} ${path}` })
    } catch (error) {
      logger?.error?.(`dsh-workbuddy api: ${error?.stack ?? error}`)
      return json(res, 500, { error: String(error?.message ?? error).slice(0, 500) })
    }
  }
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('请求体太大（上限 1MB）')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  try { return JSON.parse(text) } catch { throw new Error('请求体不是合法 JSON') }
}

export { API_PATH }
