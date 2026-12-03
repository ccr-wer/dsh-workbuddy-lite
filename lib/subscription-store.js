/**
 * 已导入订阅账号的持久化。
 *
 * 路径：<DSH_HOME>/dsh-workbuddy-subscriptions.json（0600）
 * 里面含 OAuth token，绝不通过 API 回传明文。
 *
 * @module dsh-workbuddy/subscription-store
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const SUB_STORE_FILE = 'dsh-workbuddy-subscriptions.json'

export function subStorePath(home) {
  if (home) return join(home, SUB_STORE_FILE)
  if (process.env.DSH_HOME) return join(process.env.DSH_HOME, SUB_STORE_FILE)
  return join(homedir(), '.dsh', SUB_STORE_FILE)
}

export function readSubscriptions(home) {
  const file = subStorePath(home)
  try {
    if (!existsSync(file)) return []
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(value?.accounts) ? value.accounts : []
  } catch {
    return []
  }
}

export function writeSubscriptions(accounts, home) {
  const file = subStorePath(home)
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, accounts }, null, 2), 'utf8')
  try { chmodSync(tmp, 0o600) } catch { /* Windows 无意义 */ }
  renameSync(tmp, file)
  try { chmodSync(file, 0o600) } catch { /* 同上 */ }
  return file
}
