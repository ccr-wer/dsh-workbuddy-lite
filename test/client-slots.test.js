/**
 * 浏览器端 bundle 的守卫测试。
 *
 * client.js 是「手写 ModuleLoader bundle」，没有构建步骤，也没有类型检查 ——
 * slot 名字打错、组件返回值形状不对，只会在真机点开界面时才暴露。所以这里用
 * 一个假 window / 假 require 把它加载起来，验两件事：
 *   1. 注册的是真实存在的 slot 名 + 唯一的 id；
 *   2. 回合结尾那一行的展示逻辑（模型 / token / 命中 / 额度）按口径出字。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

/** 把 client.js 当普通脚本执行，拿到它交给 ModuleLoader 的 factory。 */
function loadBundle() {
  let loaded = null
  const window = { __ModuleLoader__: { load: (spec) => { loaded = spec } } }
  // eslint-disable-next-line no-new-func -- 就是要在沙箱里跑这个 bundle
  new Function('window', source)(window)
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load')
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  return loaded.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
}

/** 假 ctx：只实现 client.js 真正用到的入口。 */
function fakeCtx() {
  const registrations = []
  const modelDirectories = {
    directoryFor: () => ({
      store: {
        getSnapshot: () => ({ current: { provider: 'workbuddy', model: 'DeepSeek-V3.2' } }),
        subscribe: () => () => {},
      },
    }),
  }
  const slots = {
    inject(name, fn) { return fn() },
    register(spec, Component) {
      registrations.push({ ...spec, Component })
      return () => {}
    },
  }
  return {
    registrations,
    effect(fn) { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
    locale: { register: () => () => {}, bind: () => (key) => key },
    inject(deps, fn) { fn({ slots, modelDirectories }) },
    slots,
  }
}

test('client bundle：注册设置页 + 回合结尾 + 输入栏胶囊三处，slot 名与 id 都不重复', () => {
  const mod = loadBundle()
  const ctx = fakeCtx()
  mod.apply(ctx)

  const names = ctx.registrations.map((r) => r.name)
  assert.ok(names.includes('settings.section'), '设置页入口不能丢')
  assert.ok(names.includes('conversation.chat.turnTail'), '回合结尾要挂在原生 turnTail 上')
  assert.ok(names.includes('conversation.input.left'), '输入栏胶囊要挂在 conversation.input.left 上')

  const tail = ctx.registrations.find((r) => r.name === 'conversation.chat.turnTail')
  assert.equal(tail.id, 'workbuddy-turn-cost', 'list slot 必须用固定 id 定址')
  assert.equal(typeof tail.Component, 'function')

  const pill = ctx.registrations.find((r) => r.name === 'conversation.input.left')
  assert.equal(pill.id, 'workbuddy-quota-pill', 'list slot 必须用固定 id 定址')
  assert.equal(typeof pill.Component, 'function')

  // list slot 靠 id 区分，id 重复会互相覆盖。
  const ids = ctx.registrations.map((r) => `${r.name}#${r.id}`)
  assert.equal(new Set(ids).size, ids.length, '注册 id 不能重复')
})

test('client bundle：只认我们接进来的 provider', () => {
  const { isOurProvider } = loadBundle().__test__
  for (const provider of ['workbuddy', 'workbuddy-global', 'trae-cn', 'trae-global', 'qoder-cn', 'qoder-global', 'sub:abc123']) {
    assert.equal(isOurProvider(provider), true, `${provider} 应该算我们的`)
  }
  for (const provider of ['deepseek', 'openai', 'anthropic', 'workbuddy-x', '', null, undefined]) {
    assert.equal(isOurProvider(provider), false, `${provider} 不该算我们的`)
  }
})

const t = (key, vars) => {
  const dict = { tcQuota: '额度', tcRemain: '余 {v}', tcHit: '命中 {p}%' }
  let text = dict[key] ?? key
  for (const [name, value] of Object.entries(vars ?? {})) text = text.split(`{${name}}`).join(String(value))
  return text
}

test('回合结尾：额度差值 + 模型 + token + 命中率', () => {
  const { costSegments } = loadBundle().__test__
  const usage = {
    totalTokens: 20_000,
    outputTokens: 1_000,
    cacheReadTokens: 15_200,
    routes: [{ provider: 'workbuddy', model: 'DeepSeek-V3.2' }],
  }
  const segments = costSegments(usage, { unit: '积分', remaining: 87.5, delta: 2.5 }, t)
  assert.deepEqual(segments.map((s) => s.text), [
    '额度 -2.5 积分',
    'DeepSeek-V3.2',
    '20K tok',
    '命中 80%',
  ])
  assert.match(segments[0].className, /is-spend/, '真的花了钱才用强调色')
})

test('回合结尾：只有余额（首次采样 / 快照复用）时说「余」，不编差值', () => {
  const { costSegments } = loadBundle().__test__
  const segments = costSegments(
    { totalTokens: 300, outputTokens: 100, routes: [{ provider: 'qoder-cn', model: 'Qwen3-Coder' }] },
    { unit: '额度', remaining: 1200, delta: null, stale: true },
    t,
  )
  assert.equal(segments[0].text, '额度 余 1200')
  assert.doesNotMatch(segments[0].className ?? '', /is-spend/)
  // 没有 cacheReadTokens 就不报命中率，而不是报 0%
  assert.deepEqual(segments.map((s) => s.text), ['额度 余 1200', 'Qwen3-Coder', '300 tok'])
})

test('回合结尾：差值为 0 或格式化后为 0 时不显示「-0」，退回显示剩余额度', () => {
  const { costSegments } = loadBundle().__test__
  const usage = { totalTokens: 203_000, outputTokens: 1_000, routes: [{ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }] }

  // 余额没变 / 回升记 0：不能出现「额度 -0 积分」
  const zero = costSegments(usage, { unit: '积分', remaining: 42, delta: 0, refilled: false }, t)
  assert.equal(zero[0].text, '额度 余 42')
  assert.doesNotMatch(zero[0].className ?? '', /is-spend/)

  const refilled = costSegments(usage, { unit: '积分', remaining: 42, delta: 0, refilled: true }, t)
  assert.equal(refilled[0].text, '额度 余 42')

  // 0.004 会被 fmtAmount 舍成 "0"，同样不能拼出 "-0"
  const tiny = costSegments(usage, { unit: '积分', remaining: 42, delta: 0.004 }, t)
  assert.equal(tiny[0].text, '额度 余 42')

  // 差值为 0 又没有剩余额度可报：整段不出现，而不是显示 "-0"
  const noRemain = costSegments(usage, { unit: '积分', delta: 0 }, t)
  assert.equal(noRemain.find((s) => s.key === 'quota'), undefined)
})

test('命中率：只有恰好命中才显示 100，逼近时加小数位而不是虚报', () => {
  const { fmtHitPercent } = loadBundle().__test__

  // 恰好全中 → 100
  assert.equal(fmtHitPercent(1000, 1000), '100')
  // 常见工作负载：缺口 0.1~0.5 个百分点，必须能看出「没满」
  assert.equal(fmtHitPercent(996, 1000), '99.6')
  assert.equal(fmtHitPercent(9990, 10000), '99.9')
  // 缺口极小时继续加小数位，仍然不能变成 100
  assert.equal(fmtHitPercent(99996, 100000), '99.99')
  assert.notEqual(fmtHitPercent(999999, 1000000), '100')
  // 普通情况保持一位小数，不要无谓地长
  assert.equal(fmtHitPercent(800, 1000), '80')
  assert.equal(fmtHitPercent(0, 1000), '0')
  assert.equal(fmtHitPercent(809, 1000), '80.9')
  assert.equal(fmtHitPercent(899, 1000), '89.9')
  // 非法输入不返回字符串，让调用方整段不显示
  assert.equal(fmtHitPercent(100, 0), null)
  assert.equal(fmtHitPercent(NaN, 1000), null)
})

test('命中率：真实样本里 61% 的轮次会被四舍五入成假的 100%，现在不会了', () => {
  const { costSegments } = loadBundle().__test__
  // 取自真实会话日志：in=605 read=22528 out=398 total=23531
  const usage = {
    totalTokens: 23531,
    outputTokens: 398,
    cacheReadTokens: 22528,
    routes: [{ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }],
  }
  const segments = costSegments(usage, null, t)
  const hit = segments.find((s) => s.key === 'hit')
  assert.ok(hit, '应当显示命中率')
  // 22528 / 23133 = 97.4%，不能被说成别的
  assert.equal(hit.text, '命中 97.4%')
})

test('回合结尾：查不到额度就整段不显示（不出现「—」占位）', () => {
  const { costSegments } = loadBundle().__test__
  const segments = costSegments(
    { totalTokens: 1000, outputTokens: 200, routes: [{ provider: 'sub:xyz', model: 'claude-sonnet-4-5' }] },
    null,
    t,
  )
  assert.deepEqual(segments.map((s) => s.text), ['claude-sonnet-4-5', '1.0K tok'])
})

test('回合结尾：一轮里换了模型就去重并列，不重复画', () => {
  const { costSegments } = loadBundle().__test__
  const segments = costSegments({
    totalTokens: 500,
    outputTokens: 100,
    routes: [
      { provider: 'workbuddy', model: 'DeepSeek-V3.2' },
      { provider: 'workbuddy', model: 'DeepSeek-V3.2' },
      { provider: 'workbuddy', model: 'Kimi-K2' },
    ],
  }, null, t)
  assert.equal(segments[0].text, 'DeepSeek-V3.2 + Kimi-K2')
})

test('回合结尾：不是我们的模型 / 没有路由 → 整行不画', () => {
  const { costSegments } = loadBundle().__test__
  assert.equal(costSegments(null, { unit: '积分', remaining: 1, delta: 0 }, t), null)
  assert.equal(costSegments({ totalTokens: 10, outputTokens: 1 }, { unit: '积分', remaining: 1 }, t), null)
  // 原生 DeepSeek 的回合不该被我们插一行
  assert.equal(costSegments({
    totalTokens: 10,
    outputTokens: 1,
    routes: [{ provider: 'deepseek', model: 'deepseek-v4' }],
  }, { unit: '积分', remaining: 1, delta: 0 }, t), null)
})

test('回合结尾：token 数按 K/M 缩写，且不产生 NaN', () => {
  const { costSegments } = loadBundle().__test__
  const text = (usage) => costSegments(usage, null, t)?.find((s) => s.key === 'tokens')?.text
  const base = { outputTokens: 0, routes: [{ provider: 'workbuddy', model: 'm' }] }
  assert.equal(text({ ...base, totalTokens: 999 }), '999 tok')
  assert.equal(text({ ...base, totalTokens: 1234 }), '1.2K tok')
  assert.equal(text({ ...base, totalTokens: 23_400 }), '23K tok')
  assert.equal(text({ ...base, totalTokens: 2_340_000 }), '2.3M tok')
  assert.equal(text({ ...base, totalTokens: Number.NaN }), undefined, '脏值不显示，而不是 NaN tok')
})

test('turnTailOf：turn 上没有投影数据时安全返回 null', () => {
  const { turnTailOf } = loadBundle().__test__
  assert.equal(turnTailOf(undefined), null)
  assert.equal(turnTailOf({}), null)
  assert.equal(turnTailOf({ data: { get: () => undefined } }), null)
  // get 抛错也不能把整条回复的 footer 拖挂
  assert.equal(turnTailOf({ data: { get: () => { throw new Error('boom') } } }), null)
  assert.deepEqual(
    turnTailOf({ data: { get: () => ({ time: 1, tokenUsage: { totalTokens: 1 } }) } }),
    { time: 1, tokenUsage: { totalTokens: 1 } },
  )
})

test('回合结尾：组件真能渲染出这一行（不炸、结构对）', () => {
  const mod = loadBundle()
  const ctx = fakeCtx()
  mod.apply(ctx)
  const entry = ctx.registrations.find((r) => r.name === 'conversation.chat.turnTail')

  // 假 turn：投影里有这一轮的用量，时间就是现在（才值得查额度）。
  const turn = {
    status: 'closed',
    data: {
      get: () => ({
        time: Date.now(),
        tokenUsage: {
          totalTokens: 20_000,
          outputTokens: 1_000,
          cacheReadTokens: 15_200,
          routes: [{ provider: 'workbuddy', model: 'DeepSeek-V3.2' }],
        },
      }),
    },
  }

  // slot 拿到的 props 是 { turn, seq, openFile }；外层包了一层注入 ctx。
  const outer = entry.Component({ turn, seq: 7, openFile: () => {} })
  assert.equal(typeof outer.type, 'function')
  const pill = outer.type(outer.props)

  assert.equal(pill.type, 'span')
  assert.equal(pill.props.className, 'wb-tc')
  assert.ok(String(pill.props.title).includes('本回合'), 'title 要说明这一行是什么')
  // 额度还没回来（useEffect 在测试里不跑），先显示模型 + token + 命中
  const flat = pill.children.flat()
  const texts = flat.map((node) => node.children?.[0]).filter((x) => typeof x === 'string')
  assert.deepEqual(texts, ['DeepSeek-V3.2', '·', '20K tok', '·', '命中 80%'])
})

test('回合结尾：不是我们的模型时组件返回 null（不占位）', () => {
  const mod = loadBundle()
  const ctx = fakeCtx()
  mod.apply(ctx)
  const entry = ctx.registrations.find((r) => r.name === 'conversation.chat.turnTail')
  const outer = entry.Component({
    turn: { data: { get: () => ({ time: Date.now(), tokenUsage: { totalTokens: 5, outputTokens: 1, routes: [{ provider: 'deepseek', model: 'deepseek-v4' }] } }) } },
    seq: 1,
    openFile: () => {},
  })
  assert.equal(outer.type(outer.props), null)
})

test('输入栏胶囊：供应商名 + 剩余额度，查不到额度只显示供应商名', () => {
  const { quotaPillSegments } = loadBundle().__test__
  const t = (key) => ({ qpSub: '订阅' }[key] ?? key)

  // 积分单位：数值保留原精度，单位跟在后面
  const segs = quotaPillSegments('workbuddy', { ok: true, unit: '积分', remaining: 13220.06 }, t)
  assert.deepEqual(segs.map((s) => s.text), ['WorkBuddy (腾讯)', '13220.06 积分'])

  // 查不到余额 → 只显示供应商名，不编数字
  assert.deepEqual(quotaPillSegments('trae-cn', null, t).map((s) => s.text), ['TRAE (国内)'])
  assert.deepEqual(quotaPillSegments('qoder-global', { ok: false }, t).map((s) => s.text), ['Qoder (国际)'])

  // 百分比单位不重复拼
  assert.deepEqual(quotaPillSegments('qoder-cn', { unit: '%', remaining: 80 }, t).map((s) => s.text), ['Qoder (国内)', '80%'])

  // 订阅账号统一显示「订阅」
  assert.equal(quotaPillSegments('sub:abc123', null, t)[0].text, '订阅')

  // 原生模型 / 空 provider 不占位
  assert.equal(quotaPillSegments('deepseek', { unit: '积分', remaining: 1 }, t), null)
  assert.equal(quotaPillSegments(null, null, t), null)
})

test('用量总览：大数字缩写与按日 / 按月分组', () => {
  const { fmtBigTokens, ledgerBuckets } = loadBundle().__test__
  assert.equal(fmtBigTokens(0), '0')
  assert.equal(fmtBigTokens(999), '999')
  assert.equal(fmtBigTokens(1234), '1.23K')
  assert.equal(fmtBigTokens(12_345), '12.35K')
  assert.equal(fmtBigTokens(2_000_000), '2M')
  assert.equal(fmtBigTokens(1_084_599_060), '1.08B')
  assert.equal(fmtBigTokens(Number.NaN), '—')

  const rows = [
    { date: '2026-12-17', provider: 'workbuddy', model: 'deepseek-v4.1-flash', requests: 2, inputTokens: 1500, outputTokens: 150, cacheReadTokens: 500, cacheWriteTokens: 0, totalTokens: 1650 },
    { date: '2026-12-17', provider: 'trae-cn', model: 'minimax-m4', requests: 1, inputTokens: 700, outputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 770 },
    { date: '2026-12-18', provider: 'workbuddy', model: 'deepseek-v4.1-flash', requests: 1, inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0, totalTokens: 110 },
    { date: '2026-11-30', provider: 'sub:abc', model: 'claude-sonnet-4-5', requests: 1, inputTokens: 300, outputTokens: 30, cacheReadTokens: 100, cacheWriteTokens: 0, totalTokens: 330 },
  ]
  const buckets = ledgerBuckets(rows)
  assert.deepEqual(buckets.daily.map((b) => b.key), ['2026-11-30', '2026-12-17', '2026-12-18'])
  assert.deepEqual(buckets.monthly.map((b) => b.key), ['2026-11', '2026-12'])
  const dec17 = buckets.daily.find((b) => b.key === '2026-12-17')
  assert.equal(dec17.totalTokens, 2420)
  assert.equal(dec17.requests, 3)
  assert.equal(dec17.byProvider.workbuddy.totalTokens, 1650)
  assert.equal(dec17.byProvider['trae-cn'].totalTokens, 770)
  assert.equal(dec17.byModel['workbuddy\u0000deepseek-v4.1-flash'].requests, 2)
  const dec = buckets.monthly.find((b) => b.key === '2026-12')
  assert.equal(dec.totalTokens, 2530)
  assert.equal(buckets.totals.totalTokens, 2860)
  assert.equal(buckets.totals.requests, 5)
})

test('用量总览：图表序列补全最近 14 天 / 12 个月', () => {
  const { ledgerBuckets, ledgerSeries } = loadBundle().__test__
  const buckets = ledgerBuckets([
    { date: '2026-12-18', provider: 'workbuddy', model: 'm', requests: 1, inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 11 },
  ])
  const days = ledgerSeries(buckets, 'day')
  assert.equal(days.length, 14)
  assert.equal(days[days.length - 1].key, '2026-12-18')
  assert.equal(days[days.length - 1].totalTokens, 11)
  assert.equal(days[0].key, '2026-12-05')
  assert.equal(days[0].totalTokens, 0)

  const months = ledgerSeries(buckets, 'month')
  assert.equal(months.length, 12)
  assert.equal(months[months.length - 1].key, '2026-12')
  assert.equal(months[months.length - 1].totalTokens, 11)
  assert.equal(months[0].key, '2026-01')
  assert.equal(ledgerSeries(ledgerBuckets([]), 'day').length, 0)
})

test('用量总览：provider 配色类按 Agent 固定分配', () => {
  const { ledgerProviderClass } = loadBundle().__test__
  assert.equal(ledgerProviderClass('workbuddy'), 'p0')
  assert.equal(ledgerProviderClass('workbuddy-global'), 'p1')
  assert.equal(ledgerProviderClass('trae-cn'), 'p2')
  assert.equal(ledgerProviderClass('trae-global'), 'p3')
  assert.equal(ledgerProviderClass('qoder-cn'), 'p4')
  assert.equal(ledgerProviderClass('qoder-global'), 'p5')
  assert.equal(ledgerProviderClass('sub:abc'), 'p6')
  assert.equal(ledgerProviderClass('deepseek-account'), 'p7')
  assert.equal(ledgerProviderClass('ccr1'), 'p8')
  assert.equal(ledgerProviderClass('some-future-provider'), 'p9')
})

test('用量总览：分布列表覆盖全部供应商与模型，不因所选时段没用过就消失', () => {
  const { ledgerBuckets, ledgerDistProviders, ledgerDistModels } = loadBundle().__test__
  const rows = [
    { date: '2026-12-16', provider: 'deepseek-account', model: 'deepseek-flash', requests: 10, inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 0, totalTokens: 1010 },
    { date: '2026-12-16', provider: 'qoder-global', model: 'dfmodel', requests: 2, inputTokens: 50, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, totalTokens: 155 },
    { date: '2026-12-18', provider: 'workbuddy', model: 'deepseek-v4.1-flash', requests: 3, inputTokens: 200, outputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0, totalTokens: 320 },
    { date: '2026-12-18', provider: 'workbuddy-global', model: 'hy4flash-free', requests: 1, inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 33 },
  ]
  const buckets = ledgerBuckets(rows)
  // totals 也按 provider / model 分组，供「累计」分布使用
  assert.equal(buckets.totals.byProvider['deepseek-account'].totalTokens, 1010)
  assert.equal(buckets.totals.byModel['workbuddy\u0000deepseek-v4.1-flash'].requests, 3)

  const dec18 = buckets.daily.find((b) => b.key === '2026-12-18')
  const period = ledgerDistProviders(buckets.totals, dec18, 'period')
  // 本时段（12-18）没用过的供应商仍列出，值为 0 并标记 zero，累计值保留
  assert.deepEqual(period.map((p) => p.provider), ['workbuddy', 'workbuddy-global', 'deepseek-account', 'qoder-global'])
  assert.equal(period[0].bucket.totalTokens, 320)
  assert.equal(period[2].bucket.totalTokens, 0)
  assert.equal(period[2].zero, true)
  assert.equal(period[2].cum.totalTokens, 1010)

  const cumulative = ledgerDistProviders(buckets.totals, dec18, 'cumulative')
  assert.deepEqual(cumulative.map((p) => p.provider), ['deepseek-account', 'workbuddy', 'qoder-global', 'workbuddy-global'])
  assert.equal(cumulative[0].bucket.totalTokens, 1010)
  assert.equal(cumulative.every((p) => p.zero === false), true)

  // 模型列表不截断：本时段 2 个；累计 4 个（历史用过的都在）
  assert.equal(ledgerDistModels(buckets.totals, dec18, 'period').length, 2)
  const allModels = ledgerDistModels(buckets.totals, dec18, 'cumulative')
  assert.equal(allModels.length, 4)
  assert.equal(allModels[0].model, 'deepseek-flash')
})

test('用量总览：订阅账号显示账号名而不是笼统的「订阅」', () => {
  const { ledgerProviderLabel } = loadBundle().__test__
  const t = (k) => (k === 'qpSub' ? '订阅' : k)
  const subLabels = new Map([['sub:87990d9f-1111', 'Antigravity（反重力）']])
  assert.equal(ledgerProviderLabel('sub:87990d9f-1111', t, subLabels), 'Antigravity（反重力）')
  assert.equal(ledgerProviderLabel('sub:unknown', t, subLabels), '订阅')
  assert.equal(ledgerProviderLabel('deepseek-account', t, subLabels), 'DeepSeek 官方')
  assert.equal(ledgerProviderLabel('ccr1', t, subLabels), 'ccr1')
})

test('用量总览：缓存命中率按提示侧总量计算，官方账号不会算出几千 %', () => {
  const { ledgerHitRate } = loadBundle().__test__
  // DeepSeek 官方账号：inputTokens 不含缓存命中，缓存 10.6 亿 / 提示侧 10.6 亿 ≈ 98.2%
  assert.equal(ledgerHitRate({
    inputTokens: 19_156_197, outputTokens: 1_873_839, cacheReadTokens: 1_063_569_024, cacheWriteTokens: 0, totalTokens: 1_084_599_060,
  }), '98.2%')
  // WorkBuddy：inputTokens 已含缓存，500 / 1500 = 33.3%
  assert.equal(ledgerHitRate({
    inputTokens: 1000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 0, totalTokens: 1600,
  }), '33.3%')
  // 无缓存 / 空桶
  assert.equal(ledgerHitRate({ inputTokens: 700, outputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 770 }), '0%')
  assert.equal(ledgerHitRate({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }), '—')
  assert.equal(ledgerHitRate(null), '—')
})

test('模型倍率展示：fmtMultiplier 去掉尾零', () => {
  const { fmtMultiplier } = loadBundle().__test__
  assert.equal(fmtMultiplier(4.34), '4.34x')
  assert.equal(fmtMultiplier(0.07), '0.07x')
  assert.equal(fmtMultiplier(1), '1x')
  assert.equal(fmtMultiplier(2.5), '2.5x')
  assert.equal(fmtMultiplier(Number.NaN), '')
  assert.equal(fmtMultiplier(-1), '')
})
