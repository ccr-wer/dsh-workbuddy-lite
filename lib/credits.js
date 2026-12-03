/**
 * WorkBuddy 积分体系：余额查询、每日领取、续期。
 *
 * 协议来自社区插件 @magpie-community/opencode-workbuddy-auth（MIT）的实测记录，
 * 独立重写、未复制其代码。要点：
 *   - 计费接口走 chatBase（国内 copilot.tencent.com / 国际 www.workbuddy.ai），
 *     不带 /v2 前缀（聊天接口才带）；
 *   - 请求头要带 X-User-Id / X-Domain / X-Product=SaaS / X-IDE-Type=WorkBuddy，
 *     企业账号还要带 X-Enterprise-Id / X-Tenant-Id（否则按个人账号答）；
 *   - 余额：POST /billing/meter/get-user-resource-summary
 *     解析 CreditGroups（Kind=plan_base 是套餐内，其余是加赠）与
 *     Packages（CycleTotalCapacity 有值为额度包，CycleRemainCapacity 为资源包余量）；
 *   - 每日领取：POST /v2/billing/meter/checkin-activity-status 看今天是否可领，
 *     再 POST /v2/billing/meter/daily-checkin 领取（code 1001=今日已领，1002=不符合条件）；
 *   - 续期：走 auth.refresh()（/v2/plugin/auth/token/refresh，轮换写回）。
 *
 * @module dsh-workbuddy/credits
 */
import { CLIENT_VERSION, realmConfig } from './upstream.js'

/** 计费接口通用超时。 */
const TIMEOUT_MS = 20_000

const capacity = (v) => {
  if (v == null || v === '') return 0
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 展示用数字：整数原样，小数去尾零。 */
export const compact = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, ''))

/** 计费请求头：模仿官方客户端的计费面板请求。 */
function meterHeaders(realm, account) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `WorkBuddy/${CLIENT_VERSION}`,
    Authorization: `Bearer ${account.accessToken ?? ''}`,
    'X-User-Id': account.uid ?? '',
    'X-Domain': account.domain || new URL(realmConfig(realm).chatBase).host,
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
  }
  const enterpriseId = typeof account.enterpriseId === 'string' ? account.enterpriseId.trim() : ''
  if (enterpriseId) {
    headers['X-Enterprise-Id'] = enterpriseId
    headers['X-Tenant-Id'] = enterpriseId
  }
  return headers
}

/**
 * 调计费接口。计费信封与聊天接口同形：{ code, msg, data }。
 * code 非 0 也算业务错误，带着 code 抛（签到流程靠 code 分支）。
 */
async function meter(base, headers, path, body = {}, fetchImpl = fetch) {
  const res = await fetchImpl(`${base}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const raw = await res.text()
  let env = {}
  try {
    env = JSON.parse(raw) ?? {}
  } catch {
    if (res.ok) throw Object.assign(new Error(`计费接口返回不可解析：${raw.trim().slice(0, 120) || '(空)'}`), { unreadable: true })
    throw Object.assign(new Error(`WorkBuddy 计费接口 HTTP ${res.status}`), { status: res.status })
  }
  const code = Number.parseInt(env.code, 10) || 0
  if (!res.ok || code) {
    throw Object.assign(new Error(env.msg || `HTTP ${res.status}${code ? ` (code ${code})` : ''}`), { status: res.status, code })
  }
  return env.data ?? null
}

/**
 * 解析余额 summary：{ plan, credits: {used,total,left}, extra: {...}, prepaid: {left,count} }。
 * plan_base 是套餐内积分，其余 Kind 是加赠；Packages 无总额的按资源包余量（prepaid）算。
 */
export function parseSummary(sum) {
  const kinds = { plan: { total: 0, used: 0 }, extra: { total: 0, used: 0 }, prepaidLeft: 0, prepaidCount: 0 }
  const hasTotal = (p) => p?.CycleTotalCapacity != null && p.CycleTotalCapacity !== ''
  for (const g of Array.isArray(sum?.CreditGroups) ? sum.CreditGroups : []) {
    if (!hasTotal(g)) continue
    const bucket = g?.Kind === 'plan_base' ? kinds.plan : kinds.extra
    bucket.total += capacity(g.CycleTotalCapacity)
    bucket.used += capacity(g?.CycleUsedCapacity)
  }
  const groupsSeen = (Array.isArray(sum?.CreditGroups) ? sum.CreditGroups : []).some(hasTotal)
  for (const p of Array.isArray(sum?.Packages) ? sum.Packages : []) {
    if (hasTotal(p)) {
      if (!groupsSeen) {
        const bucket = kinds.plan.total + kinds.extra.total === 0 ? kinds.plan : kinds.extra
        bucket.total += capacity(p.CycleTotalCapacity)
        bucket.used += capacity(p?.CycleUsedCapacity)
      }
    } else if (p?.CycleRemainCapacity != null && p.CycleRemainCapacity !== '') {
      kinds.prepaidLeft += capacity(p.CycleRemainCapacity)
      kinds.prepaidCount++
    }
  }
  const total = kinds.plan.total + kinds.extra.total
  const used = kinds.plan.used + kinds.extra.used
  const out = {
    plan: sum?.IsPaidUser ? 'Pro' : 'Free',
    credits: { used, total, left: Math.max(0, total - used) },
    extra: { used: kinds.extra.used, total: kinds.extra.total },
    prepaid: { left: kinds.prepaidLeft, count: kinds.prepaidCount },
  }
  if (out.prepaid.left > 0 && (total === 0 || out.credits.left > 0)) {
    out.display = `${compact(out.credits.left)} + ${compact(out.prepaid.left)}`
    out.leftTotal = out.credits.left + out.prepaid.left
  } else {
    out.display = compact(out.credits.left)
    out.leftTotal = out.credits.left
  }
  return out
}

/**
 * 查一个账号的余额。auth 提供 accessToken()（必要时先刷新）与 state（含 uid/domain 等）。
 * 返回 parseSummary 的结果；未登录抛错。
 */
export async function balanceOf(auth, fetchImpl = fetch) {
  if (!auth.loggedIn) throw new Error('还没有登录 WorkBuddy，先点「登录」完成一次授权')
  const realm = auth.state.realm ?? auth.realm
  const access = await auth.accessToken()
  const base = realmConfig(realm).chatBase
  const sum = await meter(base, meterHeaders(realm, { ...auth.state, accessToken: access }), '/billing/meter/get-user-resource-summary', {}, fetchImpl)
  return parseSummary(sum)
}

/**
 * 每日领取。outcome：
 *   claimed  领到了，带 credit（领到的积分）与 streak（连续天数，可能有）
 *   done     今天已经领过（带今天实际到账的 credit，如果有说）
 *   inactive 没有可参加的签到活动
 *   ineligible 不符合领取条件（带原因）
 */
export async function claimDaily(auth, { fetchImpl = fetch } = {}) {
  if (!auth.loggedIn) throw new Error('还没有登录 WorkBuddy，先点「登录」完成一次授权')
  const realm = auth.state.realm ?? auth.realm
  const access = await auth.accessToken()
  const base = realmConfig(realm).chatBase
  const headers = meterHeaders(realm, { ...auth.state, accessToken: access })
  try {
    const status = await meter(base, headers, '/v2/billing/meter/checkin-activity-status', {}, fetchImpl)
    if (!status?.active) return { outcome: 'inactive' }
    if (status.today_checked_in ?? status.todayCheckedIn) {
      const credit = Number(status.today_credit ?? status.daily_credit)
      return { outcome: 'done', ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}) }
    }
  } catch (e) {
    // 活动状态接口 1001 也算「已领过」；拿不到状态就照领取接口的结果说话
    if (e?.code === 1001) return { outcome: 'done' }
    if (e?.status === undefined && e?.code === undefined) throw e
  }
  try {
    const got = await meter(base, headers, '/v2/billing/meter/daily-checkin', {}, fetchImpl)
    const credit = Number(got?.credit)
    const streak = Number(got?.streak_days)
    return {
      outcome: 'claimed',
      ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}),
      ...(Number.isFinite(streak) && streak > 0 ? { streak } : {}),
      ...(got?.message ? { message: String(got.message) } : {}),
    }
  } catch (e) {
    if (e?.code === 1001) return { outcome: 'done' }
    if (e?.code === 1002) return { outcome: 'ineligible', message: e.message }
    if (e?.code === 1003) return { outcome: 'inactive', message: e.message }
    throw e
  }
}

/** 续期：强制刷新一次令牌（轮换写回）。 */
export async function renewAuth(auth) {
  if (!auth.loggedIn) throw new Error('还没有登录 WorkBuddy，先点「登录」完成一次授权')
  await auth.refresh()
  return auth.summary()
}
