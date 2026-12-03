/**
 * WorkBuddy 国内版 / 国际版登录服务 —— 设置页内完成设备授权。
 *
 * 复用 lib/auth.js 的设备码流程（与官方 VS Code 插件 / CLI 同一条）：
 * `WorkBuddyAuth.startLogin()` → `{ state, authUrl }`，浏览器授权后
 * `pollLogin(state)` 换 token 并落盘。「打印链接 + 后台轮询」模式，
 * 不占本机端口。一个 realm 一份状态，互不干扰。
 *
 * 与 scripts/login.js 的区别：不用开终端、不用跑命令，设置页点按钮就行。
 *
 * @module dsh-workbuddy/workbuddy-login
 */
import { WorkBuddyAuth } from './auth.js'

export const WORKBUDDY_REALMS = {
  cn: { label: 'WorkBuddy 国内版' },
  global: { label: 'WorkBuddy 国际版' },
}

const POLL_INTERVAL = 2000
const TIMEOUT_MS = 5 * 60 * 1000

/**
 * @param {object} deps
 * @param {Function} [deps.authFactory] - ({ realm, logger }) => auth（测试注入用）
 * @returns {{ startLogin, loginStatus, logout, dispose }}
 */
export function createWorkBuddyLogin({
  logger,
  authFactory = ({ realm }) => new WorkBuddyAuth({ realm, logger }),
  pollInterval = POLL_INTERVAL,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  /** realm -> { pending, auth, state, timer, result } */
  const sessions = new Map()

  function sessionOf(realm) {
    let session = sessions.get(realm)
    if (!session) {
      session = { pending: false, auth: authFactory({ realm, logger }), state: null, timer: null, result: null }
      sessions.set(realm, session)
    }
    return session
  }

  function cleanup(session) {
    if (session?.timer) { clearTimeout(session.timer); session.timer = null }
  }

  async function startLogin(realm) {
    const meta = WORKBUDDY_REALMS[realm]
    if (!meta) return { ok: false, error: `未知的 WorkBuddy 版本：${realm}` }
    const session = sessionOf(realm)
    if (session.pending) {
      return { ok: false, error: `已有一个 ${meta.label} 登录流程在进行，请先在浏览器完成授权` }
    }
    cleanup(session)
    session.result = null
    try {
      const { state, authUrl } = await session.auth.startLogin()
      session.pending = true
      session.state = state
      logger?.info?.(`workbuddy: ${meta.label} 登录已发起，等待浏览器设备授权`)
      const deadline = Date.now() + timeoutMs
      ;(async () => {
        try {
          while (Date.now() < deadline && session.pending) {
            const outcome = await session.auth.pollLogin(state)
            if (!outcome.pending) {
              session.pending = false
              session.state = null
              cleanup(session)
              session.result = { ok: true, realm, account: outcome.account ?? null }
              logger?.info?.(`workbuddy: ${meta.label} 登录成功${outcome.account?.nickname ? `（${outcome.account.nickname}）` : ''}`)
              return
            }
            await new Promise((r) => { session.timer = setTimeout(r, pollInterval) })
            session.timer = null
          }
          if (session.pending) {
            session.pending = false
            session.state = null
            session.result = { ok: false, error: '授权会话已过期（5 分钟），请重新点「登录」' }
          }
        } catch (error) {
          session.pending = false
          session.state = null
          session.result = { ok: false, error: String(error?.message ?? error) }
          logger?.warn?.(`workbuddy: ${meta.label} 登录失败：${session.result.error}`)
        } finally {
          cleanup(session)
        }
      })()
      return { ok: true, realm, loginUrl: authUrl }
    } catch (error) {
      session.pending = false
      session.result = { ok: false, error: String(error?.message ?? error) }
      return { ok: false, error: session.result.error }
    }
  }

  function loginStatus(realm) {
    if (!WORKBUDDY_REALMS[realm]) {
      return { pending: false, result: { ok: false, error: `未知的 WorkBuddy 版本：${realm}` } }
    }
    const session = sessionOf(realm)
    return {
      realm,
      pending: session.pending,
      result: session.result,
      account: session.auth.loggedIn ? session.auth.summary() : null,
    }
  }

  function logout(realm) {
    const session = sessionOf(realm)
    cleanup(session)
    session.pending = false
    session.state = null
    session.result = null
    session.auth.logout()
    logger?.info?.(`workbuddy: ${WORKBUDDY_REALMS[realm]?.label ?? realm} 已退出登录`)
    return { ok: true }
  }

  function dispose() {
    for (const session of sessions.values()) {
      cleanup(session)
      session.pending = false
    }
  }

  return { startLogin, loginStatus, logout, dispose }
}
