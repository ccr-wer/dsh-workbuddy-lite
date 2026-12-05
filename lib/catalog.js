/**
 * WorkBuddy 模型目录：从账号里问出「CLI 智能体可用的对话模型」。
 *
 * 上游一次给两份数据：`data.models` 是模型全集（含上下文长度、能力标签），
 * `data.agents[name=cli].models` 是 CLI 这条通道真正允许的模型 id 列表。
 * 两者取交集才是能用的；非对话模型（生成图片/视频、补全类）在交集前就剔掉。
 *
 * 目录按账号缓存 10 分钟：它只影响选择器与上下文长度，不参与每轮请求。
 *
 * @module dsh-workbuddy/catalog
 */
import { chatHeaders, newConversationIds, realmConfig, unwrapEnvelope } from './upstream.js'

const CACHE_TTL_MS = 10 * 60 * 1000
const cache = new Map()

/**
 * 上游「目录还在、实际已下线」的模型。
 *
 * 国际版目录里 `gemini-4-argon` 至今仍列着（连 CLI 白名单都还在），但真正发请求会
 * 400 `11166 model ... is offline`。目录里没有任何状态字段能提前判断，只能等上游
 * 拒绝一次，然后把它记下来，后续 listModels 不再放出去。进程重启后重置（上游恢复
 * 了也就自动回来了）。
 */
const OFFLINE = new Set()

export function markModelOffline(id) {
  if (id) OFFLINE.add(String(id))
}

/**
 * 上游完全不可用时的兜底目录。
 *
 * 只放 `auto`：它是两个 realm 的 CLI 白名单里都长期存在的路由模型（由服务端挑
 * 当前可用模型），不会像具体型号那样被下线。早先这里写的是 deepseek-v3.2 /
 * deepseek-r1，那两个型号后来都从目录里消失了 —— 兜底目录最怕的就是自己也过期。
 */
export const FALLBACK_MODELS = [
  { id: 'auto', name: 'Auto（自动选择）', contextWindow: 131072, maxTokens: 32768 },
]

function nonChatModel(id, maxOutputTokens, tags) {
  const lower = String(id || '').toLowerCase()
  if (/^(nes-|completion-|codewise-)/.test(lower)) return true
  if (Number(maxOutputTokens) > 0 && Number(maxOutputTokens) <= 256) return true
  const list = Array.isArray(tags) ? tags : []
  return list.some((tag) => /text-to-image|text-to-video|image-to-video|image-to-image/.test(String(tag)))
}

/**
 * 消歧显示名。上游起名偷懒：`hy4flash-free` 和 `hy4flash` 都叫「Hy4 flash」，
 * `deepseek-v4.1-flash-sg` 和 `deepseek-v4.1-flash` 都叫「Deepseek-V4.1-Flash」，
 * 选择器里就出现两条一模一样的条目，用户没法分辨选的是哪条线路。
 * 实测差异：`-free` 是限时免费线路（CN 目录还带 badge:限时免费 标签），
 * `-sg` 是新加坡线路（上下文/输出上限与默认线不同）。
 */
function displayName(entry) {
  const base = entry.name || entry.id
  const id = String(entry.id || '').toLowerCase()
  if (id.endsWith('-free')) return `${base}（限时免费）`
  if (id.endsWith('-sg')) return `${base}（SG 线路）`
  return base
}

function toModel(entry) {
  return {
    id: entry.id,
    name: displayName(entry),
    description: entry.descriptionZh || undefined,
    contextWindow: Number(entry.maxInputTokens) || 131072,
    maxTokens: Number(entry.maxOutputTokens) || 32768,
    supportsImages: Boolean(entry.supportsImages),
    supportsTools: entry.supportsToolCall !== false,
  }
}

/**
 * 模型目录端点。两个版本不是同一条路：
 * - 国内版 `/console/enterprises/personal/models`（企业端点，带 CLI 通道白名单）
 * - 国际版 `/v3/config`（全量配置，`data.models` + `data.agents[cli].models` 同构）
 * 各自先试自己的主端点，失败再退到另一个 —— 上游改路由时还有一条活路。
 */
const ENDPOINTS = {
  cn: ['/console/enterprises/personal/models', '/v3/config'],
  global: ['/v3/config', '/console/enterprises/personal/models'],
}

/**
 * 拉一次模型目录。
 * @param {object} options
 * @param {string} options.realm - cn | global
 * @param {{accessToken: string, uid?: string, enterpriseId?: string, domain?: string}} options.auth
 * @param {boolean} [options.force] - 跳过缓存
 */
export async function fetchModels({ realm, auth, force = false }) {
  if (typeof auth?.accessToken !== 'string' || !auth.accessToken) {
    // 经典踩坑：把 WorkBuddyAuth 实例直接传进来，auth.accessToken 是方法，
    // 模板字符串会把它 toString 成方法源码，fetch 报晦涩的 ByteString 错。
    throw new Error('fetchModels 的 auth 必须是含 accessToken 字符串的纯对象（如 { ...auth.state, accessToken }）')
  }
  const key = `${realm}:${auth.uid ?? ''}`
  const hit = cache.get(key)
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.models

  const base = realmConfig(realm).chatBase
  const paths = ENDPOINTS[realm] ?? ENDPOINTS.cn
  let data
  for (const path of paths) {
    try {
      const response = await fetch(`${base}${path}`, {
        headers: chatHeaders(realm, auth, newConversationIds(), { Accept: 'application/json' }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      data = unwrapEnvelope(await response.json().catch(() => undefined)) ?? {}
      if (Array.isArray(data.models) && data.models.length > 0) break
      data = undefined
    } catch {
      // 试下一个端点
    }
  }
  if (!data) {
    // 上游完全不可用：退到兜底目录（不缓存失败结果，恢复后下次会重拉），
    // 至少让模型选择器不空、插件能起来。
    return FALLBACK_MODELS
  }

  const all = Array.isArray(data.models) ? data.models : []
  const agents = Array.isArray(data.agents) ? data.agents : []
  const cliAgent = agents.find((agent) => agent?.name === 'cli')
  const allowed = Array.isArray(cliAgent?.models) ? cliAgent.models : []

  const byId = new Map()
  for (const entry of all) {
    if (!entry?.id || entry.disabled) continue
    if (OFFLINE.has(entry.id)) continue
    if (nonChatModel(entry.id, entry.maxOutputTokens, entry.tags)) continue
    byId.set(entry.id, toModel(entry))
  }

  const models = (allowed.length > 0 ? allowed : [...byId.keys()])
    .map((id) => byId.get(id))
    .filter(Boolean)

  // 兜底：上游将来再出新重名组合时，选择器也不出现两条一模一样的条目。
  const seen = new Map()
  for (const model of models) {
    const count = seen.get(model.name) ?? 0
    seen.set(model.name, count + 1)
    if (count > 0) model.name = `${model.name} [${model.id}]`
  }

  const resolved = models.length > 0 ? models : FALLBACK_MODELS
  cache.set(key, { at: Date.now(), models: resolved })
  return resolved
}

export function clearModelCache() {
  cache.clear()
}
