import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLIENT_ID, CLIENT_SECRET, SCOPES, ENDPOINTS, DEFAULT_PROJECT,
  requestHeaders, requestId, envelope, loadBody, projectOf, modelsOf,
  probeAccount, describeError, tierOf,
} from '../lib/antigravity.js'

test('Antigravity 凭据与 scopes：含 aicode，端点走 daily', () => {
  assert.ok(CLIENT_ID.includes('apps.googleusercontent.com'))
  assert.ok(CLIENT_SECRET.startsWith('GOCSPX-'))
  assert.ok(SCOPES.includes('https://www.googleapis.com/auth/aicode'))
  assert.ok(ENDPOINTS.daily.includes('daily-cloudcode-pa'))
  assert.equal(DEFAULT_PROJECT, 'rising-fact-p41fc')
})

test('伪装头带齐三个关键字段，流式额外带 Accept', () => {
  const h = requestHeaders('tok', { stream: true })
  assert.equal(h.authorization, 'Bearer tok')
  assert.equal(h['x-goog-api-client'], 'google-cloud-sdk vscode_cloudshelleditor/0.1')
  assert.ok(h['user-agent'].startsWith('antigravity/'))
  assert.equal(JSON.parse(h['client-metadata']).pluginType, 'GEMINI')
  assert.equal(h.accept, 'text/event-stream')
  assert.equal(requestHeaders('tok').accept, undefined)
})

test('请求信封：project 空时用默认兜底，requestId 形如 agent/', () => {
  const body = envelope('p1', 'gemini-3-flash', { contents: [] })
  assert.equal(body.project, 'p1')
  assert.equal(body.model, 'gemini-3-flash')
  assert.equal(body.userAgent, 'antigravity')
  assert.ok(/^agent\//.test(body.requestId))
  assert.notEqual(requestId(), requestId())
  assert.equal(envelope('', 'm', {}).project, DEFAULT_PROJECT)
  assert.equal(loadBody().metadata.pluginType, 'GEMINI')
})

test('projectOf 兼容多种响应形状', () => {
  assert.equal(projectOf({ cloudaicompanionProject: 'proj-1' }), 'proj-1')
  assert.equal(projectOf({ cloudaicompanionProject: { id: 'proj-2' } }), 'proj-2')
  assert.equal(projectOf({ projectId: 'proj-3' }), 'proj-3')
  assert.equal(projectOf({ project: { projectId: 'proj-4' } }), 'proj-4')
  assert.equal(projectOf({}), null)
})

test('modelsOf 过滤内部 / disabled 型号，识别 displayName', () => {
  const list = modelsOf({
    models: {
      'gemini-3-flash': { displayName: 'Gemini 3 Flash' },
      'claude-sonnet-4-5': {},
      'chat_internal': {},
      'tab_completion': {},
      'disabled-one': { disabled: true },
      'internal-one': { isInternal: true },
    },
  })
  const ids = list.map((m) => m.id)
  assert.deepEqual(ids, ['gemini-3-flash', 'claude-sonnet-4-5'])
  assert.equal(list[0].name, 'Gemini 3 Flash')
  assert.equal(list[0].available, true)
  assert.equal(list[0].locked, false)
  assert.equal(tierOf('claude-opus-4-5'), 'pro')
  // 数组形状也认
  assert.equal(modelsOf(['m1', 'm2']).length, 2)
})

test('probeAccount：真实目录 + project 缓存，过滤内部型号', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) })
    if (url.includes('loadCodeAssist')) {
      return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: 'real-proj' }) }
    }
    if (url.includes('fetchAvailableModels')) {
      return { ok: true, status: 200, json: async () => ({ models: { 'gemini-3-flash': {}, 'chat_x': {} } }) }
    }
    throw new Error(`unexpected ${url}`)
  }
  const out = await probeAccount({ accessToken: 'tok' }, { fetchImpl })
  assert.equal(out.source, 'api')
  assert.equal(out.project, 'real-proj')
  assert.deepEqual(out.models.map((m) => m.id), ['gemini-3-flash'])
  assert.equal(calls.length, 2)
  // 两次请求都带了伪装头
  assert.ok(calls.every((c) => c.headers['x-goog-api-client']))
})

test('probeAccount：上游失败时回退默认目录，不抛错', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, text: async () => 'denied' })
  const out = await probeAccount({ accessToken: 'tok' }, { fetchImpl })
  assert.equal(out.source, 'fallback')
  assert.equal(out.project, DEFAULT_PROJECT)
  assert.ok(out.models.length > 0)
  assert.ok(out.error)
  // 没令牌也直接回退
  const noTok = await probeAccount({}, { fetchImpl })
  assert.equal(noTok.source, 'fallback')
})

test('describeError：三类 403 / #3501 / 1008 给出人话提示', () => {
  assert.match(describeError(403, 'SUBSCRIPTION_REQUIRED #3501'), /许可|订阅/)
  assert.match(describeError(403, 'UNSUPPORTED_LOCATION 1008'), /地区/)
  assert.match(describeError(403, 'VALIDATION_REQUIRED'), /验证/)
  assert.match(describeError(400, 'Invalid project resource name projects/'), /project/)
  assert.equal(describeError(500, 'oops'), null)
})
