/**
 * 模型分类去噪：区分「正式可用」「历史旧版/兼容」「路由别名」。
 *
 * 解决的问题：
 *   上游全量模型列表（WorkBuddy data.models、TRAE is_invisible_to_user）里混杂了大量
 *   「早已公开发布的老版本」（如 glm-5.0、glm-4.7、kimi-k2.5）以及「模式/路由别名」
 *   （如 auto、fast-model、balanced-model、deep-model、default）。这里基于同家族版本号
 *   比对与规范名去重，把老版本和别名从正式型号里拆开，避免设置页把一堆兼容项混在一起。
 *
 * @module dsh-workbuddy/model-classify
 */

const ALIAS_IDS = new Set([
  'auto',
  'default',
  'fast-model',
  'balanced-model',
  'deep-model',
  'max-model',
  'quick-answer',
  'ultimate',
  'efficient',
])

const ALIAS_SUFFIX_RE = /(?:^|[-_])(auto|ultimate|efficient|performance)$/i

/** 是否为路由/模式别名（而非具体底层模型）。 */
export function isAliasModel(id, name = '') {
  const lower = String(id ?? '').trim().toLowerCase()
  if (!lower) return false
  if (ALIAS_IDS.has(lower)) return true
  if (/^(qbot|quest|qwork|experts)-/.test(lower) && ALIAS_SUFFIX_RE.test(lower)) return true
  const n = String(name ?? '').trim().toLowerCase()
  if (['auto', 'default', 'ultimate', 'efficient', '快速', '均衡', '极致', 'max'].includes(n) && /^(auto|default|fast|balanced|deep|max|quick|ultimate|efficient)/.test(lower)) {
    return true
  }
  return false
}

function parseVer(str) {
  return String(str)
    .split(/[._-]/)
    .map((p) => Number(p))
    .filter((n) => Number.isFinite(n))
}

/**
 * 从模型 id 抽取「品牌家族 + 数字版本号」，用于同家族新旧版本比对。
 * 识别不出则返回 null（绝不瞎猜）。
 */
export function extractFamilyVersion(id) {
  const lower = String(id ?? '').trim().toLowerCase()
  if (!lower) return null

  let m
  if ((m = lower.match(/^glm-(\d+(?:\.\d+)?)/))) {
    return { family: 'glm', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^minimax-m(\d+(?:\.\d+)?)/))) {
    return { family: 'minimax', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^kimi-k(\d+(?:[._-]\d+|\.\d+)?)/))) {
    // kimi-k3-1 → [3, 1]，kimi-k2.5 → [2, 5]
    return { family: 'kimi', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^deepseek-v(\d+(?:[.-]\d+)?)/))) {
    return { family: 'deepseek', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^hy(\d+(?:\.\d+)?)/))) {
    return { family: 'hunyuan', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^hunyuan-(\d+(?:\.\d+)?)/))) {
    return { family: 'hunyuan', version: parseVer(m[1]) }
  }
  if (lower === 'hunyuan-chat') {
    return { family: 'hunyuan', version: [1, 0] }
  }
  if ((m = lower.match(/^qwen-?(\d+(?:\.\d+)?)/))) {
    return { family: 'qwen', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^doubao-seed-(\d+(?:\.\d+)?)/))) {
    return { family: 'doubao-seed', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^mimo-v(\d+(?:\.\d+)?)/))) {
    return { family: 'mimo', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^step-(\d+(?:\.\d+)?)/))) {
    return { family: 'step', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^gpt-(\d+(?:\.\d+)?)/))) {
    return { family: 'gpt', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^grok-(\d+(?:\.\d+)?)/))) {
    return { family: 'grok', version: parseVer(m[1]) }
  }
  if ((m = lower.match(/^gemini-(\d+(?:\.\d+)?)/))) {
    return { family: 'gemini', version: parseVer(m[1]) }
  }
  return null
}

export function compareVersion(a, b) {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x - y
  }
  return 0
}

/** 根据当前默认可见模型，算出每个家族的最高版本号。 */
export function buildFamilyMaxMap(ids) {
  const map = new Map()
  for (const id of ids) {
    const fv = extractFamilyVersion(id)
    if (!fv) continue
    const prev = map.get(fv.family)
    if (!prev || compareVersion(fv.version, prev) > 0) {
      map.set(fv.family, fv.version)
    }
  }
  return map
}

/** 已知市面上早已公开发布的老版本（即便没有同家族更新号也明确属于旧版）。 */
const KNOWN_LEGACY_IDS = new Set([
  'hunyuan-chat',
  'hunyuan-2.0-thinking',
  'deepseek-v3-2-volc',
  'deepseek-v3',
  'deepseek-r1',
])

/**
 * 判断一个「非默认通道 / 隐藏」的模型是否属于市面上已有的历史旧版：
 *   1. 同家族在默认通道里已有严格更高版本（如 glm-5.4 已在默认列表，glm-5.0/4.7/4.6 必是旧版）
 *   2. 或属于已知退场老型号
 *   3. 或其去掉 `-official` 后的规范名已有对应可见版本（如 DeepSeek-V4-Pro-Official 已可见，DeepSeek-V4-Pro 只是隐藏重复项）
 */
export function isLegacyOutsideModel(id, { familyMax, visibleCanonicalIds } = {}) {
  const lower = String(id ?? '').trim().toLowerCase()
  if (!lower) return false
  if (KNOWN_LEGACY_IDS.has(lower)) return true
  const canonical = lower.replace(/-official$/, '')
  if (visibleCanonicalIds) {
    if (visibleCanonicalIds.has(lower) || visibleCanonicalIds.has(canonical)) return true
    // 双向规范化：调用方给的是原始可见 id 时，也能认出 `-official` 的重复项。
    for (const visible of visibleCanonicalIds) {
      if (String(visible).replace(/-official$/, '') === canonical) return true
    }
  }
  const fv = extractFamilyVersion(lower)
  if (fv && familyMax?.has(fv.family)) {
    return compareVersion(fv.version, familyMax.get(fv.family)) < 0
  }
  return false
}
