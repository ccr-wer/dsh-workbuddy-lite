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
import { parseMultiplier } from './model-badge.js'
import {
  buildFamilyMaxMap,
  isAliasModel,
  isLegacyOutsideModel,
} from './model-classify.js'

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

/**
 * 上游 reasoning 元数据归一。
 *
 * 上游给两种形态：
 *   - 可选档：`{ defaultEffort: 'high', supportedEfforts: ['low','high','max'], canDisableThinking }`
 *   - 固定档：`{ effort: 'high' }`（只有这一档，没得选）
 * 统一成 `{ efforts: string[], defaultEffort?, canDisableThinking }`。
 * 没有 reasoning 字段（非推理模型 / 图像视频模型）返回 undefined。
 */
function toReasoning(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const supported = Array.isArray(raw.supportedEfforts)
    ? raw.supportedEfforts.filter((x) => typeof x === 'string' && x.length > 0)
    : []
  const efforts = supported.length > 0
    ? supported
    : (typeof raw.effort === 'string' && raw.effort ? [raw.effort] : [])
  if (efforts.length === 0) return undefined
  const candidate = raw.defaultEffort ?? raw.effort
  const defaultEffort = typeof candidate === 'string' && efforts.includes(candidate) ? candidate : undefined
  return {
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    canDisableThinking: raw.canDisableThinking === true,
  }
}

function toModel(entry) {
  const model = {
    id: entry.id,
    name: displayName(entry),
    description: entry.descriptionZh || undefined,
    contextWindow: Number(entry.maxInputTokens) || 131072,
    maxTokens: Number(entry.maxOutputTokens) || 32768,
    supportsImages: Boolean(entry.supportsImages),
    supportsTools: entry.supportsToolCall !== false,
  }
  // 上游 `credits` 是积分倍率字符串（"x4.34" / "x0.29 credits"），0 表示免费。
  // 原样透传到模型对象，模型选择器与设置页据此显示倍率；缺失时不给字段。
  const multiplier = parseMultiplier(entry.credits)
  if (multiplier !== undefined) model.multiplier = multiplier
  const reasoning = toReasoning(entry.reasoning)
  if (reasoning) model.reasoning = reasoning
  return model
}

/** 去重名：保持已有顺序，只在重名时追加 `[id]`。 */
function disambiguateNames(list) {
  const seen = new Map()
  for (const model of list) {
    const count = seen.get(model.name) ?? 0
    seen.set(model.name, count + 1)
    if (count > 0) model.name = `${model.name} [${model.id}]`
  }
  return list
}

/**
 * 上游限时免费活动（`modelPromotions`）→ 生效中的模型集合。
 *
 * 上游把「每日赠送免费额度」的活动模型在目录里标成 `credits: "x0.00"`
 * （`discount.displayMode = replace` 把倍率直接替换成 0x），只看 credits 会
 * 当成永久免费 —— 实际是每天送一份额度，用超了仍按付费倍率扣积分。
 * 这里按 schedule 有效期过滤，只保留 factor=0 的折扣活动。
 *
 * 返回 Map<modelId, promotion>，promotion 里带上游活动文案（note/noteEn）与截止时间。
 */
export function activePromotionMap(data, now = Date.now()) {
  const map = new Map()
  for (const promo of Array.isArray(data?.modelPromotions) ? data.modelPromotions : []) {
    if (!promo || promo.enabled === false) continue
    if (promo.kind !== 'discount') continue
    const factor = Number(promo?.discount?.factor)
    if (!Number.isFinite(factor) || factor !== 0) continue
    const from = Date.parse(promo?.schedule?.validFrom ?? '')
    const until = Date.parse(promo?.schedule?.validUntil ?? '')
    if (Number.isFinite(from) && now < from) continue
    if (Number.isFinite(until) && now >= until) continue
    const note = typeof promo?.hover?.textZh === 'string' ? promo.hover.textZh : ''
    const noteEn = typeof promo?.hover?.textEn === 'string' ? promo.hover.textEn : ''
    const info = {
      id: promo.id,
      label: promo?.badge?.label || '限时免费',
      labelEn: promo?.badge?.labelEn || 'Free now',
      note,
      noteEn,
      ...(typeof promo?.schedule?.validUntil === 'string' ? { validUntil: promo.schedule.validUntil } : {}),
      dailyAllowance: /每日|daily/i.test(`${note} ${noteEn}`),
    }
    for (const id of Array.isArray(promo.modelIds) ? promo.modelIds : []) {
      if (typeof id === 'string' && id) map.set(id, info)
    }
  }
  return map
}

/** 从上游响应同时算出「CLI 可用列表」和「含分类的设置页展示清单」。 */
export function inspectModelsData(data, { now = Date.now() } = {}) {
  const all = Array.isArray(data?.models) ? data.models : []
  const agents = Array.isArray(data?.agents) ? data.agents : []
  const cliAgent = agents.find((agent) => agent?.name === 'cli')
  const allowed = Array.isArray(cliAgent?.models) ? cliAgent.models : []
  const allowedSet = new Set(allowed)

  const byId = new Map()
  for (const entry of all) {
    if (!entry?.id || entry.disabled) continue
    if (OFFLINE.has(entry.id)) continue
    if (nonChatModel(entry.id, entry.maxOutputTokens, entry.tags)) continue
    byId.set(entry.id, toModel(entry))
  }

  // 限时免费活动：标在模型上，避免把「每日免费额度」显示成永久免费。
  const promos = activePromotionMap(data, now)
  if (promos.size > 0) {
    for (const [id, model] of byId) {
      const promo = promos.get(id)
      if (!promo) continue
      const attached = { ...promo }
      // 超出每日免费额度后按同款付费通道的倍率计费（hy4.1-flash → hy4.1-flash-paid，
      // hy4flash-free → hy4flash）；目录里找不到对应付费型号就不写，不猜数字。
      const paid = byId.get(`${id}-paid`) ?? (id.endsWith('-free') ? byId.get(id.slice(0, -5)) : undefined)
      if (paid && typeof paid.multiplier === 'number' && paid.multiplier > 0) attached.fallbackMultiplier = paid.multiplier
      model.promotion = attached
    }
  }

  const cliIds = allowed.length > 0 ? allowed : [...byId.keys()]
  const models = disambiguateNames(
    cliIds.map((id) => byId.get(id)).filter(Boolean).map((m) => ({ ...m })),
  )

  // 家族最高版本按「账号模型全集」算，而不是只看 CLI 白名单：
  // 只要全集里已经出现更高版本，通道外的更老型号就一定是历史旧版。
  const familyMax = buildFamilyMaxMap([...byId.keys()])
  // 可见型号的规范名集合：同时收录去掉 -official 后缀的写法，
  // 通道外的 `DeepSeek-V4-Pro` 会被认成 `DeepSeek-V4-Pro-Official` 的重复项。
  const visibleCanonicalIds = new Set()
  for (const m of models) {
    const lower = String(m.id).toLowerCase()
    visibleCanonicalIds.add(lower)
    visibleCanonicalIds.add(lower.replace(/-official$/, ''))
  }

  const catalog = []
  for (const m of models) {
    catalog.push({ ...m, category: isAliasModel(m.id, m.name) ? 'alias' : 'public' })
  }
  if (allowed.length > 0) {
    const extras = []
    for (const [id, model] of byId) {
      if (allowedSet.has(id)) continue
      if (isAliasModel(id, model.name)) {
        extras.push({ ...model, category: 'alias' })
        continue
      }
      // 通道外且属于同家族更老版本/已知旧版 → legacy；其余正式变体按 public 展示。
      const category = isLegacyOutsideModel(id, { familyMax, visibleCanonicalIds }) ? 'legacy' : 'public'
      extras.push({ ...model, category })
    }
    disambiguateNames(extras)
    catalog.push(...extras)
  }

  return {
    models: models.length > 0 ? models : FALLBACK_MODELS,
    catalog: catalog.length > 0 ? catalog : FALLBACK_MODELS.map((m) => ({ ...m, category: 'alias' })),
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

async function fetchEndpoints({ base, paths, realm, auth, fetchImpl }) {
  let data
  let lastError = null
  let sawUnauthorized = false
  for (const path of paths) {
    try {
      const response = await fetchImpl(`${base}${path}`, {
        headers: chatHeaders(realm, auth, newConversationIds(), { Accept: 'application/json' }),
      })
      if (response.status === 401) {
        sawUnauthorized = true
        lastError = new Error('HTTP 401（登录态已过期，请续期或重新登录）')
        continue
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      data = unwrapEnvelope(await response.json().catch(() => undefined)) ?? {}
      if (Array.isArray(data.models) && data.models.length > 0) {
        return { data, lastError: null, sawUnauthorized: false }
      }
      data = undefined
      lastError = new Error('目录返回为空')
    } catch (err) {
      lastError = err
    }
  }
  return { data, lastError, sawUnauthorized }
}

async function loadModelsReport({ realm, auth, force = false, onUnauthorized, fetchImpl = fetch }) {
  if (typeof auth?.accessToken !== 'string' || !auth.accessToken) {
    // 经典踩坑：把 WorkBuddyAuth 实例直接传进来，auth.accessToken 是方法，
    // 模板字符串会把它 toString 成方法源码，fetch 报晦涩的 ByteString 错。
    throw new Error('fetchModels 的 auth 必须是含 accessToken 字符串的纯对象（如 { ...auth.state, accessToken }）')
  }
  const key = `${realm}:${auth.uid ?? ''}`
  const hit = cache.get(key)
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { models: hit.models, catalog: hit.catalog ?? hit.models, fromFallback: false, error: null }
  }

  const base = realmConfig(realm).chatBase
  const paths = ENDPOINTS[realm] ?? ENDPOINTS.cn
  let activeAuth = auth
  let attempt = await fetchEndpoints({ base, paths, realm, auth: activeAuth, fetchImpl })

  // 若 401 且调用方提供了令牌刷新回调，刷新一次再重试（避免拿着刚失效的令牌掉回 FALLBACK）。
  if (!attempt.data && attempt.sawUnauthorized && typeof onUnauthorized === 'function') {
    try {
      const nextToken = await onUnauthorized()
      if (typeof nextToken === 'string' && nextToken && nextToken !== activeAuth.accessToken) {
        activeAuth = { ...activeAuth, accessToken: nextToken }
        attempt = await fetchEndpoints({ base, paths, realm, auth: activeAuth, fetchImpl })
      }
    } catch (err) {
      attempt.lastError = err
    }
  }

  if (!attempt.data) {
    // 上游完全不可用：退到兜底目录（不缓存失败结果，恢复后下次会重拉），
    // 至少让模型选择器不空、插件能起来。
    return {
      models: FALLBACK_MODELS,
      catalog: FALLBACK_MODELS.map((m) => ({ ...m, category: 'alias' })),
      fromFallback: true,
      error: attempt.lastError ? String(attempt.lastError?.message ?? attempt.lastError) : '上游目录不可用',
    }
  }

  const report = inspectModelsData(attempt.data)
  cache.set(key, { at: Date.now(), models: report.models, catalog: report.catalog })
  return { ...report, fromFallback: false, error: null }
}

/**
 * 拉一次模型目录。
 * @param {object} options
 * @param {string} options.realm - cn | global
 * @param {{accessToken: string, uid?: string, enterpriseId?: string, domain?: string}} options.auth
 * @param {boolean} [options.force] - 跳过缓存
 * @param {Function} [options.onUnauthorized] - 遇到 401 时刷新 accessToken 的回调
 * @param {Function} [options.fetchImpl] - 可选 fetch 注入（单测用）
 */
export async function fetchModels({ realm, auth, force = false, onUnauthorized, fetchImpl = fetch }) {
  const { models } = await loadModelsReport({ realm, auth, force, onUnauthorized, fetchImpl })
  return models
}

/** 拉一次完整报告（含是否退到兜底目录及真实错误）。 */
export async function fetchCatalogReport({ realm, auth, force = false, onUnauthorized, fetchImpl = fetch }) {
  return loadModelsReport({ realm, auth, force, onUnauthorized, fetchImpl })
}

export function clearModelCache(realm) {
  if (!realm) {
    cache.clear()
    return
  }
  const prefix = `${realm}:`
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key)
  }
}
