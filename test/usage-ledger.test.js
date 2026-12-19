import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { createUsageLedger, localDateKey, scanZstdFrames } from '../lib/usage-ledger.js'

const frameOf = (events) => zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'))

const msg = (time, provider, model, usage) => ({
  type: 'assistant/message',
  time,
  data: {
    message: { role: 'assistant', source: { kind: 'model', provider, model } },
    ...(usage ? { usage } : {}),
  },
})

const usage = (input, output, cacheRead) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadTokens: cacheRead,
  totalTokens: input + output,
})

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h, 0, 0).getTime()

test('scanZstdFrames：拼接多帧能全部定位，残缺尾帧被忽略', () => {
  const f1 = frameOf([{ type: 'a' }])
  const f2 = frameOf([{ type: 'b' }])
  const torn = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00])
  const buf = Buffer.concat([f1, f2, torn])
  const { frames, tornStart } = scanZstdFrames(buf)
  assert.equal(frames.length, 2)
  assert.equal(frames[0].start, 0)
  assert.equal(frames[0].end, f1.length)
  assert.equal(frames[1].start, f1.length)
  assert.equal(frames[1].end, f1.length + f2.length)
  assert.equal(tornStart, f1.length + f2.length)
})

test('localDateKey：按本地时区切日期', () => {
  assert.equal(localDateKey(new Date(2026, 11, 18, 0, 5).getTime()), '2026-12-18')
  assert.equal(localDateKey(new Date(2026, 11, 18, 23, 55).getTime()), '2026-12-18')
})

test('createUsageLedger：按日 / provider / model 汇总全部 provider（含官方账号与自定义供应商）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  try {
    const sessionsDir = join(dir, 'sessions')
    mkdirSync(join(sessionsDir, 'ws', 'sess-1'), { recursive: true })
    const file = join(sessionsDir, 'ws', 'sess-1', 'session.v4.jsonl.zstd')
    // 官方账号的 usage 口径：inputTokens 不含缓存，totalTokens = input + cacheRead + output
    const officialUsage = (input, output, cacheRead) => ({
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0,
      totalTokens: input + output + cacheRead,
    })
    const frames = Buffer.concat([
      frameOf([
        { type: 'session', version: 4, id: 'sess-1', createdAt: at(2026, 12, 17, 9) },
        msg(at(2026, 12, 17, 10), 'workbuddy', 'deepseek-v4.1-flash', usage(1000, 100, 400)),
        msg(at(2026, 12, 17, 11), 'workbuddy', 'deepseek-v4.1-flash', usage(500, 50, 100)),
      ]),
      frameOf([
        msg(at(2026, 12, 18, 9), 'workbuddy-global', 'hy4flash-free', usage(2000, 200, 1500)),
        msg(at(2026, 12, 18, 10), 'sub:abc', 'claude-sonnet-4-5', usage(300, 30, 100)),
        msg(at(2026, 11, 30, 15), 'trae-cn', 'deepseek-v4.1-flash', usage(700, 70, 0)),
        // DeepSeek 官方登录账号、自定义供应商（ccr1）都要计入
        msg(at(2026, 12, 18, 11), 'deepseek-account', 'deepseek-flash', officialUsage(200, 50, 800)),
        msg(at(2026, 12, 18, 11.5), 'ccr1', 'DeepSeek-V4.1-Flash-1017-Event', officialUsage(400, 20, 600)),
        // 压缩 / 摘要调用（compaction/summary）同样消耗 token，来源在 data.provider/model
        { type: 'compaction/summary', time: at(2026, 12, 18, 11.8), data: { provider: 'deepseek-account', model: 'deepseek-flash', usage: officialUsage(100, 20, 300) } },
        // 没有 usage 的压缩记录跳过
        { type: 'compaction/summary', time: at(2026, 12, 18, 11.9), data: { provider: 'deepseek-account', model: 'deepseek-flash' } },
        // 无 usage / 空 provider 的消息不计入
        msg(at(2026, 12, 18, 12), 'workbuddy', 'hy4flash-free', null),
        msg(at(2026, 12, 18, 12.5), '', 'ghost', usage(999, 99, 0)),
      ]),
    ])
    writeFileSync(file, frames)

    const cacheFile = join(dir, 'usage-cache.json')
    const ledger = createUsageLedger({ sessionsDir, cacheFile, memoryTtlMs: 0 })
    const out = await ledger.collect()
    assert.equal(out.ok, true)
    assert.equal(out.stats.files, 1)
    assert.equal(out.stats.parsedFiles, 1)
    assert.equal(out.stats.reusedFiles, 0)
    assert.ok(existsSync(cacheFile))

    const find = (date, provider, model) => out.rows.find((r) => r.date === date && r.provider === provider && r.model === model)
    // inputTokens 统一归一为「未命中缓存的输入」：提示侧 1500，其中缓存命中 500
    assert.deepEqual(
      { ...find('2026-12-17', 'workbuddy', 'deepseek-v4.1-flash') },
      {
        date: '2026-12-17', provider: 'workbuddy', model: 'deepseek-v4.1-flash',
        requests: 2, inputTokens: 1000, outputTokens: 150, cacheReadTokens: 500, cacheWriteTokens: 0, totalTokens: 1650,
      },
    )
    assert.equal(find('2026-12-18', 'workbuddy-global', 'hy4flash-free').totalTokens, 2200)
    assert.equal(find('2026-12-18', 'sub:abc', 'claude-sonnet-4-5').totalTokens, 330)
    assert.equal(find('2026-11-30', 'trae-cn', 'deepseek-v4.1-flash').totalTokens, 770)

    const official = find('2026-12-18', 'deepseek-account', 'deepseek-flash')
    assert.equal(official.requests, 2, '对话 + 压缩摘要调用都计入')
    assert.equal(official.totalTokens, 1470)
    assert.equal(official.inputTokens, 300, '官方账号 inputTokens 不含缓存，归一后为 200 + 100')
    assert.equal(official.outputTokens, 70)
    assert.equal(official.cacheReadTokens, 1100)
    assert.equal(find('2026-12-18', 'ccr1', 'DeepSeek-V4.1-Flash-1017-Event').totalTokens, 1020)
    assert.equal(out.rows.some((r) => r.provider === ''), false, '空 provider 不应计入')

    // 第二次调用命中文件缓存，不重复解析
    const second = await ledger.collect()
    assert.equal(second.stats.parsedFiles, 0)
    assert.equal(second.stats.reusedFiles, 1)
    assert.equal(second.rows.length, out.rows.length)

    // 追加一帧：只解析新增帧并合并旧数据
    const appended = frameOf([msg(at(2026, 12, 18, 13), 'qoder-cn', 'qwen3-coder', usage(800, 80, 200))])
    writeFileSync(file, Buffer.concat([readFileSync(file), appended]))
    const third = await ledger.collect({ refresh: true })
    assert.equal(third.stats.parsedFiles, 1)
    assert.equal(third.rows.find((r) => r.provider === 'qoder-cn').totalTokens, 880)
    assert.equal(third.rows.find((r) => r.date === '2026-12-17' && r.provider === 'workbuddy').requests, 2, '增量解析必须保留旧帧数据')

    // 末尾残缺帧（正在写入）：不报错、不影响已解析数据
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x00])]))
    const fourth = await ledger.collect({ refresh: true })
    assert.equal(fourth.ok, true)
    assert.equal(fourth.rows.find((r) => r.provider === 'qoder-cn').totalTokens, 880)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createUsageLedger：会话目录不存在时返回空账本', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-empty-'))
  try {
    const ledger = createUsageLedger({ sessionsDir: join(dir, 'nope'), cacheFile: join(dir, 'cache.json'), memoryTtlMs: 0 })
    const out = await ledger.collect()
    assert.equal(out.ok, true)
    assert.deepEqual(out.rows, [])
    assert.equal(out.stats.files, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
