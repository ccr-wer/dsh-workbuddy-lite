/**
 * WorkBuddy 记忆只读客户端。
 *
 * 两条通道，全部 **只读**（防污染是硬约束：本模块不 import 任何写能力，
 * 不调用 update_profile / clear_profile，文件系统只 readdir / readFile）：
 *
 * - 本地：`~/.workbuddy-ai/memory/<uid>_memory.md` 是云端用户记忆档案的
 *   本地缓存（WorkBuddy 桌面版同步落盘）；项目级记忆在
 *   `<workspace>/.workbuddy-ai/memory/`（MEMORY.md 长期笔记 + YYYY-MM-DD.md 日志）。
 * - 云端：协议从 WorkBuddy 桌面版 5.11.7 主进程源码逆向确认：
 *   `GET /api/memory/profile` → { data: { foryou_prompt, version, updatedAt... } }
 *   `POST /api/memory/search`（body: { query, limit?, start_date?, end_date? }，
 *   limit 是 int；官方 conversation_search 工具同款端点）→ { data: { results, count } }
 *   鉴权 = 官方 Bearer 令牌 + X-User-ID（+ X-Domain），与计费接口同一套。
 *
 * @module dsh-workbuddy/memory
 */
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { realmConfig } from './upstream.js'

const MEMORY_SEARCH_PATH = '/api/memory/search'
const MEMORY_PROFILE_PATH = '/api/memory/profile'

/**
 * 列出本机所有用户记忆档案缓存（`~/.workbuddy-ai/memory/<uid>_memory.md`）。
 * @param {string} [home] - 注入家目录，测试用
 * @returns {Promise<Array<{path: string, uid: string, text: string}>>}
 */
export async function listLocalProfiles(home = homedir()) {
  const dir = join(home, '.workbuddy-ai', 'memory')
  let names
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names.filter((n) => n.endsWith('_memory.md'))) {
    const uid = name.slice(0, -'_memory.md'.length)
    try {
      const text = await readFile(join(dir, name), 'utf8')
      out.push({ path: join(dir, name), uid, text })
    } catch {
      // 单个文件读不了就跳过，不影响其他档案
    }
  }
  return out
}

/**
 * 解析记忆档案缓存：剥掉头部元注释与尾部的 RAW_JSON 数据块，只留记忆正文。
 * @param {string} text
 * @returns {{ memoryBlock: string, updatedAt: string|null, version: string|null }}
 */
export function parseProfileMarkdown(text) {
  let body = text
  const rawEnd = body.indexOf('RAW_JSON_END')
  if (rawEnd !== -1) body = body.slice(0, rawEnd)
  const rawStart = body.indexOf('RAW_JSON_START')
  if (rawStart !== -1) body = body.slice(0, rawStart)
  // RAW_JSON 数据块通常包在 <!-- --> 注释里，剥掉残留的注释开头
  body = body.replace(/<!--\s*$/, '').trim()

  // 元数据行（> Last updated / > Version / # User Memory Profile）单独抽出
  let updatedAt = null
  let version = null
  body = body
    .split('\n')
    .filter((line) => {
      const m = line.match(/^>\s*Last updated:\s*(.+)$/)
      if (m) { updatedAt = m[1].trim(); return false }
      const v = line.match(/^>\s*Version:\s*(.+)$/)
      if (v) { version = v[1].trim(); return false }
      return !/^#\s*User Memory Profile\s*$/.test(line)
    })
    .join('\n')

  return { memoryBlock: body.replace(/^\s*## Memory Block\s*/m, '').trim(), updatedAt, version }
}

/**
 * 解析项目记忆目录的绝对路径（并做穿越防护：必须在 projectPath 内）。
 * @param {string} projectPath
 * @param {string[]} relative - 相对 `<root>/.workbuddy-ai/memory` 的片段
 */
function projectMemoryFile(projectPath, relative) {
  const root = resolve(projectPath, '.workbuddy-ai', 'memory')
  const target = resolve(root, ...relative)
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`路径越界：${target} 不在 ${root} 内（只允许读项目记忆目录）`)
  }
  return { root, target }
}

/**
 * 读项目长期记忆 `<projectPath>/.workbuddy-ai/memory/MEMORY.md`。
 * @param {string} projectPath
 * @returns {Promise<{path: string, text: string}|null>}
 */
export async function readProjectMemory(projectPath) {
  const { root, target } = projectMemoryFile(projectPath, ['MEMORY.md'])
  try {
    return { path: target, text: await readFile(target, 'utf8') }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

/**
 * 列出项目日志（YYYY-MM-DD.md），新到旧。
 * @param {string} projectPath
 * @returns {Promise<Array<{date: string, path: string}>>}
 */
export async function listProjectMemoryLogs(projectPath) {
  const { root } = projectMemoryFile(projectPath, [])
  let names
  try {
    names = await readdir(root)
  } catch {
    return []
  }
  return names
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
    .sort()
    .reverse()
    .map((n) => ({ date: n.slice(0, 10), path: join(root, n) }))
}

/**
 * 读某天的项目日志。
 * @param {string} projectPath
 * @param {string} date - YYYY-MM-DD
 */
export async function readProjectMemoryLog(projectPath, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`日期格式应为 YYYY-MM-DD，收到：${date}`)
  const { target } = projectMemoryFile(projectPath, [`${date}.md`])
  try {
    return { path: target, text: await readFile(target, 'utf8') }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

/** 云端记忆请求头：官方 Bearer + X-User-ID（协议对齐桌面版 buildRemoteMemoryHeaders）。 */
function memoryHeaders(realm, { accessToken, uid, domain }) {
  const base = realmConfig(realm).chatBase
  return {
    Authorization: `Bearer ${accessToken}`,
    'X-User-ID': uid,
    'X-Domain': domain || new URL(base).host,
    Accept: 'application/json',
  }
}

/**
 * 拉云端用户记忆档案（GET /api/memory/profile）。
 * @param {object} auth - sharedWorkBuddyAuth 实例（需 state.uid / state.domain）
 * @param {string} realm
 * @param {{fetchImpl?: Function, signal?: AbortSignal}} [opts]
 * @returns {Promise<{memoryBlock: string, updatedAt: string|null, version: number|null, source: 'cloud'}>}
 */
export async function fetchCloudProfile(auth, realm, { fetchImpl = fetch, signal } = {}) {
  const accessToken = await auth.accessToken()
  const uid = auth.state?.uid
  if (!uid) throw new Error('未登录或登录态缺 uid，无法读取云端记忆档案')
  const base = realmConfig(realm).chatBase
  const res = await fetchImpl(`${base}${MEMORY_PROFILE_PATH}`, {
    headers: memoryHeaders(realm, { ...auth.state, accessToken }),
    signal,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    throw new Error(`云端记忆档案 HTTP ${res.status}：${String(text).slice(0, 200)}`)
  }
  const json = await res.json()
  if (json?.code !== 0) throw new Error(`云端记忆档案失败 code=${json?.code}：${json?.msg ?? ''}`)
  const data = json.data ?? {}
  return {
    memoryBlock: typeof data.foryou_prompt === 'string' ? data.foryou_prompt : (typeof data.memoryBlock === 'string' ? data.memoryBlock : ''),
    updatedAt: data.updatedAt ?? null,
    version: typeof data.version === 'number' ? data.version : null,
    source: 'cloud',
  }
}

/**
 * 云端会话搜索（POST /api/memory/search，官方 conversation_search 同款端点）。
 * @param {object} auth
 * @param {string} realm
 * @param {{query: string, limit?: number, startDate?: string, endDate?: string}} args
 * @param {{fetchImpl?: Function, signal?: AbortSignal}} [opts]
 * @returns {Promise<{results: Array, count: number, timeRange?: object}>}
 */
export async function searchCloudMemory(auth, realm, args, { fetchImpl = fetch, signal } = {}) {
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  if (!query) throw new Error('搜索词不能为空')
  const accessToken = await auth.accessToken()
  const uid = auth.state?.uid
  if (!uid) throw new Error('未登录或登录态缺 uid，无法搜索云端记忆')
  const base = realmConfig(realm).chatBase
  const body = { query }
  if (Number.isFinite(args.limit) && args.limit > 0) body.limit = Math.min(Math.trunc(args.limit), 50)
  if (args.startDate) body.start_date = args.startDate
  if (args.endDate) body.end_date = args.endDate
  const res = await fetchImpl(`${base}${MEMORY_SEARCH_PATH}`, {
    method: 'POST',
    headers: { ...memoryHeaders(realm, { ...auth.state, accessToken }), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    throw new Error(`云端记忆搜索 HTTP ${res.status}：${String(text).slice(0, 200)}`)
  }
  const json = await res.json()
  if (json?.code !== 0) throw new Error(`云端记忆搜索失败 code=${json?.code}：${json?.msg ?? ''}`)
  const data = json.data ?? {}
  return { results: Array.isArray(data.results) ? data.results : [], count: data.count ?? 0, timeRange: data.time_range ?? null }
}
