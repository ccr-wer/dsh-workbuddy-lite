/**
 * 模型倍率 → DSH 模型选择器 badge。
 *
 * 上游的倍率口径各不相同：
 *   - WorkBuddy 目录：`credits: "x4.34"` / `"x0.29 credits"`（0 = 免费）
 *   - Qoder 目录：`price_factor: 1.33`（数字，0 = 免费）
 * 这里统一解析成 number，再由 modelBadge() 生成 DSH 的 LlmModelBadge
 * （模型名旁的小标签，跟随模型目录一起刷新，不额外发请求）。
 *
 * @module dsh-workbuddy/model-badge
 */

/** 上游倍率 → number；无法识别返回 undefined。0 是合法值（免费）。 */
export function parseMultiplier(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : undefined
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (!text) return undefined
  const match = /x\s*([0-9]+(?:\.[0-9]+)?)/i.exec(text) ?? /^([0-9]+(?:\.[0-9]+)?)/.exec(text)
  if (!match) return undefined
  const n = Number(match[1])
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/** 去掉尾零：4.34 → '4.34'，1 → '1'，0.07 → '0.07'。 */
export function formatMultiplier(multiplier) {
  const n = Number(multiplier)
  if (!Number.isFinite(n) || n < 0) return ''
  return String(Number(n.toFixed(4)))
}

/**
 * 倍率 → DSH LlmModelBadge（选择器在模型名旁显示的短标签）。
 * 免费（0）用 success 色调；其余 neutral，不把「贵」渲染成警告色。
 *
 * 注意「0 倍率」有两种：真免费，以及限时免费活动（每日赠送免费额度、
 * 超出后按付费倍率扣积分）。后者带 promotion 标记，显示「限免」而不是
 * 「免费」，避免被当成永久免费。
 */
export function modelBadge(multiplier, promotion) {
  const n = parseMultiplier(multiplier)
  if (n === undefined) return undefined
  if (n === 0) {
    if (promotion) return { text: { en: 'Free now', zh: '限免' }, tone: 'success' }
    return { text: { en: 'Free', zh: '免费' }, tone: 'success' }
  }
  return { text: `${formatMultiplier(n)}x`, tone: 'neutral' }
}
