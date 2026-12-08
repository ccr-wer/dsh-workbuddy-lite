/**
 * WorkBuddy 账号态：设备码登录、令牌落盘、过期前刷新。
 *
 * 登录走官方插件的设备授权流程（与 WorkBuddy 的 VS Code 插件/CLI 同一条）：
 *   POST /v2/plugin/auth/state?platform=CLI  → { state, authUrl }
 *   浏览器完成授权后
 *   GET  /v2/plugin/auth/token?state=        → { accessToken, refreshToken, expiresIn, domain }
 *   GET  /v2/plugin/login/account?state=     → { uid, nickname, enterpriseId }
 * 令牌写进 $DSH_HOME/workbuddy-auth.json（0600），刷新走 /v2/plugin/auth/token/refresh。
 *
 * @module dsh-workbuddy/auth
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { commonHeaders, realmConfig, unwrapEnvelope } from './upstream.js'

/** 刷新提前量：离过期不到 5 分钟就先换新，避免请求打到过期边界。 */
const REFRESH_SKEW_MS = 5 * 60 * 1000

/**
 * 账号态文件：一个 realm 一份，国内版沿用 `workbuddy-auth.json`（老路径不搬，
 * 免得已经在用的账号要重登一次），国际版用 `workbuddy-auth-global.json`。
 *
 * `$DSH_HOME` 在 dsh 进程里不一定会被设上（桌面版是 Electron 自己算 home 的），
 * 这时按 `~/.dsh` 找。两个候选都看一遍、优先挑已经有账号态的那个 —— 否则会
 * 出现「登录写在 A、插件去 B 找」的假未登录。都不存在才用默认位置新建。
 */
export function defaultTokenFile(realm = 'cn', home) {
  const name = realm === 'global' ? 'workbuddy-auth-global.json' : 'workbuddy-auth.json'
  if (home) return join(home, name)

  const homes = []
  if (process.env.DSH_HOME) homes.push(process.env.DSH_HOME)
  homes.push(join(homedir(), '.dsh'))

  for (const dir of homes) {
    const file = join(dir, name)
    if (existsSync(file)) return file
  }
  return join(homes[0], name)
}

export class WorkBuddyAuth {
  constructor({ realm = 'cn', tokenFile, logger } = {}) {
    this.realm = realm === 'global' ? 'global' : 'cn'
    this.tokenFile = tokenFile || defaultTokenFile(this.realm)
    this.logger = logger
    this.#mtimeMs = this.#statMtime()
    this.state = this.#read()
    this.refreshing = undefined
  }

  #mtimeMs = 0

  #statMtime() {
    try {
      return existsSync(this.tokenFile) ? statSync(this.tokenFile).mtimeMs : 0
    } catch {
      return 0
    }
  }

  /** 如果磁盘文件被外部进程（CLI / 登录服务）改动过，自动重载，避免重启 dsh 才生效。 */
  #syncFromDisk() {
    const mtime = this.#statMtime()
    if (mtime !== this.#mtimeMs) {
      this.#mtimeMs = mtime
      this.state = this.#read()
    }
  }

  #read() {
    try {
      if (!existsSync(this.tokenFile)) return {}
      const parsed = JSON.parse(readFileSync(this.tokenFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }

  #write(next) {
    mkdirSync(dirname(this.tokenFile), { recursive: true })
    const tmp = `${this.tokenFile}.tmp`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.tokenFile)
    try {
      chmodSync(this.tokenFile, 0o600)
    } catch {
      // Windows 上 chmod 只是尽力而为
    }
    this.#mtimeMs = this.#statMtime()
    this.state = next
  }

  get loggedIn() {
    this.#syncFromDisk()
    return Boolean(this.state.accessToken || this.state.refreshToken)
  }

  /** 账号摘要，给日志与状态展示用；不含任何令牌原文。 */
  summary() {
    this.#syncFromDisk()
    return {
      loggedIn: this.loggedIn,
      realm: this.state.realm ?? this.realm,
      nickname: this.state.nickname ?? null,
      uid: this.state.uid ?? null,
      expiresAt: this.state.expiresAt ?? null,
      tokenFile: this.tokenFile,
    }
  }

  #expired() {
    const at = Number(this.state.expiresAt ?? 0)
    if (!at) return false
    return Date.now() > at - REFRESH_SKEW_MS
  }

  /** 取一个可用 accessToken；必要时先刷新。没有账号态就抛出带指引的错误。 */
  async accessToken() {
    this.#syncFromDisk()
    if (!this.state.accessToken && this.state.refreshToken) await this.refresh()
    if (!this.state.accessToken) {
      const hint = this.realm === 'global' ? ' --realm global' : ''
      throw new Error(
        `WorkBuddy ${this.realm === 'global' ? '国际版' : '国内版'}还没有登录：先跑 \`node scripts/login.js${hint}\`（在插件目录里）完成一次授权`,
      )
    }
    if (this.#expired() && this.state.refreshToken) await this.refresh()
    return this.state.accessToken
  }

  /** 用 refreshToken 换新令牌。并发调用合并成一次。 */
  async refresh() {
    if (this.refreshing) return this.refreshing
    this.refreshing = this.#refreshOnce().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  async #refreshOnce() {
    const realm = this.state.realm ?? this.realm
    const base = realmConfig(realm).chatBase
    if (!this.state.refreshToken) throw new Error('WorkBuddy 账号态里没有 refreshToken，需要重新登录')
    const response = await fetch(`${base}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: {
        ...commonHeaders(realm),
        Authorization: `Bearer ${this.state.accessToken ?? ''}`,
        'X-Refresh-Token': this.state.refreshToken,
        'X-Auth-Refresh-Source': 'plugin',
      },
    })
    const raw = await response.json().catch(() => undefined)
    if (!response.ok) throw new Error(`刷新 WorkBuddy 令牌失败：HTTP ${response.status}`)
    const data = unwrapEnvelope(raw) ?? {}
    if (!data.accessToken) throw new Error('刷新 WorkBuddy 令牌失败：响应里没有 accessToken，需要重新登录')
    this.#write({
      ...this.state,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken || this.state.refreshToken,
      domain: data.domain || this.state.domain,
      expiresAt: expiryFrom(data.expiresIn),
      refreshedAt: new Date().toISOString(),
    })
    this.logger?.info?.('workbuddy: 令牌已刷新')
    return this.state.accessToken
  }

  /** 设备授权第一步：拿 state 与授权链接。 */
  async startLogin() {
    const base = realmConfig(this.realm).chatBase
    const response = await fetch(`${base}/v2/plugin/auth/state?platform=CLI`, {
      method: 'POST',
      headers: commonHeaders(this.realm),
      body: '{}',
    })
    const raw = await response.json().catch(() => undefined)
    if (!response.ok) throw new Error(`申请 WorkBuddy 授权链接失败：HTTP ${response.status}`)
    const data = unwrapEnvelope(raw) ?? {}
    if (!data.state || !data.authUrl) throw new Error('申请 WorkBuddy 授权链接失败：响应缺 state / authUrl')
    return { state: data.state, authUrl: data.authUrl }
  }

  /** 设备授权第二步：轮询一次。未完成返回 { pending: true }。 */
  async pollLogin(state) {
    const base = realmConfig(this.realm).chatBase
    const headers = commonHeaders(this.realm)
    const tokenResponse = await fetch(`${base}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, { headers })
    const tokenRaw = await tokenResponse.json().catch(() => undefined)
    if (!tokenResponse.ok) return { pending: true, reason: `HTTP ${tokenResponse.status}` }
    let data
    try {
      data = unwrapEnvelope(tokenRaw) ?? {}
    } catch {
      return { pending: true, reason: 'waiting-for-login' }
    }
    if (!data.accessToken) return { pending: true, reason: 'waiting-for-login' }

    let account = {}
    try {
      const accountResponse = await fetch(`${base}/v2/plugin/login/account?state=${encodeURIComponent(state)}`, {
        headers: { ...headers, Authorization: `Bearer ${data.accessToken}` },
      })
      account = unwrapEnvelope(await accountResponse.json().catch(() => undefined)) ?? {}
    } catch {
      // 账号信息只是展示用，拿不到不影响使用
    }

    this.#write({
      realm: this.realm,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken ?? '',
      domain: data.domain ?? '',
      expiresAt: expiryFrom(data.expiresIn),
      uid: account.uid ?? '',
      nickname: account.nickname ?? '',
      enterpriseId: account.enterpriseId ?? '',
      loggedInAt: new Date().toISOString(),
    })
    return { pending: false, account: this.summary() }
  }

  logout() {
    this.#write({})
  }

  /** 重读凭据文件（多进程场景下另一个进程可能改过盘）。 */
  reload() {
    this.#mtimeMs = this.#statMtime()
    this.state = this.#read()
    return this.state
  }
}

function expiryFrom(expiresIn) {
  const seconds = Number(expiresIn)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 60 * 60 * 24 * 365 * 10) return 0
  return Date.now() + seconds * 1000
}

/**
 * 按 tokenFile 共享的 WorkBuddyAuth 单例。
 *
 * refreshToken 是轮换的：一次刷新会作废旧值。若 adapter、登录服务、积分面板
 * 各自 new 一个实例，谁刷新落盘后其它实例还揣着已作废的 refreshToken，下次
 * 刷新就会失败、被迫重新登录。所以同一份凭据文件全进程只允许一个实例 ——
 * adapter / workbuddy-login / 积分接口都从这里拿。
 */
const sharedAuths = new Map()

export function sharedWorkBuddyAuth({ realm = 'cn', tokenFile, logger } = {}) {
  const key = tokenFile || defaultTokenFile(realm)
  let auth = sharedAuths.get(key)
  if (!auth) {
    auth = new WorkBuddyAuth({ realm, tokenFile: key, logger })
    sharedAuths.set(key, auth)
  }
  return auth
}

/** 重新读一遍凭据文件（另一个进程写了盘时用）。 */
function reloadSharedAuth(file) {
  const auth = file ? sharedAuths.get(file) : undefined
  if (auth) auth.reload()
  return auth
}
