/**
 * 从 Qoder 桌面端读取已登录的凭据（只读）。
 *
 * Qoder 用 Chromium 的 OSCrypt v10 存登录态：
 *   Local State → os_crypt.encrypted_key（DPAPI 保护，解出 32 字节 AES key）
 *   auth.v1.dat → "v10" + 12B IV + AES-256-GCM 密文 + 16B tag
 * 明文是 JSON：{ token, refreshToken, expiresAt, user:{id,name,email} }
 *
 * 只在这台机器、当前用户下解密，不写回任何文件，不把 token 输出到日志。
 * Windows 之外没有等效的 DPAPI，返回 null，由上层提示走设备授权登录。
 *
 * @module dsh-workbuddy/qoder-desktop
 */
import { createDecipheriv } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'

const DIRS = {
  win32: (home) => join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'com.qoder.app.stable'),
  darwin: (home) => join(home, 'Library', 'Application Support', 'com.qoder.app.stable'),
  linux: (home) => join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'com.qoder.app.stable'),
}

/** Windows DPAPI：把 base64 密文交给系统解密，回 base64 明文。 */
function dpapiUnprotect(blob) {
  // PowerShell 只做 DPAPI 解保护；TTL 短、无脚本文件、输入输出全走 base64，
  // 避免中文路径与编码问题。凭据不会出现在命令行里。
  const b64 = Buffer.from(blob).toString('base64')
  const script = [
    '$ErrorActionPreference="Stop"',
    'Add-Type -AssemblyName System.Security',
    `$b=[Convert]::FromBase64String('${b64}')`,
    '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($p)',
  ].join(';')
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return Buffer.from(out.trim(), 'base64')
}

/** 解出一个 Chromium v10 字段。失败返回 null，绝不抛原始内容。 */
function decryptV10(file, key) {
  const raw = readFileSync(file)
  if (raw.length < 32 || raw.subarray(0, 3).toString('latin1') !== 'v10') return null
  const iv = raw.subarray(3, 15)
  const ct = raw.subarray(15)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(ct.subarray(-16))
    return Buffer.concat([decipher.update(ct.subarray(0, -16)), decipher.final()]).toString('utf8')
  } catch { return null }
}

function epochMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000
  if (typeof v === 'string' && v.trim()) {
    const num = Number(v)
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? num : num * 1000
    const parsed = Date.parse(v)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * 读桌面端登录态。
 * @returns {{token,refreshToken,uid,name,email,expiresAt,source,host}|null}
 */
export function readQoderDesktopCredential(id, { home = homedir(), os = platform() } = {}) {
  const dir = DIRS[os]?.(home)
  // 国内版用 com.qoder.app.stable.cn 之类；没有就跳过，不误报。
  if (!dir || !existsSync(dir)) return null
  const stateFile = join(dir, 'Local State')
  const authFile = join(dir, 'auth.v1.dat')
  if (!existsSync(stateFile) || !existsSync(authFile)) return null

  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    const encryptedKey = state?.os_crypt?.encrypted_key
    if (!encryptedKey) return null
    const blob = Buffer.from(encryptedKey, 'base64')
    if (blob.subarray(0, 5).toString('ascii') !== 'DPAPI') return null
    const key = os === 'win32' ? dpapiUnprotect(blob.subarray(5)) : null
    if (!key || key.length !== 32) return null

    const plain = decryptV10(authFile, key)
    if (!plain) return null
    const auth = JSON.parse(plain)
    if (!auth.token) return null

    // authenticationContext 在 Qoder 里是「JSON 字符串化的数组」，不是数组本身。
    let context = auth.authenticationContext
    if (typeof context === 'string') {
      try { context = JSON.parse(context) } catch { context = [] }
    }
    if (!Array.isArray(context)) context = []
    const host = context.find((s) => /^https?:\/\/openapi\./i.test(s)) ?? null
    // 只按 authenticationContext 里的 openapi host 选网关，不按登录方式猜版本。
    // GitHub 登录既可能出现在 qoder.cn 账号，也可能出现在 qoder.com 账号。
    const usesShGateway = /openapi\.qoder\.sh$/i.test(host ?? '')
    if ((id === 'qoder-global') !== usesShGateway) return null

    return {
      token: auth.token,
      refreshToken: auth.refreshToken ?? null,
      uid: auth.user?.id ?? null,
      name: auth.user?.name ?? null,
      email: auth.user?.email ?? null,
      expiresAt: epochMs(auth.expiresAt),
      refreshExpiresAt: epochMs(auth.refreshTokenExpiresAt),
      host,
      source: authFile,
    }
  } catch {
    // 密钥被换、用户改了密码、目录无权限……都当作未登录，不把错误细节外泄。
    return null
  }
}

export { decryptV10 }
