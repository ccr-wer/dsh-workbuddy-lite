import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchModels, fetchCatalogReport, clearModelCache, inspectModelsData, activePromotionMap, FALLBACK_MODELS } from '../lib/catalog.js'

/** 临时替换全局 fetch（fetchModels 直接用全局 fetch，不接受注入）。 */
function stubFetch(fn) {
  const previous = globalThis.fetch
  globalThis.fetch = fn
  return () => { globalThis.fetch = previous }
}

const catalogBody = {
  code: 0,
  data: {
    models: [
      { id: 'glm-5.3', name: 'GLM', maxInputTokens: 1000000, maxOutputTokens: 32000, supportsToolCall: true },
      { id: 'deepseek-v4.1-flash', maxInputTokens: 131072, maxOutputTokens: 8192 },
      { id: 'nes-image', tags: ['text-to-image'] },
      { id: 'tiny', maxOutputTokens: 128 },
    ],
    agents: [{ name: 'cli', models: ['glm-5.3', 'deepseek-v4.1-flash'] }],
  },
}

test('fetchModels：data.models ∩ agents[cli].models，剔除非对话模型', async () => {
  clearModelCache()
  const restore = stubFetch(async (url, init) => {
    // Authorization 必须是纯 token 字符串 —— 传成凭据实例会 toString 成源码
    assert.match(String(init.headers.Authorization), /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)
    assert.equal(init.headers['X-User-Id'], 'u-9')
    return { ok: true, json: async () => catalogBody }
  })
  try {
    const models = await fetchModels({ realm: 'cn', auth: { accessToken: 'a.b.c', uid: 'u-9' }, force: true })
    assert.deepEqual(models.map((m) => m.id), ['glm-5.3', 'deepseek-v4.1-flash'])
  } finally {
    restore()
    clearModelCache()
  }
})

test('fetchModels：auth 形状错误给出明确报错（防 ByteString 晦涩错误）', async () => {
  clearModelCache()
  const fakeInstance = { accessToken: () => 'x' } // 模拟误传 WorkBuddyAuth 实例
  await assert.rejects(
    () => fetchModels({ realm: 'cn', auth: fakeInstance, force: true }),
    /accessToken 字符串的纯对象/,
  )
})

test('fetchModels：上游全挂时退 FALLBACK 目录，不让插件起不来', async () => {
  clearModelCache()
  const restore = stubFetch(async () => { throw new Error('network down') })
  try {
    const models = await fetchModels({ realm: 'cn', auth: { accessToken: 'a.b.c' }, force: true })
    assert.deepEqual(models, FALLBACK_MODELS)
  } finally {
    restore()
    clearModelCache()
  }
})

test('fetchModels：重名模型按 id 消歧（-free / -sg 后缀），不出现两条一样的', async () => {
  clearModelCache()
  const body = {
    code: 0,
    data: {
      models: [
        { id: 'hy4flash', name: 'Hy4 flash', maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'hy4flash-free', name: 'Hy4 flash', tags: ['badge:限时免费:#FF0000'], maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', maxInputTokens: 1000000, maxOutputTokens: 393216 },
        { id: 'deepseek-v4.1-flash-sg', name: 'Deepseek-V4.1-Flash', maxInputTokens: 1000000, maxOutputTokens: 128000 },
        { id: 'mystery', name: '同名的', maxOutputTokens: 4096 },
        { id: 'mystery-2', name: '同名的', maxOutputTokens: 4096 },
      ],
      agents: [{ name: 'cli', models: ['hy4flash', 'hy4flash-free', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg', 'mystery', 'mystery-2'] }],
    },
  }
  const restore = stubFetch(async () => ({ ok: true, json: async () => body }))
  try {
    const models = await fetchModels({ realm: 'global', auth: { accessToken: 'a.b.c' }, force: true })
    const names = models.map((m) => m.name)
    assert.deepEqual(names, [
      'Hy4 flash',
      'Hy4 flash（限时免费）',
      'Deepseek-V4.1-Flash',
      'Deepseek-V4.1-Flash（SG 线路）',
      '同名的',
      '同名的 [mystery-2]',
    ])
    // id 保持原样 —— 请求上游仍然用真实 id
    assert.deepEqual(models.map((m) => m.id), body.data.agents[0].models)
  } finally {
    restore()
    clearModelCache()
  }
})

test('markModelOffline：被上游判下线的模型不再出现在目录里（其余照旧）', async () => {
  const { markModelOffline } = await import('../lib/catalog.js')
  clearModelCache()
  markModelOffline('glm-5.3')
  const restore = stubFetch(async () => ({ ok: true, json: async () => catalogBody }))
  try {
    const models = await fetchModels({ realm: 'cn', auth: { accessToken: 'a.b.c', uid: 'u-1' }, force: true })
    assert.equal(models.some((m) => m.id === 'glm-5.3'), false)
    assert.equal(models.some((m) => m.id === 'deepseek-v4.1-flash'), true)
  } finally {
    restore()
    clearModelCache()
  }
})

test('fetchCatalogReport：设置页清单保留 CLI 白名单与非对话模型过滤', async () => {
  clearModelCache()
  const body = {
    code: 0,
    data: {
      models: [
        { id: 'glm-5.4', name: 'GLM 5.4', maxOutputTokens: 32000 },
        { id: 'hy4flash-free', name: 'Hy4 flash', tags: ['badge:限时免费:#FF0000'], maxOutputTokens: 64000 },
        { id: 'step-5-preview', name: 'Step-5', maxOutputTokens: 32000 },
        { id: 'nes-image', tags: ['text-to-image'] },
      ],
      agents: [{ name: 'cli', models: ['glm-5.4', 'hy4flash-free', 'step-5-preview'] }],
    },
  }
  const restore = stubFetch(async () => ({ ok: true, json: async () => body }))
  try {
    const cliModels = await fetchModels({ realm: 'cn', auth: { accessToken: 'a.b.c', uid: 'u-c' }, force: true })
    assert.deepEqual(cliModels.map((m) => m.id), ['glm-5.4', 'hy4flash-free', 'step-5-preview'])

    const { catalog } = await fetchCatalogReport({ realm: 'cn', auth: { accessToken: 'a.b.c', uid: 'u-c' } })
    assert.deepEqual(catalog.map((m) => m.id), ['glm-5.4', 'hy4flash-free', 'step-5-preview'])
    assert.deepEqual(catalog.map((m) => m.category), ['public', 'public', 'public'])
  } finally {
    restore()
    clearModelCache()
  }
})

/** 与 catalogBody 同构但 id 不同的目录，避免被 markModelOffline 的全局标记污染。 */
const liveBody = {
  code: 0,
  data: {
    models: [
      { id: 'minimax-m4', name: 'MiniMax M4', maxInputTokens: 1000000, maxOutputTokens: 32000 },
      { id: 'qwen4-max', name: 'Qwen4 Max', maxInputTokens: 131072, maxOutputTokens: 8192 },
    ],
    agents: [{ name: 'cli', models: ['minimax-m4', 'qwen4-max'] }],
  },
}

test('三分类：通道外的旧版归 legacy、模式别名归 alias，其余归 public', async () => {
  clearModelCache()
  const body = {
    code: 0,
    data: {
      models: [
        { id: 'glm-5.4', name: 'GLM 5.4', maxOutputTokens: 32000 },
        { id: 'auto', name: 'Auto', maxOutputTokens: 32000 },
        { id: 'space-bunny', name: '匿名大模型', maxOutputTokens: 32000 },
        { id: 'hy4-preview-x', name: 'Hy4 preview', labels: ['enterprise:selfhost'], maxOutputTokens: 32000 },
        { id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', maxOutputTokens: 32000 },
        // 通道外的历史旧版：全集里已有同家族更高版本
        { id: 'glm-5.0', name: 'GLM 5.0', maxOutputTokens: 32000 },
        { id: 'kimi-k2.5', name: 'Kimi K2.5', maxOutputTokens: 32000 },
        { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', maxOutputTokens: 32000 },
        { id: 'glm-6.0', name: 'GLM 6.0', maxOutputTokens: 32000 },
      ],
      agents: [{ name: 'cli', models: ['glm-5.4', 'auto', 'space-bunny', 'kimi-k2.8-preview'] }],
    },
  }
  const restore = stubFetch(async () => ({ ok: true, json: async () => body }))
  try {
    const { catalog } = await fetchCatalogReport({ realm: 'cn', auth: { accessToken: 'a.b.c', uid: 'u-cat' }, force: true })
    const byId = Object.fromEntries(catalog.map((m) => [m.id, m]))
    assert.equal(byId['glm-5.4'].category, 'public')
    assert.equal(byId.auto.category, 'alias')
    assert.equal(byId['space-bunny'].category, 'public')
    assert.equal(byId['hy4-preview-x'].category, 'public')
    assert.equal(byId['kimi-k2.8-preview'].category, 'public')
    assert.equal(byId['glm-5.0'].category, 'legacy')
    assert.equal(byId['kimi-k2.5'].category, 'legacy')
    assert.equal(byId['glm-6.0'].category, 'public')
    assert.equal(byId['kimi-k3.1-pro'].category, 'public')
    assert.equal(catalog.filter((m) => m.category === 'legacy').length, 2)
    assert.equal(catalog.filter((m) => m.category === 'alias').length, 1)
  } finally {
    restore()
    clearModelCache()
  }
})

test('fetchCatalogReport：上游全挂时如实返回 fromFallback + error，不静默', async () => {
  clearModelCache()
  const restore = stubFetch(async () => { throw new Error('network down') })
  try {
    const { fetchCatalogReport } = await import('../lib/catalog.js')
    const report = await fetchCatalogReport({ realm: 'cn', auth: { accessToken: 'a.b.c', uid: 'u-x' }, force: true })
    assert.equal(report.fromFallback, true)
    assert.match(String(report.error), /network down/)
  } finally {
    restore()
    clearModelCache()
  }
})

test('fetchModels：401 时调用 onUnauthorized 刷新令牌后重试成功', async () => {
  clearModelCache()
  let calls = 0
  const restore = stubFetch(async (_url, init) => {
    calls += 1
    if (String(init.headers.Authorization).includes('stale')) {
      return { ok: false, status: 401, json: async () => ({}) }
    }
    return { ok: true, json: async () => liveBody }
  })
  try {
    const models = await fetchModels({
      realm: 'cn',
      auth: { accessToken: 'stale.token.value', uid: 'u-401' },
      force: true,
      onUnauthorized: async () => 'fresh.token.value',
    })
    assert.deepEqual(models.map((m) => m.id), ['minimax-m4', 'qwen4-max'])
    assert.equal(calls, 3) // 主端点 401 → 备用端点 401 → 刷新后重试成功
  } finally {
    restore()
    clearModelCache()
  }
})

test('clearModelCache(realm)：只清指定 realm，不影响另一套账号体系', async () => {
  clearModelCache()
  let hits = 0
  const restore = stubFetch(async () => { hits += 1; return { ok: true, json: async () => liveBody } })
  try {
    await fetchModels({ realm: 'cn', auth: { accessToken: 'a.b.c', uid: 'u-1' }, force: true })
    await fetchModels({ realm: 'global', auth: { accessToken: 'a.b.c', uid: 'u-1' }, force: true })
    assert.equal(hits, 2)
    clearModelCache('cn')
    await fetchModels({ realm: 'global', auth: { accessToken: 'a.b.c', uid: 'u-1' } })
    assert.equal(hits, 2, 'global 缓存不该被清掉')
    await fetchModels({ realm: 'cn', auth: { accessToken: 'a.b.c', uid: 'u-1' } })
    assert.equal(hits, 3, 'cn 缓存应该被清掉并重拉')
  } finally {
    restore()
    clearModelCache()
  }
})

test('fetchModels：保留上游 reasoning 元数据（多档 / 固定档 / 无）', async () => {
  clearModelCache()
  const body = {
    code: 0,
    data: {
      models: [
        {
          id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', maxInputTokens: 1000000, maxOutputTokens: 64000,
          reasoning: { canDisableThinking: true, defaultEffort: 'high', supportedEfforts: ['low', 'high', 'max'] },
        },
        {
          id: 'hy4std', name: 'Hy4', maxInputTokens: 960000, maxOutputTokens: 64000,
          reasoning: { canDisableThinking: false, defaultEffort: 'high', supportedEfforts: ['high'] },
        },
        {
          id: 'max-model', name: 'Max', maxInputTokens: 272000, maxOutputTokens: 72000,
          reasoning: { effort: 'high', summary: 'auto' },
        },
        { id: 'glm-4.6', name: 'GLM-4.6', maxInputTokens: 131072, maxOutputTokens: 8192 },
      ],
      agents: [{ name: 'cli', models: ['deepseek-v4.1-flash', 'hy4std', 'max-model', 'glm-4.6'] }],
    },
  }
  const restore = stubFetch(async () => ({ ok: true, json: async () => body }))
  try {
    const models = await fetchModels({ realm: 'cn', auth: { accessToken: 'a.b.c' }, force: true })
    const byId = Object.fromEntries(models.map((m) => [m.id, m]))
    assert.deepEqual(byId['deepseek-v4.1-flash'].reasoning, {
      efforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true,
    })
    assert.deepEqual(byId.hy4std.reasoning, { efforts: ['high'], defaultEffort: 'high', canDisableThinking: false })
    assert.deepEqual(byId['max-model'].reasoning, { efforts: ['high'], defaultEffort: 'high', canDisableThinking: false })
    assert.equal(byId['glm-4.6'].reasoning, undefined)
  } finally { restore(); clearModelCache() }
})

test('fetchModels：保留上游 credits 倍率（x4.34 / x0.29 credits / x0.00），缺字段不伪造', async () => {
  clearModelCache()
  const body = {
    code: 0,
    data: {
      models: [
        { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', credits: 'x4.34', maxInputTokens: 1000000, maxOutputTokens: 64000 },
        { id: 'hy4std', name: 'Hy4', credits: 'x0.29 credits', maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00', maxInputTokens: 256000, maxOutputTokens: 32000 },
        { id: 'no-credits', name: 'No credits', maxInputTokens: 131072, maxOutputTokens: 8192 },
      ],
      agents: [{ name: 'cli', models: ['gpt-6.3-astra', 'hy4std', 'hy4flash-free', 'no-credits'] }],
    },
  }
  const restore = stubFetch(async () => ({ ok: true, json: async () => body }))
  try {
    const models = await fetchModels({ realm: 'global', auth: { accessToken: 'a.b.c' }, force: true })
    const byId = Object.fromEntries(models.map((m) => [m.id, m]))
    assert.equal(byId['gpt-6.3-astra'].multiplier, 4.34)
    assert.equal(byId.hy4std.multiplier, 0.29)
    assert.equal(byId['hy4flash-free'].multiplier, 0)
    assert.equal(byId['no-credits'].multiplier, undefined)
    assert.equal('multiplier' in byId['no-credits'], false)
  } finally { restore(); clearModelCache() }
})

test('fetchCatalogReport：全量 catalog 保留 CLI 白名单外的模型（含真实窗口与倍率）', async () => {
  clearModelCache()
  const body = {
    code: 0,
    data: {
      models: [
        { id: 'in-cli', name: 'In CLI', maxInputTokens: 200000, maxOutputTokens: 16000 },
        { id: 'kimi-k3.2-flash-paid', name: 'Kimi-K3.2-Flash', credits: 'x0.10', maxInputTokens: 1000000, maxOutputTokens: 128000, reasoning: { effort: 'high', supportedEfforts: ['low', 'high'] } },
      ],
      agents: [{ name: 'cli', models: ['in-cli'] }],
    },
  }
  const restore = stubFetch(async () => ({ ok: true, json: async () => body }))
  try {
    const report = await fetchCatalogReport({ realm: 'global', auth: { accessToken: 'a.b.c' }, force: true })
    assert.deepEqual(report.models.map((m) => m.id), ['in-cli'])
    const paid = report.catalog.find((m) => m.id === 'kimi-k3.2-flash-paid')
    assert.ok(paid, '白名单外的模型仍在全量 catalog 里')
    assert.equal(paid.contextWindow, 1000000)
    assert.equal(paid.maxTokens, 128000)
    assert.equal(paid.multiplier, 0.1)
    assert.deepEqual(paid.reasoning.efforts, ['low', 'high'])
  } finally { restore(); clearModelCache() }
})

test('activePromotionMap：只保留生效期内 factor=0 的限时免费活动', () => {
  const now = Date.parse('2026-12-27T12:00:00+08:00')
  const data = {
    modelPromotions: [
      {
        id: 'hy4-flash-free-trial-202611', kind: 'discount', enabled: true,
        modelIds: ['hy4flash-free', 'hy4.1-flash'],
        discount: { factor: 0, displayMode: 'replace', discountedCredits: '0x' },
        schedule: { validFrom: '2026-11-16T00:00:00+08:00', validUntil: '2027-02-01T00:00:00+08:00' },
        hover: { textZh: '11月16日–1月31日，每日赠送免费额度。订阅用户享有更高额度。', textEn: 'Receive a daily free allowance.' },
        badge: { label: '限时免费', labelEn: 'Free now' },
      },
      {
        id: 'expired', kind: 'discount', enabled: true, modelIds: ['hy4std'],
        discount: { factor: 0 }, schedule: { validFrom: '2026-01-01T00:00:00+08:00', validUntil: '2026-02-01T00:00:00+08:00' },
      },
      {
        id: 'half', kind: 'discount', enabled: true, modelIds: ['glm-5.4'],
        discount: { factor: 0.5 }, schedule: { validFrom: '2026-12-01T00:00:00+08:00', validUntil: '2027-01-01T00:00:00+08:00' },
      },
      {
        id: 'disabled', kind: 'discount', enabled: false, modelIds: ['hy4std'],
        discount: { factor: 0 }, schedule: { validFrom: '2026-12-01T00:00:00+08:00', validUntil: '2027-01-01T00:00:00+08:00' },
      },
    ],
  }
  const map = activePromotionMap(data, now)
  assert.deepEqual([...map.keys()].sort(), ['hy4.1-flash', 'hy4flash-free'])
  const promo = map.get('hy4.1-flash')
  assert.equal(promo.label, '限时免费')
  assert.equal(promo.dailyAllowance, true)
  assert.equal(promo.validUntil, '2027-02-01T00:00:00+08:00')
  assert.equal(activePromotionMap(data, Date.parse('2027-02-01T00:00:00+08:00')).size, 0)
})

test('inspectModelsData：限时免费模型带 promotion 与付费兜底倍率', () => {
  const now = Date.parse('2026-12-27T12:00:00+08:00')
  const data = {
    models: [
      { id: 'hy4.1-flash', name: 'Hy4.1 flash', credits: 'x0.00', maxInputTokens: 960000, maxOutputTokens: 64000 },
      { id: 'hy4.1-flash-paid', name: 'Hy4.1 flash', credits: 'x0.03', maxInputTokens: 960000, maxOutputTokens: 64000 },
      { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00', maxInputTokens: 960000, maxOutputTokens: 64000 },
      { id: 'hy4flash', name: 'Hy4 flash', credits: 'x0.03', maxInputTokens: 960000, maxOutputTokens: 64000 },
      { id: 'glm-5.4', name: 'GLM-5.4', credits: 'x0.78', maxInputTokens: 200000, maxOutputTokens: 16000 },
    ],
    agents: [{ name: 'cli', models: ['hy4.1-flash', 'hy4.1-flash-paid', 'hy4flash-free', 'hy4flash', 'glm-5.4'] }],
    modelPromotions: [
      {
        id: 'hy4-flash-free-trial-202611', kind: 'discount', enabled: true,
        modelIds: ['hy4flash-free', 'hy4.1-flash'],
        discount: { factor: 0, displayMode: 'replace' },
        schedule: { validFrom: '2026-11-16T00:00:00+08:00', validUntil: '2027-02-01T00:00:00+08:00' },
        hover: { textZh: '每日赠送免费额度。订阅用户享有更高额度。', textEn: 'Receive a daily free allowance.' },
        badge: { label: '限时免费', labelEn: 'Free now' },
      },
    ],
  }
  const { catalog } = inspectModelsData(data, { now })
  const byId = Object.fromEntries(catalog.map((m) => [m.id, m]))
  assert.equal(byId['hy4.1-flash'].multiplier, 0)
  assert.equal(byId['hy4.1-flash'].promotion.label, '限时免费')
  assert.equal(byId['hy4.1-flash'].promotion.fallbackMultiplier, 0.03)
  assert.equal(byId['hy4flash-free'].promotion.fallbackMultiplier, 0.03)
  assert.equal(byId['glm-5.4'].promotion, undefined)
  assert.equal(byId['hy4.1-flash-paid'].promotion, undefined)
})
