/**
 * TRAE / Qoder 的本地凭据发现。
 *
 * TRAE 两个版本的登录态存在桌面端 storage.json 里，值是自定义 "tc" 加密：
 *   [6B header][32B random][AES-128-CBC data] → [64B sha512][plaintext JSON]
 * 盐值来自官方前端，是公开常量；这里只做读取与解密，不写回桌面端、不改动任何文件。
 *
 * Qoder 不能从桌面端复用凭据（加密且不含可直射的 token），走插件自己的
 * 设备授权登录，token 存在 dsh home 下独立文件（0600）。
 *
 * 所有公开函数只返回摘要信息，token 只在内部流转。
 *
 * @module dsh-workbuddy/ide-credentials
 */
import { createDecipheriv, createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir, platform, userInfo } from 'node:os'
import { dirname, join } from 'node:path'

/* TRAE 前端内置的 4 组 64 字节盐（公开常量）。 */
const SALT_A = Uint8Array.from([
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
])
const SALT_B = Uint8Array.from([
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
])
const SALT_C = Uint8Array.from([
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176,
  135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
  51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6,
  18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
])
const SALT_D = Uint8Array.from([
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145,
  50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
  175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154,
  86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
])

const xor = (a, b, len) => {
  const out = new Uint8Array(len)
  for (let i = 0; i < len; i += 1) out[i] = a[i] ^ b[i]
  return out
}

/** 解开一个 tc 字段。失败抛错，由调用方转成「未登录」状态。 */
export function decryptTcValue(value) {
  const buffer = Buffer.from(String(value ?? ''), 'base64')
  if (buffer.length < 38) throw new Error('凭据格式不完整')
  const header = buffer.subarray(0, 6)
  const aes = header[0] === 0x74 && header[1] === 0x63 && header[2] === 0x05 && header[3] === 0x10
  const priv = header[0] === 18 && header[1] === 57 && header[2] === 32 && header[3] === 32
  if (!aes && !priv) throw new Error('未知的凭据加密类型')
  const salt = priv ? xor(SALT_C, SALT_D, 64) : xor(SALT_A, SALT_B, 64)
  const random = buffer.subarray(6, 38)
  const hash = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([hash, Buffer.from(salt)])).digest()
  const decipher = createDecipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const plain = Buffer.concat([decipher.update(buffer.subarray(38)), decipher.final()])
  const stored = plain.subarray(0, 64)
  const body = plain.subarray(64)
  if (!stored.equals(createHash('sha512').update(body).digest())) throw new Error('凭据校验失败（客户端已换密钥）')
  return body.toString('utf8')
}

/** 桌面端用户数据目录：Windows / macOS / Linux 各自的约定位置。 */
function desktopDataDir(appName) {
  const home = homedir()
  const os = platform()
  if (os === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), appName, 'User')
  if (os === 'darwin') return join(home, 'Library', 'Application Support', appName, 'User')
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), appName, 'User')
}

/** TRAE 两版在磁盘上的目录名。 */
const TRAE_DIRS = {
  'trae-cn': ['Trae CN', 'TRAE SOLO CN'],
  'trae-global': ['Trae', 'TRAE SOLO'],
}

/**
 * 从 TRAE 桌面端读登录态。只读，绝不写回。
 * @returns {{token,refreshToken,uid,username,host,expiresAt,source}|null}
 */
export function readTraeCredential(id, { home = homedir(), os = platform() } = {}) {
  const dirs = TRAE_DIRS[id]
  if (!dirs) return null
  for (const name of dirs) {
    const userDir = os === 'win32'
      ? join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), name, 'User')
      : os === 'darwin'
        ? join(home, 'Library', 'Application Support', name, 'User')
        : join(process.env.XDG_CONFIG_HOME || join(home, '.config'), name, 'User')
    const file = join(userDir, 'globalStorage', 'storage.json')
    if (!existsSync(file)) continue
    try {
      const storage = JSON.parse(readFileSync(file, 'utf8'))
      const raw = storage['iCubeAuthInfo://icube.cloudide']
      if (!raw) continue
      const auth = raw.trim().startsWith('{') ? JSON.parse(raw) : JSON.parse(decryptTcValue(raw))
      if (!auth.token || !auth.userId) continue
      return {
        token: auth.token,
        refreshToken: auth.refreshToken ?? null,
        uid: String(auth.userId),
        username: auth.account?.username || auth.account?.email || null,
        host: auth.host || null,
        expiresAt: auth.expiredAt ?? null,
        source: file,
      }
    } catch {
      // 换个候选目录继续；都不行就是未登录（不把原始值写到日志里）。
    }
  }
  return null
}

/** dsh home：与 WorkBuddy 账号态一致。 */
export function ideHome(home = homedir()) {
  return process.env.DSH_HOME || join(home, '.dsh')
}

function tokenFileFor(id, home) {
  return join(ideHome(home), `dsh-workbuddy-${id}.json`)
}

/** 读取插件自己维护的 token 文件（Qoder 用）。 */
export function readOwnCredential(id, { home = homedir() } = {}) {
  const file = tokenFileFor(id, home)
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw.accessToken && !raw.refreshToken) return null
    return { ...raw, source: file }
  } catch { return null }
}

/** 原子写 token 文件，0600；token 不进返回值。 */
export function writeOwnCredential(id, data, { home = homedir() } = {}) {
  const file = tokenFileFor(id, home)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* Windows 上尽力而为 */ }
  renameSync(tmp, file)
  return file
}

export { tokenFileFor, desktopDataDir, userInfo }
