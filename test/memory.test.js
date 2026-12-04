/**
 * WorkBuddy 记忆只读通道的测试：本地解析、路径防护、云端协议、工具行为。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  listLocalProfiles, parseProfileMarkdown,
  readProjectMemory, listProjectMemoryLogs, readProjectMemoryLog,
  fetchCloudProfile, searchCloudMemory,
} from '../lib/memory.js'
import { createMemoryToolDefinitions, mountMemoryTools } from '../lib/memory-tools.js'

const PROFILE_MD = `# User Memory Profile
> Last updated: 2026-12-03T12:00:00.000Z
> Version: 2

## Memory Block

用户是技术开发者，偏好 Node.js。

<!-- RAW_JSON_START
{"uid":"abc","memoryBlock":"x","updatedAt":"2026-12-03T12:00:00.000Z"}
RAW_JSON_END -->
`

test('记忆档案解析：剥掉 RAW_JSON 与元注释，只留正文', () => {
  const parsed = parseProfileMarkdown(PROFILE_MD)
  assert.equal(parsed.updatedAt, '2026-12-03T12:00:00.000Z')
  assert.equal(parsed.version, '2')
  assert.equal(parsed.memoryBlock, '用户是技术开发者，偏好 Node.js。')
})

test('本地档案列表：扫描 ~/.workbuddy-ai/memory/*_memory.md', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wb-mem-'))
  try {
    const dir = join(home, '.workbuddy-ai', 'memory')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'uid-1_memory.md'), PROFILE_MD)
    await writeFile(join(dir, 'not-a-profile.md'), 'ignored')
    const found = await listLocalProfiles(home)
    assert.equal(found.length, 1)
    assert.equal(found[0].uid, 'uid-1')
    assert.match(found[0].text, /Memory Block/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('项目记忆：读 MEMORY.md 与日志，拒绝路径穿越', async () => {
  const project = await mkdtemp(join(tmpdir(), 'wb-proj-'))
  try {
    const memDir = join(project, '.workbuddy-ai', 'memory')
    await mkdir(memDir, { recursive: true })
    await writeFile(join(memDir, 'MEMORY.md'), '# 项目约定\n只用 pnpm。')
    await writeFile(join(memDir, '2026-12-01.md'), '## 日志\n做了图片通道。')
    await writeFile(join(memDir, '2026-12-03.md'), '## 日志\n做了记忆工具。')

    const memory = await readProjectMemory(project)
    assert.match(memory.text, /只用 pnpm/)

    const logs = await listProjectMemoryLogs(project)
    assert.deepEqual(logs.map((l) => l.date), ['2026-12-03', '2026-12-01'])

    const log = await readProjectMemoryLog(project, '2026-12-01')
    assert.match(log.text, /图片通道/)

    // 没有记忆目录的项目 → null / 空列表
    const empty = await mkdtemp(join(tmpdir(), 'wb-empty-'))
    try {
      assert.equal(await readProjectMemory(empty), null)
      assert.deepEqual(await listProjectMemoryLogs(empty), [])
    } finally {
      await rm(empty, { recursive: true, force: true })
    }

    // 日志日期格式校验
    await assert.rejects(() => readProjectMemoryLog(project, '../escape'), /YYYY-MM-DD/)
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test('云端档案：GET /api/memory/profile，带 X-User-ID，解析 foryou_prompt', async () => {
  const seen = {}
  const fetchImpl = async (url, init) => {
    seen.url = url
    seen.headers = init.headers
    return {
      ok: true,
      status: 200,
      json: async () => ({ code: 0, msg: 'OK', data: { foryou_prompt: '用户偏好中文回复', version: 3, updatedAt: '2026-12-03T10:00:00Z' } }),
    }
  }
  const auth = { loggedIn: true, state: { uid: 'u-123', domain: 'copilot.tencent.com' }, accessToken: async () => 'tok' }
  const out = await fetchCloudProfile(auth, 'cn', { fetchImpl })
  assert.match(seen.url, /\/api\/memory\/profile$/)
  assert.equal(seen.headers['X-User-ID'], 'u-123')
  assert.equal(seen.headers.Authorization, 'Bearer tok')
  assert.equal(out.memoryBlock, '用户偏好中文回复')
  assert.equal(out.version, 3)
  assert.equal(out.source, 'cloud')

  // code != 0 → 人话错误
  const bad = async () => ({ ok: true, status: 200, json: async () => ({ code: 11502, msg: 'boom' }) })
  await assert.rejects(() => fetchCloudProfile(auth, 'cn', { fetchImpl: bad }), /code=11502/)
})

test('云端搜索：POST /api/memory/search，limit 转 int、日期窗口透传', async () => {
  const seen = {}
  const fetchImpl = async (url, init) => {
    seen.url = url
    seen.body = JSON.parse(init.body)
    return {
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { results: [{ title: 't', content: 'c', date: '2026-12-01' }], count: 1, time_range: {} } }),
    }
  }
  const auth = { loggedIn: true, state: { uid: 'u-123' }, accessToken: async () => 'tok' }
  const out = await searchCloudMemory(auth, 'cn', { query: ' 部署偏好 ', limit: 3.7, startDate: '2026-11-01', endDate: '2026-12-01' }, { fetchImpl })
  assert.match(seen.url, /\/api\/memory\/search$/)
  assert.equal(seen.body.query, '部署偏好')
  assert.equal(seen.body.limit, 3)
  assert.equal(seen.body.start_date, '2026-11-01')
  assert.equal(out.count, 1)
  assert.equal(out.results.length, 1)

  await assert.rejects(() => searchCloudMemory(auth, 'cn', { query: '   ' }, { fetchImpl }), /不能为空/)
})

test('工具定义：profile 云端失败退本地缓存；缺登录时报人话错误', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wb-tools-'))
  try {
    const dir = join(home, '.workbuddy-ai', 'memory')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'uid-9_memory.md'), PROFILE_MD)

    const notLoggedIn = { loggedIn: false, state: {}, accessToken: async () => { throw new Error('no token') } }
    const [readTool, searchTool] = createMemoryToolDefinitions({ getAuths: () => [{ realm: 'cn', auth: notLoggedIn }], home })

    // 结构自检：render 是函数、schema 是对象根
    assert.equal(typeof readTool.output.render, 'function')
    assert.equal(readTool.output.schema.type, 'object')
    assert.deepEqual(readTool.parameters.required, ['scope'])
    assert.deepEqual(searchTool.parameters.required, ['query'])

    const out = await readTool.execute({ scope: 'profile' }, {})
    assert.equal(out.source, 'local-cache')
    assert.match(out.text, /偏好 Node\.js/)

    // 登录了但云端挂了 → 也退本地缓存
    const cloudFail = { loggedIn: true, state: { uid: 'u' }, accessToken: async () => 't' }
    const [tool2] = createMemoryToolDefinitions({
      getAuths: () => [{ realm: 'cn', auth: cloudFail }],
      home,
      logger: { warn: () => {} },
    })
    const fetchImpl = async () => ({ ok: false, status: 500, text: async () => 'oops' })
    // 直接验证底层抛错路径（readProfile 内部会 catch 并退缓存，这里验证 fetchCloudProfile 行为）
    await assert.rejects(() => fetchCloudProfile(cloudFail, 'cn', { fetchImpl }), /HTTP 500/)
    const out2 = await tool2.execute({ scope: 'profile' }, {})
    assert.equal(out2.source, 'local-cache')

    // 搜索：完全没登录 → 人话错误
    const [, searchOnly] = createMemoryToolDefinitions({ getAuths: () => [{ realm: 'cn', auth: notLoggedIn }], home })
    await assert.rejects(() => searchOnly.execute({ query: 'x' }, {}), /未登录/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('工具定义：project 缺 project_path 报错、date 读日志、越界拒绝', async () => {
  const project = await mkdtemp(join(tmpdir(), 'wb-tools2-'))
  try {
    const memDir = join(project, '.workbuddy-ai', 'memory')
    await mkdir(memDir, { recursive: true })
    await writeFile(join(memDir, '2026-12-02.md'), '## 日志\n写了测试。')

    const [readTool] = createMemoryToolDefinitions({ getAuths: () => [] })
    await assert.rejects(() => readTool.execute({ scope: 'project' }, {}), /project_path/)
    const out = await readTool.execute({ scope: 'project', project_path: project, date: '2026-12-02' }, {})
    assert.equal(out.scope, 'log')
    assert.match(out.text, /写了测试/)

    // 路径穿越在工具层也要被挡
    await assert.rejects(
      () => readTool.execute({ scope: 'project', project_path: join(project, '..', '..', 'etc') + '\\..', date: '..\\..\\x' }, {}),
      /YYYY-MM-DD|越界/,
    )
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test('mountMemoryTools：没有 inject 时安全返回 false；有 inject 时走 tools.register', () => {
  assert.equal(mountMemoryTools({}, { getAuths: () => [] }), false)

  const registered = []
  const effects = []
  const ctx = {
    inject(names, fn) {
      fn({ tools: { register: (d) => { registered.push(d.name); return () => {} } }, effect: (f, label) => effects.push(label) })
    },
  }
  assert.equal(mountMemoryTools(ctx, { getAuths: () => [], logger: { info: () => {} } }), true)
  assert.deepEqual(registered.sort(), ['workbuddy_memory_read', 'workbuddy_memory_search'])
  assert.equal(effects.length, 2)

  // tools 服务缺失 → 只告警不崩
  const ctxNoTools = { inject: (names, fn) => fn({}) }
  assert.equal(mountMemoryTools(ctxNoTools, { getAuths: () => [], logger: { warn: () => {} } }), true)

  // register 抛错（如 schema 不合规）→ 告警不崩，其余工具继续
  let calls = 0
  const ctxBroken = {
    inject(names, fn) {
      fn({ tools: { register: () => { calls++; if (calls === 1) throw new TypeError('bad schema'); return () => {} } }, effect: () => {} })
    },
  }
  assert.equal(mountMemoryTools(ctxBroken, { getAuths: () => [], logger: { warn: () => {}, info: () => {} } }), true)
  assert.equal(calls, 2)
})

test('render 带出处：模型能看到 source / path / chars，而不是只有正文', async () => {
  const [read] = createMemoryToolDefinitions({ getAuths: () => [] })
  const value = {
    scope: 'project',
    source: 'local',
    path: 'D:/ws/.workbuddy-ai/memory/2026-12-04.md',
    text: '正文内容',
  }
  const [part] = read.output.render({}, value)
  assert.equal(part.type, 'text')
  assert.match(part.text, /^\[source=local · path=.*2026-12-04\.md · chars=4\]/)
  assert.match(part.text, /正文内容$/)

  // 没有 path 的情况（云端档案）不出现空字段
  const [cloudPart] = read.output.render({}, { scope: 'profile', source: 'cloud', text: 'abc' })
  assert.equal(cloudPart.text.startsWith('[source=cloud · chars=3]'), true)
})
