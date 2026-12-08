/**
 * Claude 套餐与模型目录：让插件按「账号真实能用的模型」列模型，而不是按固定型号猜。
 *
 * 背景：Claude 各档套餐能用的模型不一样（Pro 有 Opus，Max 才有 Fable）。插件以前
 * 写死一份型号清单，账号档位与清单不匹配时，选择器里会出现用不了的型号。
 *
 * 这里的做法：
 *   1. 问上游 `GET /v1/models` —— 账号能用哪些模型，上游最清楚，它只会返回
 *      这个账号够得着的那些。这是唯一权威来源，不做任何猜测。
 *   2. 拿目录里的已知型号和返回结果对齐：返回了 = 可用；没返回且档位高于当前套餐
 *      = 锁定（UI 上显示「升级」，跟官方客户端一致，不让人误选）。
 *   3. `/v1/models` 拉不到（老账号、网络、协议变动）才退回内置目录，并把锁定标记
 *      全部去掉 —— 宁可多列几个，也不要凭猜测禁用人家能用的型号。
 *
 * 安全：只读，不写任何凭据；token 只在内存里用。
 *
 * @module dsh-workbuddy/claude-models
 */

const ANTHROPIC_API = 'https://api.anthropic.com'
const MODELS_URL = `${ANTHROPIC_API}/v1/models?limit=100`

/** Claude Code 的 OAuth 令牌必须带这个 beta 头，否则 /v1/models 也认不出账号。 */
const OAUTH_HEADERS = {
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'oauth-2025-04-20',
  accept: 'application/json',
}

/** 套餐档位：数字越大越高，用来判断某型号当前套餐够不够。 */
export const PLAN_RANK = { free: 0, pro: 1, max: 2 }

const PLAN_LABEL = { free: 'Free', pro: 'Pro', max: 'Max' }

/**
 * 内置目录（按官方客户端的展示顺序：基础型号在前，高档位在后）。
 * `tier` 是「这个型号至少要什么套餐」，不是「这个账号是什么套餐」。
 */
export const CLAUDE_CATALOG = [
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', tier: 'free', description: '处理简单任务效率最高' },
  { id: 'claude-sonnet-5', name: 'Sonnet 5', tier: 'free', description: '日常对话与代码' },
  { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', tier: 'free', description: '上一代主力型号' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5', tier: 'free', description: '快速解答的最佳选择' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5', tier: 'pro', description: '适用于复杂工作与日常任务' },
  { id: 'claude-opus-4-8', name: 'Opus 4.8', tier: 'pro', description: '上一代 Opus' },
  { id: 'claude-opus-4-7', name: 'Opus 4.7', tier: 'pro', description: '上一代 Opus' },
  { id: 'claude-opus-4-6', name: 'Opus 4.6', tier: 'pro', description: '上一代 Opus' },
  { id: 'claude-fable-5-2', name: 'Fable 5.2', tier: 'max', description: '应对您最艰巨的挑战' },
  { id: 'claude-fable-5', name: 'Fable 5', tier: 'max', description: '超长任务与深度推理' },
]

/** `subscriptionType` 之类的原始值 → 内部档位。认不出返回 null（不瞎猜）。 */
export function normalizePlan(value) {
  const text = String(value ?? '').toLowerCase()
  if (!text) return null
  if (/free|basic|trial/.test(text)) return 'free'
  if (/max|ultra/.test(text)) return 'max'
  if (/pro|plus|team|enterprise|business|standard/.test(text)) return 'pro'
  return null
}

export function planLabelOf(plan) {
  return PLAN_LABEL[plan] ?? null
}

/** 型号 → 所属档位。目录里有就用目录，没有就按名字判断（Fable 最贵、Opus 次之）。 */
export function tierOf(modelId) {
  const id = String(modelId ?? '').toLowerCase()
  const known = CLAUDE_CATALOG.find((m) => sameModel(id, m.id))
  if (known) return known.tier
  if (/fable/.test(id)) return 'max'
  if (/opus/.test(id)) return 'pro'
  return 'free'
}

/** `claude-opus-4-8-20260101` → `Opus 4.8`。目录里没有的型号靠它起个能读的名字。 */
export function prettyClaudeName(modelId) {
  const id = String(modelId ?? '')
  const known = CLAUDE_CATALOG.find((m) => sameModel(id, m.id))
  if (known) return known.name
  const raw = id.replace(/^claude-/, '').replace(/-\d{8}$/, '')
  const [family, ...rest] = raw.split('-').filter(Boolean)
  if (!family) return id || 'Claude'
  const version = rest.join('.')
  const name = family.charAt(0).toUpperCase() + family.slice(1)
  return version ? `${name} ${version}` : name
}

/**
 * 上游返回的 id 可能带日期快照后缀（`claude-sonnet-5-5-20260101`），判断「是不是
 * 同一个型号」时只认「去掉 8 位日期后相等」。
 *
 * 不能用前缀匹配：`claude-sonnet-5-5` 会误判成 `claude-sonnet-5` 的同一型号，
 * 结果 5.5 被记到 5 名下、5.5 自己反倒变成「目录外型号」。
 */
function sameModel(a, b) {
  if (!a || !b) return false
  const strip = (id) => String(id).replace(/-\d{8}$/, '')
  return strip(a) === strip(b)
}

/**
 * 问上游要这个账号能用的模型。
 * @returns {Promise<Array<{id: string, name: string}>>}
 */
export async function fetchClaudeModels({ accessToken, fetchImpl = fetch, signal, timeoutMs = 8000 } = {}) {
  if (!accessToken) throw new Error('没有可用的 Claude 令牌')
  const controller = new AbortController()
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null
  const onAbort = () => controller.abort()
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    const response = await fetchImpl(MODELS_URL, {
      method: 'GET',
      headers: { ...OAUTH_HEADERS, authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      const error = new Error(`模型目录 HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}`)
      error.status = response.status
      throw error
    }
    const body = await response.json().catch(() => null)
    const data = Array.isArray(body?.data) ? body.data : []
    return data
      .filter((entry) => typeof entry?.id === 'string' && entry.id)
      .map((entry) => ({ id: entry.id, name: entry.display_name || prettyClaudeName(entry.id) }))
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

/**
 * 目录拉不到时的清单：认得出套餐就按档位筛，认不出就把整份目录放出来。
 * 认不出档位时宁可多列（用户真选了会被上游拒，届时再就地锁掉），也不要凭猜测禁用。
 */
function catalogFallback(plan) {
  const rank = PLAN_RANK[plan] ?? null
  return CLAUDE_CATALOG
    .filter((m) => rank === null || PLAN_RANK[m.tier] <= rank)
    .map((m) => ({ ...m, available: true, locked: false }))
}

/**
 * 把「上游返回的型号」和「内置目录」对齐成一份展示清单。
 *
 * 可用型号优先用目录里的短 id（`claude-sonnet-5-5` 这种别名上游长期支持），
 * 这样模型选择器里不会出现一串带日期后缀的长 id。
 */
function mergeCatalog(listed, plan) {
  const rank = PLAN_RANK[plan] ?? null
  // 同一个型号上游会同时返回多个日期快照，按「去掉日期」归并，避免选择器里出现
  // 四五条一模一样的 Sonnet 4.6。
  const byBase = new Map()
  for (const entry of listed) {
    const base = String(entry.id).replace(/-\d{8}$/, '')
    if (!byBase.has(base)) byBase.set(base, entry)
  }

  const available = []
  const locked = []

  for (const entry of CLAUDE_CATALOG) {
    if (byBase.has(entry.id)) {
      byBase.delete(entry.id)
      available.push({ ...entry, available: true, locked: false })
      continue
    }
    // 没返回：只有「确认套餐低于型号要求」时才标记锁定，其余情况（下线等）
    // 直接不展示，免得误导成「充钱就能用」。
    if (rank !== null && PLAN_RANK[entry.tier] > rank) {
      locked.push({ ...entry, available: false, locked: true })
    }
  }

  // 目录外的新型号：用上游返回的原始 id（最保险，别名不一定存在），并排在可用列表最前。
  const unlisted = []
  for (const [base, entry] of byBase) {
    const name = entry.name || prettyClaudeName(base)
    unlisted.push({
      id: entry.id,
      name,
      tier: tierOf(base),
      available: true,
      locked: false,
    })
  }

  return [...unlisted, ...available, ...locked]
}

/**
 * 探测一个 Claude 账号：能用的模型 + 套餐档位。
 *
 * @param {{accessToken?: string, plan?: string|null}} credentials
 * @returns {Promise<{
 *   plan: string|null, planLabel: string|null, models: Array<object>,
 *   source: 'api'|'catalog', error: string|null
 * }>}
 */
export async function probeClaudeAccount(credentials, { fetchImpl = fetch, signal, timeoutMs = 8000 } = {}) {
  const declared = normalizePlan(credentials?.plan)
  let listed = null
  let error = null
  try {
    listed = await fetchClaudeModels({ accessToken: credentials?.accessToken, fetchImpl, signal, timeoutMs })
  } catch (e) {
    error = String(e?.message ?? e)
  }

  if (!listed || listed.length === 0) {
    return {
      plan: declared,
      planLabel: planLabelOf(declared),
      models: catalogFallback(declared),
      source: 'catalog',
      error: error ?? (listed ? '上游没有返回任何模型' : null),
    }
  }

  // 套餐以「上游到底给了哪些型号」为准：给了 Fable 就是 Max，给了 Opus 至少 Pro。
  const topTier = listed.reduce((acc, m) => {
    const tier = tierOf(m.id)
    return PLAN_RANK[tier] > PLAN_RANK[acc] ? tier : acc
  }, 'free')
  const plan = PLAN_RANK[topTier] > PLAN_RANK[declared ?? 'free'] ? topTier : declared ?? topTier

  return {
    plan,
    planLabel: planLabelOf(plan),
    models: mergeCatalog(listed, plan),
    source: 'api',
    error: null,
  }
}

/** 该账号当前真正可选的模型（锁定/未返回的不算）。 */
export function usableModels(modelList) {
  return (Array.isArray(modelList) ? modelList : []).filter((m) => m && m.id && !m.locked)
}

/**
 * 上游拒绝时，判断是不是「套餐不含这个型号」。
 * 403 且提到 plan / upgrade / access，或者 404 说 model not available（型号对本套餐
 * 不开放时上游两种都出现过），都归到这一类。
 */
export function isPlanRejection(status, detail) {
  const text = String(detail ?? '').toLowerCase()
  if (status === 429) return false
  if (!/plan|subscription|upgrade|not available|does not have access|permission|entitle/.test(text)) return false
  return status === 400 || status === 403 || status === 404
}
