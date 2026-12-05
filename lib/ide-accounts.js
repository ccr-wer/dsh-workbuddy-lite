/**
 * TRAE / Qoder 的多账号池。
 *
 * 每个平台可以有多个账号：TRAE 的桌面端登录态是只读账号，另外可通过官方
 * OAuth 追加；Qoder 通过设备授权逐个追加。账号统一落在 dsh home 下，
 * token 只在内存与 0600 文件里流转，任何公开 API 都不回显。
 *
 * 额度耗尽的账号会被标记 exhausted，adapter 下次自动选下一个；
 * 设置页可以手动激活、重试或移除。
 *
 * @module dsh-workbuddy/ide-accounts
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { ideHome, readTraeCredential } from './ide-credentials.js'

const FILE = 'dsh-workbuddy-ide-accounts.json'
const EXHAUSTED_MS = 30 * 60 * 1000 // 半小时后自动重试，避免永久拉黑

function fileOf(home) {
  return join(ideHome(home), FILE)
}

function blank() {
  return { version: 1, platforms: {} }
}

/** 读整份账号池。文件损坏时返回空池，不崩。 */
export function readAllAccounts({ home = homedir() } = {}) {
  const file = fileOf(home)
  if (!existsSync(file)) return blank()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || !raw.platforms) return blank()
    return { version: 1, platforms: raw.platforms }
  } catch { return blank() }
}

/** 原子写整份账号池（0600）。 */
export function writeAllAccounts(data, { home = homedir() } = {}) {
  const file = fileOf(home)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* Windows 尽力而为 */ }
  renameSync(tmp, file)
}

/** 某平台的账号列表。 */
export function listAccounts(id, { home = homedir() } = {}) {
  const all = readAllAccounts({ home })
  return Array.isArray(all.platforms[id]) ? all.platforms[id] : []
}

/** 内部用：写入某平台的账号列表。 */
export function setAccounts(id, accounts, { home = homedir() } = {}) {
  const all = readAllAccounts({ home })
  all.platforms[id] = accounts
  writeAllAccounts(all, { home })
}

function newId() {
  return globalThis.crypto?.randomUUID?.() ?? `acct-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** 把凭据纳入账号池；同一 uid 已存在则更新凭据（保留状态）。 */
export function addAccount(id, credential, { home = homedir() } = {}) {
  const list = listAccounts(id, { home })
  const uid = String(credential.uid ?? '')
  const existing = uid ? list.find((a) => String(a.uid) === uid) : null
  if (existing) {
    Object.assign(existing, credential, { uid })
    delete existing.exhaustedUntil
    setAccounts(id, list, { home })
    return existing
  }
  const account = {
    ...credential,
    id: newId(),
    uid,
    status: 'ok',
    active: list.length === 0,
  }
  setAccounts(id, [...list, account], { home })
  return account
}

/** 更新当前账号的凭据（token 刷新后调用），不改动来源与状态。 */
export function updateCurrentCredential(id, credential, { home = homedir() } = {}) {
  const list = listAccounts(id, { home })
  const current = list.find((a) => a.active) ?? list[0]
  if (!current) return false
  Object.assign(current, credential, { refreshedAt: Date.now() })
  setAccounts(id, list, { home })
  return true
}

/** 移除账号；如果移除的是当前账号，自动把第一个可用的设为 active。 */
export function removeAccount(id, accountId, { home = homedir() } = {}) {
  const list = listAccounts(id, { home })
  const next = list.filter((a) => a.id !== accountId)
  if (next.length && !next.some((a) => a.active)) next[0].active = true
  setAccounts(id, next, { home })
  return next
}

/** 一键切换：把指定账号设为当前，其余取消。 */
export function activateAccount(id, accountId, { home = homedir() } = {}) {
  const list = listAccounts(id, { home })
  const found = list.find((a) => a.id === accountId)
  if (!found) return false
  for (const a of list) a.active = a.id === accountId
  setAccounts(id, list, { home })
  return true
}

/** 把账号标记为额度耗尽；若它是当前账号，立刻切到下一个可用账号。 */
export function markExhausted(id, accountId, { home = homedir() } = {}) {
  const list = listAccounts(id, { home })
  const target = list.find((a) => a.id === accountId)
  if (!target) return null
  target.status = 'exhausted'
  target.exhaustedUntil = Date.now() + EXHAUSTED_MS
  if (target.active) {
    target.active = false
    const next = list.find((a) => a.status === 'ok' && a !== target)
      ?? list.find((a) => a !== target)
    if (next) next.active = true
  }
  setAccounts(id, list, { home })
  return nextActive(list)
}

/** 清除耗尽标记（用户点了「重试」）。 */
export function resetAccount(id, accountId, { home = homedir() } = {}) {
  const list = listAccounts(id, { home })
  const target = list.find((a) => a.id === accountId)
  if (!target) return false
  target.status = 'ok'
  delete target.exhaustedUntil
  setAccounts(id, list, { home })
  return true
}

/** 当前账号：优先 active 且可用；耗尽标记超时后自动复活。 */
export function currentAccount(id, { home = homedir() } = {}) {
  let list = listAccounts(id, { home })
  let changed = false
  for (const a of list) {
    if (a.status === 'exhausted' && a.exhaustedUntil && a.exhaustedUntil <= Date.now()) {
      a.status = 'ok'
      delete a.exhaustedUntil
      changed = true
    }
  }
  if (changed) {
    setAccounts(id, list, { home })
  }
  const active = list.find((a) => a.active && a.status === 'ok')
  if (active) return active
  const fallback = list.find((a) => a.status === 'ok')
  if (fallback) {
    for (const a of list) a.active = a === fallback
    setAccounts(id, list, { home })
    return fallback
  }
  return list[0] ?? null
}

function nextActive(list) {
  return list.find((a) => a.active && a.status === 'ok') ?? list.find((a) => a.status === 'ok') ?? null
}

/** 对外展示：绝不回传 token。 */
export function publicAccount(a) {
  return {
    id: a.id,
    uid: a.uid ? String(a.uid).slice(0, 12) : null,
    name: a.name || a.username || a.label || null,
    status: a.status === 'exhausted' ? 'exhausted' : 'ok',
    active: Boolean(a.active),
    source: a.source ?? null,
    expiresAt: a.expiresAt ?? null,
    exhaustedUntil: a.exhaustedUntil ?? null,
    refreshedAt: a.refreshedAt ?? null,
  }
}

/**
 * 把桌面端登录态同步进账号池。TRAE 每版最多一个桌面账号，
 * 用 uid 去重，重复调用是幂等的。
 */
export function syncDesktopAccount(id, { home = homedir() } = {}) {
  const cred = readTraeCredential(id, { home })
  if (!cred) return null
  return addAccount(id, {
    ...cred,
    name: cred.username,
    source: 'desktop',
  }, { home })
}
