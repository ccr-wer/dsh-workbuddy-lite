/**
 * 各 Agent 动态额度聚合（精简版）。
 *
 * 只做「有公开/已验证接口」的平台，查不到就如实标注 unavailable + 原因，绝不伪造数字。
 * 当前能查真实余额的：
 *   - Claude：api.anthropic.com/api/oauth/usage（five_hour / seven_day / extra_usage）
 *     凭据优先读官方 CLI 的 ~/.claude/.credentials.json，其次读插件订阅账号
 *     （设置页一键登录导入的 Claude 账号也能查）。
 * 明确查不到的（如实说明）：
 *   - WorkBuddy：官方无余额查询端点
 *   - Codex / Gemini：官方无对外订阅 usage API
 *
 * 安全：token 只从本机凭据读，内存用，绝不进返回值 / 日志。
 *
 * @module dsh-workbuddy/usage
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { normalizeCredential } from './subscriptions.js'
import { readSubscriptions } from './subscription-store.js'

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

function safeFetch(url, init, timeoutMs = 12000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return fetch(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer))
}

/** Claude 订阅额度：5 小时 / 7 天窗口 + 超额用量。 */
async function claudeUsage(home, fetchImpl) {
  let credential = null
  // 官方 CLI 凭据优先（支持 home 注入做测试隔离），其次读插件导入的订阅账号。
  const nativeFile = join(home ?? homedir(), '.claude', '.credentials.json')
  try {
    if (existsSync(nativeFile)) {
      credential = normalizeCredential('claude', JSON.parse(readFileSync(nativeFile, 'utf8')))
    }
  } catch { /* 文件损坏就当没有，落到订阅账号 */ }
  if (!credential) {
    const imported = readSubscriptions(home).find((a) => a.provider === 'claude' && a.credentials?.accessToken)
    if (imported) credential = imported.credentials
  }
  if (!credential) {
    return { id: 'claude', label: 'Claude 订阅', status: 'not_logged_in', reason: '未登录：设置页点「一键登录」，或运行 claude login' }
  }
  const doFetch = fetchImpl ?? safeFetch
  try {
    const res = await doFetch(CLAUDE_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json',
      },
    })
    if (!res.ok) {
      return { id: 'claude', label: 'Claude 订阅', status: 'error', reason: `官方接口 HTTP ${res.status}${res.status === 401 ? '（令牌过期，重新登录一次）' : ''}` }
    }
    const body = await res.json()
    const pct = (v) => (typeof v?.utilization === 'number' ? Math.round(v.utilization * 100) : null)
    const items = []
    if (pct(body.five_hour) !== null) items.push({ label: '5 小时窗口', value: pct(body.five_hour), unit: '%', kind: 'used', resetsAt: body.five_hour?.resets_at ?? null })
    if (pct(body.seven_day) !== null) items.push({ label: '7 天额度', value: pct(body.seven_day), unit: '%', kind: 'used', resetsAt: body.seven_day?.resets_at ?? null })
    if (body.extra_usage?.is_enabled && typeof body.extra_usage.utilization === 'number') {
      items.push({ label: '超额用量', value: Math.round(body.extra_usage.utilization * 100), unit: '%', kind: 'used' })
    }
    return {
      id: 'claude',
      label: 'Claude 订阅',
      status: items.length ? 'ok' : 'error',
      account: credential.plan ?? '',
      items,
      note: '数值是「已用百分比」，越低越充裕',
      updatedAt: Date.now(),
    }
  } catch (error) {
    return { id: 'claude', label: 'Claude 订阅', status: 'error', reason: String(error?.message ?? error).slice(0, 200) }
  }
}

/** 无法查询的平台：如实标注，不伪造。 */
function unavailable(id, label, reason) {
  return { id, label, status: 'unavailable', reason }
}

const UNAVAILABLE = [
  // WorkBuddy 的积分已由 lib/credits.js 真实查询，在设置页顶部的平台卡片里展示
  // （余额 / 一键领取 / 续期）；这里不再重复列一条「无公开接口」。
  unavailable('codex', 'Codex / ChatGPT', 'ChatGPT 与 Codex 共享额度，但官方无对外 usage API'),
  unavailable('gemini', 'Gemini', 'Google 未开放订阅额度的查询接口'),
]

/**
 * Claude 订阅剩余百分比（给「每轮额度消耗」用）。
 * 官方接口给的是「已用百分比」，这里换算成剩余；查不到返回 null。
 */
export async function claudeRemaining({ home, fetchImpl } = {}) {
  const out = await claudeUsage(home, fetchImpl)
  const item = Array.isArray(out?.items)
    ? out.items.find((entry) => entry?.kind === 'used' && entry.unit === '%' && Number.isFinite(entry.value))
    : null
  if (!item) return null
  return { unit: '%', remaining: Math.max(0, 100 - item.value) }
}

/** 聚合所有平台。每项独立 try，任何一家失败不影响其它。 */
export async function collectUsage({ home, fetchImpl } = {}) {
  const results = await Promise.all([
    claudeUsage(home, fetchImpl).catch((e) => ({ id: 'claude', label: 'Claude 订阅', status: 'error', reason: String(e?.message ?? e) })),
  ])
  const available = results.filter((r) => r.status === 'ok')
  return {
    ok: true,
    availableCount: available.length,
    providers: [...results, ...UNAVAILABLE],
    updatedAt: Date.now(),
  }
}
