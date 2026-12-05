import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchModels, clearModelCache, FALLBACK_MODELS } from '../lib/catalog.js'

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
