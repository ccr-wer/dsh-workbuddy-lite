/**
 * TRAE / Qoder 四个平台的状态汇总与登录流程。
 *
 * TRAE 两版直接复用桌面端已登录的凭据（只读），不需要在插件里再登录；
 * Qoder 两版走官方设备授权，登录态存在 dsh home 下的独立文件（0600）。
 *
 * 对外返回的一切字段都不含 token / refresh token。
 *
 * @module dsh-workbuddy/ide-platforms
 */
import { randomBytes } from 'node:crypto'
import {
  readOwnCredential,
  writeOwnCredential,
  userInfo,
} from './ide-credentials.js'
import { readQoderDesktopCredential } from './qoder-desktop.js'
import {
  listAccounts,
  setAccounts,
  currentAccount,
  publicAccount,
  syncDesktopAccount,
  markExhausted,
  addAccount,
  updateCurrentCredential,
} from './ide-accounts.js'
import { readTraeCredential } from './ide-credentials.js'
import {
  QODER,
  QODER_GLOBAL,
  pollOnce,
  refreshDeviceIdentity,
  quotaUsage,
  startDeviceLogin,
} from './qoder-protocol.js'
import { fetchTraeUsage } from './ide-protocol.js'

export const IDE_PLATFORMS = [
  { id: 'trae-cn', label: 'TRAE 国内版', kind: 'trae', realm: 'CN', hint: '从桌面端登录态读取，无需在插件里再次登录' },
  { id: 'trae-global', label: 'TRAE 国际版', kind: 'trae', realm: 'Global', hint: '从桌面端登录态读取，无需在插件里再次登录' },
  { id: 'qoder-cn', label: 'Qoder 国内网关（qoder.cn）', kind: 'qoder', realm: 'CN', hint: '按 qoder.cn 账号体系登录；GitHub / Google / 邮箱只是登录方式，不决定网关' },
  { id: 'qoder-global', label: 'Qoder qoder.com 账号（qoder.sh）', kind: 'qoder', realm: 'Global', hint: '按 qoder.com 账号体系登录；GitHub / Google / 邮箱只是登录方式，不决定网关' },
]

const CFG = { 'qoder-cn': QODER, 'qoder-global': QODER_GLOBAL }

/**
 * 桌面端登录态热同步节流。
 *
 * TRAE 桌面端会自己轮换 token 写回 storage.json，Qoder 桌面端同理（但读它要跑一次
 * DPAPI，比较贵）。账号池里如果还留着旧 token，模型目录与对话都会 401。
 * 这里按平台限频重读桌面端：TRAE 15 秒，Qoder 5 分钟；`force` 时立即重读。
 */
const DESKTOP_SYNC_TTL = { trae: 15 * 1000, qoder: 5 * 60 * 1000 }
const desktopSyncAt = new Map()

/** 把桌面端凭据归一成账号池形状（不含 id / active / status）。 */
function normalizeDesktop(id, cred) {
  if (!cred) return null
  if (id.startsWith('trae-')) {
    return {
      token: cred.token,
      refreshToken: cred.refreshToken ?? null,
      uid: String(cred.uid),
      name: cred.username ?? null,
      host: cred.host ?? null,
      expiresAt: toEpochMs(cred.expiresAt),
      source: cred.source ?? 'desktop',
    }
  }
  return {
    token: cred.token,
    refreshToken: cred.refreshToken ?? null,
    uid: cred.uid ? String(cred.uid) : null,
    name: cred.name ?? null,
    email: cred.email ?? null,
    host: cred.host ?? null,
    expiresAt: toEpochMs(cred.expiresAt),
    refreshExpiresAt: toEpochMs(cred.refreshExpiresAt),
    source: cred.source ?? 'desktop',
  }
}

/**
 * 重新读一次桌面端登录态，只更新池里「已经存在的同 uid 账号」的令牌，
 * 绝不把用户手动移除的账号复活、也不新增账号（新增只在空池迁移时发生）。
 * @returns {boolean} 是否有令牌被更新
 */
export function syncDesktopCredential(id, { home, force = false } = {}) {
  const kind = id.startsWith('trae-') ? 'trae' : id.startsWith('qoder-') ? 'qoder' : null
  if (!kind) return false
  const key = `${id}:${home ?? ''}`
  const last = desktopSyncAt.get(key) ?? 0
  if (!force && Date.now() - last < DESKTOP_SYNC_TTL[kind]) return false
  desktopSyncAt.set(key, Date.now())

  let raw
  try {
    raw = kind === 'trae' ? readTraeCredential(id, { home }) : readQoderDesktopCredential(id, { home })
  } catch { return false }
  const desktop = normalizeDesktop(id, raw)
  if (!desktop?.token || !desktop.uid) return false

  const list = listAccounts(id, { home })
  const existing = list.find((a) => String(a.uid) === String(desktop.uid))
  if (!existing) return false
  const changed = existing.token !== desktop.token
    || (desktop.refreshToken && existing.refreshToken !== desktop.refreshToken)
    || (desktop.expiresAt && existing.expiresAt !== desktop.expiresAt)
  if (!changed) return false
  Object.assign(existing, {
    token: desktop.token,
    refreshToken: desktop.refreshToken ?? existing.refreshToken ?? null,
    expiresAt: desktop.expiresAt ?? existing.expiresAt ?? null,
    host: desktop.host ?? existing.host ?? null,
    source: existing.source ?? desktop.source,
    syncedAt: Date.now(),
  })
  setAccounts(id, list, { home })
  return true
}

/** 稳定 machineId：同一台机器每次登录一致，不随进程重启变化。 */
function machineId() {
  const name = userInfo().username || 'unknown'
  let hash = 0
  for (const ch of `${name}:${process.platform}`) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0
  return `dsh-wb-${(hash >>> 0).toString(16)}`
}

/** 内部：按 id 取当前凭据。空池时从本机已有登录态懒迁移一次。 */
export function getIdeCredential(id, { home, forceSync = false } = {}) {
  const platform = IDE_PLATFORMS.find((p) => p.id === id)
  if (!platform) return null
  if (!listAccounts(id, { home }).length) {
    if (platform.kind === 'trae') syncDesktopAccount(id, { home })
    else {
      // 优先读桌面端已登录的账号（含 GitHub / Google 登录方式），
      // 读不到再退回老版本 token 文件。
      const desktop = readQoderDesktopCredential(id, { home })
      if (desktop) addAccount(id, { ...desktop, source: 'desktop' }, { home })
      else {
        const old = readOwnCredential(id, { home })
        if (old) addAccount(id, { ...old, name: old.name ?? null, source: 'migrated' }, { home })
      }
    }
    desktopSyncAt.set(`${id}:${home ?? ''}`, Date.now())
  } else {
    syncDesktopCredential(id, { home, force: forceSync })
  }
  return currentAccount(id, { home })
}

/** 内部：保存当前账号的刷新结果；TRAE 桌面端只读，写会被拒绝。 */
export function saveIdeCredential(id, data, { home } = {}) {
  const platform = IDE_PLATFORMS.find((p) => p.id === id)
  if (!platform || platform.kind !== 'qoder') return false
  // 兼容老版本 token 文件：刷新结果仍写一份，账号池里的当前账号也更新。
  writeOwnCredential(id, data, { home })
  updateCurrentCredential(id, data, { home })
  return true
}

/** adapter 在额度耗尽时调用：标记当前账号并切到下一个。 */
export function onIdeExhausted(id, accountId, { home } = {}) {
  return markExhausted(id, accountId, { home })
}

/** 对外：某平台的全部账号（脱敏）。 */
export function publicIdeAccounts(id, { home } = {}) {
  return listAccounts(id, { home }).map(publicAccount)
}

/** 兼容数字毫秒 / 秒 / ISO 字符串三种到期时间写法。 */
function toEpochMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000
  if (typeof v === 'string' && v.trim()) {
    const num = Number(v)
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? num : num * 1000
    const parsed = Date.parse(v)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function expiresIn(value) {
  const ms = toEpochMs(value)
  if (!Number.isFinite(ms)) return null
  const delta = ms - Date.now()
  if (delta <= 0) return '已过期'
  const hours = Math.floor(delta / 3600000)
  if (hours >= 24) return `${Math.floor(hours / 24)} 天后到期`
  if (hours >= 1) return `${hours} 小时后到期`
  return `${Math.max(1, Math.floor(delta / 60000))} 分钟后到期`
}

/**
 * 汇总四个平台给设置页。modelCount 由调用方传入（adapter 的缓存），
 * 避免每次打开设置页都打上游。
 */
export async function describeIdePlatforms({
  home,
  fetchImpl = fetch,
  modelCounts = {},
  categoryCounts = {},
  modelErrors = {},
  usage = true,
} = {}) {
  return Promise.all(IDE_PLATFORMS.map(async (p) => {
    const cred = getIdeCredential(p.id, { home })
    const accounts = publicIdeAccounts(p.id, { home })
    const base = {
      ...p,
      connected: Boolean(cred),
      account: cred?.name || cred?.username || null,
      uid: cred?.uid ? String(cred.uid).slice(0, 10) : null,
      expires: expiresIn(cred?.expiresAt),
      modelCount: Number(modelCounts[p.id] ?? 0),
      categoryCounts: categoryCounts[p.id] ?? { public: 0, legacy: 0, alias: 0 },
      modelError: modelErrors[p.id] ?? null,
      source: cred?.source ?? null,
      accounts,
      activeAccountId: cred?.id ?? null,
    }
    if (!cred) return { ...base, usage: null, error: null }
    try {
      const info = usage ? await fetchIdeUsage(p.id, cred, { fetchImpl }) : null
      return { ...base, usage: summarizeUsage(p.id, info) }
    } catch (error) {
      return { ...base, usage: null, error: String(error?.message ?? error).slice(0, 160) }
    }
  }))
}

/** 按平台拉真实额度；失败返回 null，不阻塞设置页。 */
export async function fetchIdeUsage(id, cred, { fetchImpl = fetch } = {}) {
  if (!cred) return null
  if (id.startsWith('trae-')) return fetchTraeUsage(id, cred, { fetchImpl })
  if (id.startsWith('qoder-')) {
    const cfg = CFG[id]
    return quotaUsage(cred.token, { fetchImpl, cfg })
  }
  return null
}

/** 额度摘要：不同平台字段差异很大，能认出来就显示，认不出来只显示「已接入」。 */
export function summarizeUsage(id, raw) {
  if (!raw || typeof raw !== 'object') return null
  const text = (v) => (v === undefined || v === null || v === '' ? null : String(v))
  const pick = (...keys) => {
    for (const k of keys) {
      const v = k.split('.').reduce((o, part) => o?.[part], raw)
      if (v !== undefined && v !== null && v !== '') return v
    }
    return null
  }

  // Qoder：openapi /me/usage → { plan, addOn, orgResourcePackage, isQuotaExceeded }
  // 套餐额度可能是 0，但资源包（addOn）里还有额度，要合计，否则会误报「0 / 0」。
  if (id.startsWith('qoder-')) {
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)
    const pack = (key) => {
      const p = raw[key]
      return p && typeof p === 'object'
        ? { total: num(p.total), used: num(p.used), remaining: num(p.remaining) }
        : { total: 0, used: 0, remaining: 0 }
    }
    const parts = ['plan', 'addOn', 'orgResourcePackage'].map(pack)
    const total = parts.reduce((s, p) => s + p.total, 0)
    const used = parts.reduce((s, p) => s + p.used, 0)
    const remaining = parts.reduce((s, p) => s + p.remaining, 0)
    if (total > 0 || remaining > 0) {
      return { label: '剩余额度', value: `${remaining} / ${total}`, exhausted: raw.isQuotaExceeded === true }
    }
    return null
  }

  // TRAE 国内版实测字段：total_balance / balance_summary[0].total_balance
  const balance = pick(
    'total_balance', 'data.total_balance', 'balance_summary.0.total_balance',
    'data.balance', 'data.credit', 'data.points', 'balance', 'credit', 'points',
  )
  if (balance !== null) return { label: '剩余积分', value: text(balance) }
  const used = pick('usage_summary.consumed_amount', 'data.used', 'used', 'usage')
  const total = pick('usage_summary.total_amount', 'data.total', 'total')
  if (used !== null || total !== null) return { label: '已用 / 额度', value: `${text(used) ?? '?'} / ${text(total) ?? '?'}` }
  const percent = pick('data.percent', 'percent', 'data.remainPercent', 'remainPercent')
  if (percent !== null) return { label: '剩余额度', value: `${text(percent)}%` }
  return null
}

/* ── Qoder 设备授权：发起 → 轮询 → 落盘 ───────────────────────────── */

const SESSIONS = new Map()

/** 发起登录，返回授权链接；state 留在内存里供轮询，不落盘、不回显。 */
export function startQoderLogin(id, { home } = {}) {
  const cfg = CFG[id]
  if (!cfg) throw new Error(`不支持的 Qoder 版本：${id}`)
  const token = randomBytes(32).toString('base64url')
  const state = startDeviceLogin(machineId(), cfg)
  SESSIONS.set(token, { ...state, id, home, at: Date.now() })
  // 五分钟自动清理，避免内存里堆状态。
  setTimeout(() => SESSIONS.delete(token), 5 * 60 * 1000).unref?.()
  return { token, authUrl: state.authUrl, expiresAt: state.expiresAt }
}

/** 轮询一次：pending / ok / expired。成功时写盘并清掉会话。 */
export async function pollQoderLogin(token, { fetchImpl = fetch } = {}) {
  const state = SESSIONS.get(token)
  if (!state) return { kind: 'expired', message: '登录已过期，请重新发起' }
  if (Date.now() > state.expiresAt) {
    SESSIONS.delete(token)
    return { kind: 'expired', message: '登录已过期，请重新发起' }
  }
  const result = await pollOnce(state, fetchImpl, CFG[state.id])
  if (result.kind !== 'ok') return result
  addAccount(state.id, {
    ...result.identity,
    name: result.identity.name,
    source: 'device-login',
  }, { home: state.home })
  SESSIONS.delete(token)
  return { kind: 'ok', id: state.id, name: result.identity.name, uid: result.identity.uid }
}

/**
 * 令牌快到期时主动续期并落盘。
 *
 * 必须读账号池里「当前账号」而不是老的单账号 token 文件 —— 桌面端导入或设备授权
 * 登录的账号只存在于账号池里，读旧文件会拿不到 refresh token，续期直接失败。
 */
export async function refreshIdeCredential(id, { home, fetchImpl = fetch } = {}) {
  const platform = IDE_PLATFORMS.find((p) => p.id === id)
  if (!platform || platform.kind !== 'qoder') return false
  // 桌面端可能刚轮换过令牌，先强制同步一次再续期，避免拿旧 refresh token 去换。
  syncDesktopCredential(id, { home, force: true })
  const cred = currentAccount(id, { home })
  if (!cred?.refreshToken) return false
  const fresh = await refreshDeviceIdentity(cred, fetchImpl, CFG[id])
  saveIdeCredential(id, fresh, { home })
  return true
}

export { machineId }
