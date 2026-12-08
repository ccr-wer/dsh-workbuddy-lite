/**
 * 每轮上游额度消耗：把「余额快照」折成「这一轮消耗了多少」。
 *
 * 背景：上游只给「当前剩余额度」，没有「账单流水」。所以一轮的消耗只能用
 * **相邻两次快照的差值**近似 —— 每轮结束时采一次样，两次采样之间就是这一轮。
 * 计费有秒级延迟、余额也会因为签到 / 周期重置而回升，所以：
 *   - 差值只取「减少」，回升记 0 并标 refilled，绝不报负数消耗；
 *   - 采样有 TTL（默认 5 秒），连续快问快答时复用上一次快照并标 stale，
 *     此时不给 delta —— 宁可少说，也不把两轮的消耗算到同一轮头上。
 *
 * 查不到的平台一律返回 unavailable，不编造数字。
 *
 * @module dsh-workbuddy/turn-cost
 */

/** 任意值 → 有限数字；不合法返回 null（好区分「是 0」和「没有」）。 */
const num = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** 按点路径取值（支持 `balance_summary.0.total_balance` 这种数组下标）。 */
const at = (root, path) => path.split('.').reduce((node, key) => (node == null ? undefined : node[key]), root)

/** 一组候选路径里第一个能解析成数字的值。 */
const first = (root, paths) => {
  for (const path of paths) {
    const n = num(at(root, path))
    if (n !== null) return n
  }
  return null
}

/**
 * WorkBuddy 积分余额 → 归一额度。
 * `leftTotal` 是 credits.left + 资源包余量（parseSummary 已经算好）。
 */
export function quotaFromWorkbuddy(balance) {
  if (!balance || typeof balance !== 'object') return null
  const left = num(balance.leftTotal) ?? num(balance.credits?.left)
  if (left === null) return null
  return { unit: '积分', remaining: left }
}

/**
 * Qoder `/me/usage` → 套餐 + 加赠 + 资源包剩余合计。
 * 套餐额度可能是 0 而资源包还有，所以要三项相加，否则会误报「已用完」。
 */
export function quotaFromQoder(raw) {
  if (!raw || typeof raw !== 'object') return null
  const keys = ['plan', 'addOn', 'orgResourcePackage']
  const present = keys.filter((key) => raw[key] && typeof raw[key] === 'object')
  if (present.length === 0) return null
  const remaining = present.reduce((sum, key) => sum + (num(raw[key].remaining) ?? 0), 0)
  return { unit: '额度', remaining }
}

/**
 * TRAE 额度 → 归一额度。
 * 能拿到绝对余额就报绝对余额；只有百分比时报百分比（unit 为 '%'）。
 */
export function quotaFromTrae(raw) {
  if (!raw || typeof raw !== 'object') return null
  const balance = first(raw, [
    'total_balance', 'data.total_balance', 'balance_summary.0.total_balance',
    'data.balance', 'data.credit', 'data.points', 'balance', 'credit', 'points',
  ])
  if (balance !== null) return { unit: '积分', remaining: balance }
  const percent = first(raw, ['data.percent', 'percent', 'data.remainPercent', 'remainPercent'])
  if (percent !== null) return { unit: '%', remaining: percent }
  return null
}

/** Claude 订阅 usage → 剩余百分比（官方给的是「已用百分比」）。 */
export function quotaFromClaude(body) {
  const used = body?.five_hour?.utilization
  if (typeof used !== 'number' || !Number.isFinite(used)) return null
  return { unit: '%', remaining: Math.max(0, 100 - used * 100) }
}

/**
 * 两次快照的差。
 * @param {{unit: string, remaining: number}|undefined} previous - 上一次快照
 * @param {{unit: string, remaining: number}} next - 这一次快照
 * @returns {{delta: number|null, refilled: boolean}} delta 为 null 表示无法比较
 */
export function diffRemaining(previous, next) {
  if (!previous || !next) return { delta: null, refilled: false }
  if (previous.unit !== next.unit) return { delta: null, refilled: false }
  const raw = previous.remaining - next.remaining
  if (!Number.isFinite(raw)) return { delta: null, refilled: false }
  // 余额回升（签到 / 周期重置 / 换号）：不报负消耗。
  if (raw < 0) return { delta: 0, refilled: true }
  return { delta: raw, refilled: false }
}

/**
 * 额度采样器：按 provider 缓存上一次快照，并给出与本次的差值。
 *
 * @param {object} options
 * @param {(provider: string) => Promise<{unit: string, remaining: number}|null>} options.probe
 *   查一次真实余额；查不到返回 null（不抛）。
 * @param {() => number} [options.now] - 时钟，测试注入。
 * @param {number} [options.ttlMs] - 快照复用窗口，默认 5000ms。
 */
export function createQuotaTracker({ probe, now = Date.now, ttlMs = 5000 } = {}) {
  /** @type {Map<string, {unit: string, remaining: number, at: number}>} */
  const samples = new Map()
  /** @type {Map<string, Promise<object>>} 同一 provider 的并发请求合并成一次查询。 */
  const inflight = new Map()

  const cachedAnswer = (sample) => ({
    ok: true,
    unit: sample.unit,
    remaining: sample.remaining,
    delta: null,
    at: sample.at,
    stale: true,
  })

  return {
    /**
     * 读一个 provider 的额度，顺带给出与上一次快照的差。
     * @param {string} provider
     */
    async read(provider) {
      const key = String(provider ?? '')
      if (!key || typeof probe !== 'function') return { ok: false, reason: 'unknown-provider' }

      const cached = samples.get(key)
      if (cached && now() - cached.at < ttlMs) return cachedAnswer(cached)
      if (inflight.has(key)) return inflight.get(key)

      const run = (async () => {
        let next = null
        try {
          next = await probe(key)
        } catch {
          next = null
        }
        if (!next || num(next.remaining) === null) {
          return cached ? cachedAnswer(cached) : { ok: false, reason: 'unavailable' }
        }
        const sample = { unit: String(next.unit ?? ''), remaining: num(next.remaining), at: now() }
        const { delta, refilled } = diffRemaining(cached, sample)
        samples.set(key, sample)
        return {
          ok: true,
          unit: sample.unit,
          remaining: sample.remaining,
          delta,
          at: sample.at,
          previousAt: cached?.at ?? null,
          refilled,
        }
      })().finally(() => { inflight.delete(key) })

      inflight.set(key, run)
      return run
    },
    /** 清空快照（换号 / 退出登录后调用，避免拿着旧账号的余额算差）。 */
    reset() { samples.clear() },
  }
}
