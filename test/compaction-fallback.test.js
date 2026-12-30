import assert from 'node:assert/strict'
import test from 'node:test'

import { readFileSync } from 'node:fs'
import { attachCompactionFallback, attachSummaryAppendGuard, findJsonIssue, describeStreamFailure, sanitizeChunk, losslessJson, isCompactionStreamHealthy, isAbortFailure, compactionDiagLogPath } from '../lib/compaction-fallback.js'

/** 构造一个模拟 cordis ctx：on 收集 llm/stream 监听器，llm.stream 可注入。 */
function fakeCtx(streamImpl) {
  let listener
  let options
  return {
    on(name, fn, opts) {
      if (name === 'llm/stream') { listener = fn; options = opts }
      return () => { listener = undefined }
    },
    get listener() { return listener },
    get options() { return options },
    llm: { stream: streamImpl },
  }
}

const textChunks = [
  { type: 'text-delta', index: 0, text: '这是摘要内容' },
  { type: 'block-end', index: 0, block: { type: 'text', text: '这是摘要内容' } },
  { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
  { type: 'finish', reason: { kind: 'stop' } },
]

async function collect(asyncIterable) {
  const out = []
  for await (const c of asyncIterable) out.push(c)
  return out
}

test('sanitizeChunk：NaN / Infinity / -0 归零，undefined / 函数删除', () => {
  const chunk = sanitizeChunk({
    type: 'usage',
    usage: {
      inputTokens: NaN,
      outputTokens: Infinity,
      cacheReadTokens: -0,
      totalTokens: 42,
      bad: undefined,
      fn: () => 1,
    },
  })
  assert.deepEqual(chunk.usage, {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 42,
  })
})

test('sanitizeChunk：非 usage chunk 原样返回（值不变）', () => {
  const c = { type: 'text-delta', index: 0, text: 'hi' }
  assert.deepEqual(sanitizeChunk(c), c)
})

test('losslessJson：深度净化 block-end.block 里的脏值', () => {
  const block = { type: 'text', text: '摘要', score: -0, ratio: NaN, bad: undefined }
  const chunk = sanitizeChunk({ type: 'block-end', index: 0, block })
  assert.deepEqual(chunk.block, { type: 'text', text: '摘要', score: 0, ratio: 0 })
})

test('losslessJson：剥离非 plain 原型、symbol 键、数组多余键、循环引用', () => {
  class Weird { constructor() { this.ok = 1; this.bad = Infinity } }
  const sym = Symbol('hidden')
  const obj = new Weird()
  obj[sym] = 'nope'
  const arr = [1, -0]
  arr.extra = 'drop'
  const cyclic = { a: 1 }
  cyclic.self = cyclic
  const out = losslessJson({ obj, arr, cyclic })
  assert.deepEqual(out.obj, { ok: 1, bad: 0 })
  assert.deepEqual(out.arr, [1, 0])
  assert.deepEqual(out.cyclic, { a: 1 })
})

test('attachCompactionFallback：以 global 监听命中跨 fiber 的 llm/stream', () => {
  const ctx = fakeCtx(async function* () { yield* textChunks })
  attachCompactionFallback(ctx, {}, { warn() {} })
  assert.equal(ctx.options?.global, true)
})

test('attachCompactionFallback：block-end 脏 block 净化后健康，不降级', async () => {
  let retried = 0
  const ctx = fakeCtx(async function* () { retried++; yield* textChunks })
  attachCompactionFallback(ctx, {}, { warn() {} })
  const dirty = [
    { type: 'text-delta', index: 0, text: '摘要' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '摘要', n: -0, m: NaN, u: undefined } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(ctx.listener(
    { purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 65536 },
    async function* () { yield* dirty },
  ))
  const block = out.find((c) => c.type === 'block-end').block
  assert.deepEqual(block, { type: 'text', text: '摘要', n: 0, m: 0 })
  assert.equal(retried, 0)
})

test('isCompactionStreamHealthy：正常 / error finish / 无文本 / 抛错', () => {
  assert.equal(isCompactionStreamHealthy(textChunks, undefined), true)
  assert.equal(isCompactionStreamHealthy([...textChunks.slice(0, -1), { type: 'finish', reason: { kind: 'error', failure: {} } }], undefined), false)
  assert.equal(isCompactionStreamHealthy([{ type: 'finish', reason: { kind: 'stop' } }], undefined), false)
  assert.equal(isCompactionStreamHealthy(textChunks, new Error('boom')), false)
})

test('attachCompactionFallback：非 compaction 请求不介入', async () => {
  const calls = []
  const ctx = fakeCtx(async function* () { calls.push('retry'); yield* textChunks })
  const dispose = attachCompactionFallback(ctx, {}, { warn() {} })
  const out = await collect(ctx.listener({ purpose: 'chat', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 65536 }, () => textChunks))
  assert.deepEqual(out, textChunks)
  assert.equal(calls.length, 0)
  dispose()
  assert.equal(ctx.listener, undefined)
})

test('attachCompactionFallback：Flash 摘要健康时直接透传，不降级', async () => {
  let retried = 0
  const ctx = fakeCtx(async function* () { retried++; yield* textChunks })
  attachCompactionFallback(ctx, {}, { warn() {} })
  const warned = []
  const out = await collect(ctx.listener(
    { purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 65536 },
    async function* () { yield* textChunks },
  ))
  assert.equal(out.length, textChunks.length)
  assert.equal(retried, 0)
})

test('attachCompactionFallback：Flash 抛错时降级到 Pro 重试一次', async () => {
  const seen = []
  const ctx = fakeCtx(async function* (options) {
    seen.push(options.model)
    yield* textChunks
  })
  const warned = []
  attachCompactionFallback(ctx, { fallbackModel: 'deepseek-v4-pro' }, { warn: (m) => warned.push(m) })
  const out = await collect(ctx.listener(
    { purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 65536 },
    async function* () { throw new Error('Internal Server Error') },
  ))
  assert.deepEqual(seen, ['deepseek-v4-pro'])
  assert.equal(out.length, textChunks.length)
  assert.equal(warned.length, 1)
  assert.match(warned[0], /降级到 deepseek-v4-pro/)
})

test('attachCompactionFallback：Flash error finish 降级，Pro 请求带净化不递归', async () => {
  const seen = []
  const ctx = fakeCtx(async function* (options) {
    seen.push(options.model)
    yield* textChunks
  })
  attachCompactionFallback(ctx, { fallbackModel: 'deepseek-v4-pro' }, { warn() {} })
  const errFinish = [
    { type: 'finish', reason: { kind: 'error', failure: { code: '500' } } },
  ]
  const out = await collect(ctx.listener(
    { purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 65536 },
    async function* () { yield* errFinish },
  ))
  assert.deepEqual(seen, ['deepseek-v4-pro'])
  assert.equal(out.length, textChunks.length)
})

test('attachCompactionFallback：Flash 产出脏 usage 时净化后健康，不降级', async () => {
  let retried = 0
  const ctx = fakeCtx(async function* () { retried++; yield* textChunks })
  attachCompactionFallback(ctx, {}, { warn() {} })
  const dirty = [
    { type: 'text-delta', index: 0, text: '摘要' },
    { type: 'usage', usage: { inputTokens: NaN, totalTokens: -0, bad: undefined } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(ctx.listener(
    { purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 65536 },
    async function* () { yield* dirty },
  ))
  const usage = out.find((c) => c.type === 'usage').usage
  assert.deepEqual(usage, { inputTokens: 0, totalTokens: 0 })
  assert.equal(retried, 0)
})

test('isAbortFailure：AbortError / signal.aborted 识别为主动取消', () => {
  assert.equal(isAbortFailure(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }), {}), true)
  assert.equal(isAbortFailure(null, { signal: { aborted: true } }), true)
  assert.equal(isAbortFailure(new Error('Internal Server Error'), {}), false)
})

test('attachCompactionFallback：主动取消不降级重试', async () => {
  let retried = 0
  const ctx = fakeCtx(async function* () { retried++; yield* textChunks })
  const warned = []
  attachCompactionFallback(ctx, {}, { warn: (m) => warned.push(m) })
  const abortErr = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
  await assert.rejects(
    collect(ctx.listener(
      { purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 65536 },
      async function* () { throw abortErr },
    )),
    /aborted/,
  )
  assert.equal(retried, 0)
  assert.equal(warned.length, 0)
})

test('findJsonIssue：精确检出各类非法值并给出字段路径', () => {
  assert.equal(findJsonIssue({ a: { b: 'ok' }, list: [1, null, true] }), null)
  // 非循环的共享引用合法（与 walkJsonValue 的 ancestors 语义一致）
  const shared = { x: 1 }
  assert.equal(findJsonIssue({ a: shared, b: shared }), null)

  assert.match(findJsonIssue({ rawOutput: [{ type: 'text', signature: undefined }] }), /data\.rawOutput\[0\]\.signature: 非法类型 undefined/)
  assert.match(findJsonIssue({ usage: { totalTokens: NaN } }), /data\.usage\.totalTokens: 非有限数字/)
  assert.match(findJsonIssue({ v: -0 }), /data\.v: -0/)
  assert.match(findJsonIssue({ fn: () => {} }), /data\.fn: 非法类型 function/)
  class Box { constructor() { this.x = 1 } }
  assert.match(findJsonIssue({ box: new Box() }), /data\.box: 非 plain 原型/)
  const nonEnum = {}
  Object.defineProperty(nonEnum, 'hidden', { value: 1, enumerable: false })
  assert.match(findJsonIssue({ obj: nonEnum }), /含不可枚举键 "hidden"/)
  const withSym = { [Symbol('s')]: 1 }
  assert.match(findJsonIssue({ obj: withSym }), /含 symbol 键/)
  const sparse = [1]; sparse.length = 3; sparse[2] = 2
  assert.match(findJsonIssue({ arr: sparse }), /数组含多余键|稀疏数组空位/)
  const extraArr = [1]; extraArr.foo = 'bar'
  assert.match(findJsonIssue({ arr: extraArr }), /数组含多余键/)
  const circ = {}; circ.self = circ
  assert.match(findJsonIssue({ c: circ }), /循环引用/)
})

test('losslessJson："__proto__" 键作为普通数据属性写入，不改变输出原型', () => {
  const input = JSON.parse('{"__proto__":{"polluted":true},"ok":1}')
  const out = losslessJson(input)
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
  assert.equal(out.polluted, undefined)
  assert.equal(findJsonIssue(out), null)
  assert.equal(findJsonIssue(losslessJson({ a: undefined, b: NaN, c: [1, , 3] })), null)
})

/** 模拟 DSH SessionStore.append 的严格 snapshotJsonValue 校验。 */
function fakeSession(id, log) {
  return {
    id,
    appended: [],
    append(type, data, opts) {
      if (findJsonIssue(data)) throw new Error(`session event "${type}" carries non-JSON-serializable data`)
      this.appended.push({ type, data, opts })
      log.push({ type, data, opts })
      return { type, data, seq: this.appended.length }
    },
  }
}

test('attachSummaryAppendGuard：写入前兜底洗净 compaction/summary 并记录字段路径，dispose 恢复原方法', () => {
  const logs = []
  const s1 = fakeSession('s1', logs)
  const originalAppend = s1.append
  const service = { list: () => [s1] }
  const ctx = { get: (name) => (name === 'sessions' ? service : undefined) }
  const warned = []

  const guard = attachSummaryAppendGuard(ctx, { warn: (m) => warned.push(m) })
  assert.notEqual(s1.append, originalAppend)

  // 正常写入：原样透传、无 warn
  const okData = { summary: [{ type: 'text', text: 'hi' }] }
  s1.append('compaction/summary', okData)
  assert.equal(logs[0].data, okData)
  assert.equal(warned.length, 0)

  // 脏字段（block 上混入 undefined 键 + usage NaN）：兜底洗净、不抛错、记录精确路径
  const dirty = {
    summary: [{ type: 'text', text: '摘要', signature: undefined }],
    rawOutput: [{ type: 'text', text: '摘要' }],
    usage: { inputTokens: 10, totalTokens: NaN },
  }
  const res = s1.append('compaction/summary', dirty, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 5 } })
  assert.equal(res.seq, 2)
  assert.equal(findJsonIssue(logs[1].data), null)
  assert.deepEqual(logs[1].opts, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 5 } })
  assert.equal(warned.length, 1)
  assert.match(warned[0], /summary\[0\]\.signature/)
  assert.ok(readFileSync(compactionDiagLogPath(), 'utf8').includes('summary[0].signature'))

  // 其它事件类型不做任何干预（即便脏也原样交给原 append 报错）
  assert.throws(() => s1.append('compaction/end', { err: undefined }), /non-JSON-serializable/)
  assert.throws(() => s1.append('user/message', { v: NaN }), /non-JSON-serializable/)

  // dispose 恢复原型原方法，脏数据重新抛错
  guard.dispose()
  assert.equal(s1.append, originalAppend)
  assert.throws(() => s1.append('compaction/summary', dirty), /non-JSON-serializable/)
})

test('attachCompactionFallback：压缩流进入时兜底包住新出现的 session', async () => {
  const logs = []
  const s1 = fakeSession('late', logs)
  const list = []
  const base = fakeCtx(async function* () { yield* textChunks })
  const ctx = {
    on: base.on,
    get listener() { return base.listener },
    llm: base.llm,
    get: (name) => (name === 'sessions' ? { list: () => list } : undefined),
  }
  const dispose = attachCompactionFallback(ctx, {}, { warn() {} })
  assert.equal(findJsonIssue({ a: 1 }), null)
  // 守卫挂载后、流触发前，session 才进入 store
  list.push(s1)
  const gen = ctx.listener(
    { purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 65536 },
    async function* () { yield* textChunks },
  )
  await collect(gen)
  assert.doesNotThrow(() => s1.append('compaction/summary', { usage: { totalTokens: -0 } }))
  dispose()
})

test('attachCompactionFallback：maxTokens 为 NaN/未传时原地修正为 65536，上游拿到合法参数', async () => {
  let seenMaxTokens
  const ctx = fakeCtx(async function* () { yield* textChunks })
  const dispose = attachCompactionFallback(ctx, {}, { warn() {} })
  const request = { purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: NaN }
  const gen = ctx.listener(request, async function* () {
    seenMaxTokens = request.maxTokens
    yield* textChunks
  })
  await collect(gen)
  assert.equal(seenMaxTokens, 65536)
  assert.equal(request.maxTokens, 65536)
  dispose()
})

test('attachCompactionFallback：request 被冻结无法原地改时，克隆重发修复后的请求且能正常降级 Pro', async () => {
  const seen = []
  const adapterStream = (req) => (async function* () {
    seen.push([req.model, req.maxTokens])
    if (req.model === 'deepseek-flash') {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'DeepSeek Messages transport failed' } } }
      return
    }
    yield* textChunks
  })()
  const base = fakeCtx()
  let wrappedListener
  const ctx = {
    on(name, fn) { if (name === 'llm/stream') wrappedListener = fn; return () => {} },
    get listener() { return wrappedListener },
    llm: { stream: (req) => wrappedListener(req, () => adapterStream(req)) },
  }
  const dispose = attachCompactionFallback(ctx, {}, { warn() {} })
  const frozen = Object.freeze({ purpose: 'compaction', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: NaN })
  const out = await collect(ctx.listener(frozen, () => adapterStream(frozen)))
  assert.deepEqual(out.filter((c) => c.type === 'block-end').map((c) => c.block.text), ['这是摘要内容'])
  assert.deepEqual(seen, [['deepseek-flash', 65536], ['deepseek-v4-pro', 65536]])
  dispose()
})

test('describeStreamFailure：finish:error 提取 failure.message 而不是笼统「无可见文本」', () => {
  assert.equal(
    describeStreamFailure([{ type: 'finish', reason: { kind: 'error', failure: { message: 'DeepSeek Messages transport failed' } } }], undefined),
    'finish:error DeepSeek Messages transport failed（无可见文本）',
  )
  assert.equal(describeStreamFailure([], new Error('boom')), 'boom')
})
