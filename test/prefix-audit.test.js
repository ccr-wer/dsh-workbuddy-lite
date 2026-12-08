/**
 * 前缀审计脚本的单测。
 *
 * 这个脚本的价值全在「算得对」：如果它把「换模型」算成「前缀失效」，或者把
 * compaction 边界上系统提示词被清空再重发算成「内容变了」，报告就会天天报警，
 * 真的问题反而被淹没。所以这里把几种情况都钉死。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import {
  firstDiffIndex, normalizeModelName, onlyModelNameChanged,
  decompressFrames, auditEvents,
} from '../scripts/prefix-audit.js'

const MODEL_LINE = (name) => `You are a coding agent powered by the ${name} model.`

test('firstDiffIndex：首个不同字符的位置', () => {
  assert.equal(firstDiffIndex('abc', 'abc'), 3, '完全相同返回长度')
  assert.equal(firstDiffIndex('abc', 'abd'), 2)
  assert.equal(firstDiffIndex('abc', 'xbc'), 0)
  assert.equal(firstDiffIndex('abc', 'abcd'), 3, '一个是另一个的前缀')
  assert.equal(firstDiffIndex('', 'abc'), 0)
})

test('normalizeModelName：抹平模型名，且不靠补齐长度（补齐会造假差异）', () => {
  const a = normalizeModelName(MODEL_LINE('deepseek-v4.1-flash'))
  const b = normalizeModelName(MODEL_LINE('hy4flash'))
  assert.equal(a, b, '抹平之后必须完全相等')
  assert.match(a, /<model>/)
  // 没有尾部空格差异
  assert.equal(a.trimEnd(), a)
})

test('onlyModelNameChanged：只差模型名才算换模型', () => {
  assert.equal(onlyModelNameChanged(MODEL_LINE('a'), MODEL_LINE('b')), true)
  assert.equal(onlyModelNameChanged(MODEL_LINE('a'), `${MODEL_LINE('a')}\n多一行`), false)
  assert.equal(onlyModelNameChanged('same', 'same'), false, '完全一样不算「变了」')
})

test('decompressFrames：多帧 zstd 要全部解开（只解第一帧是最常见的坑）', () => {
  const frames = ['{"a":1}\n', '{"b":2}\n', '{"c":3}\n'].map((s) => zstdCompressSync(Buffer.from(s, 'utf8')))
  const text = decompressFrames(Buffer.concat(frames))
  assert.equal(text, '{"a":1}\n{"b":2}\n{"c":3}\n')
})

test('decompressFrames：半截帧不影响其余部分', () => {
  const good = zstdCompressSync(Buffer.from('{"ok":true}\n', 'utf8'))
  const broken = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02])
  const text = decompressFrames(Buffer.concat([good, broken]))
  assert.equal(text, '{"ok":true}\n')
})

/** 造一个最小事件流。 */
function events({ systems = [], toolKeys = [], rewrites = 0, turns = 1, steps = 1 }) {
  const list = []
  let seq = 1
  for (let i = 0; i < turns; i += 1) list.push({ type: 'turn/start', seq: seq++, data: { turn: i + 1 } })
  for (let i = 0; i < steps; i += 1) list.push({ type: 'step/start', seq: seq++, data: { turn: 1, step: i + 1 } })
  for (const item of systems) {
    list.push({ type: 'system/message', seq: seq++, data: { turn: item.turn, message: { role: 'system', content: [{ type: 'text', text: item.text }] } } })
  }
  for (const key of toolKeys) {
    list.push({ type: 'request/header', seq: seq++, data: { turn: 1, header: { tools: key } } })
  }
  for (let i = 0; i < rewrites; i += 1) {
    list.push({ type: 'compaction/prune', seq: seq++, data: { shadowedSeqs: [i], shadowedTokenCount: 100 } })
  }
  return list
}

test('auditEvents：只差模型名不计入「内容变了」', () => {
  const report = auditEvents(events({
    systems: [
      { turn: 1, text: `头部内容${MODEL_LINE('a')}` },
      { turn: 2, text: `头部内容${MODEL_LINE('b')}` },
    ],
  }))
  assert.equal(report.systemChanges.length, 1)
  assert.equal(report.systemChanges[0].cause, 'model-switch')
  assert.equal(report.modelSwitches, 1)
  assert.equal(report.earliestSystemDiff, null, '换模型不该产生「最靠前差异位置」')
  assert.equal(report.lostTokensFromSystem, 0, '换模型不算前缀纪律的账')
})

test('auditEvents：compaction 边界上的「清空再重发」不算内容变化', () => {
  const full = '一整段系统提示词'.repeat(20)
  const report = auditEvents(events({
    systems: [
      { turn: 1, text: full },
      { turn: 2, text: '' },
      { turn: 3, text: full },
    ],
  }))
  assert.deepEqual(report.systemChanges.map((c) => c.cause), ['boundary', 'boundary'])
  assert.equal(report.earliestSystemDiff, null)
  assert.equal(report.lostTokensFromSystem, 0)
})

test('auditEvents：内容真的变了，算出「从第几个字符开始失效」', () => {
  const head = 'A'.repeat(1000)
  const report = auditEvents(events({
    systems: [
      { turn: 1, text: `${head}旧内容` },
      { turn: 2, text: `${head}新内容` },
    ],
  }))
  assert.equal(report.systemChanges.length, 1)
  assert.equal(report.systemChanges[0].cause, 'content')
  assert.equal(report.systemChanges[0].diffAt, 1000, '前 1000 字符仍可命中')
  assert.equal(report.earliestSystemDiff, 1000)
  assert.equal(report.systemChanges[0].lostChars, 1003 - 1000, '只丢变动点之后的部分')
})

test('auditEvents：工具声明变化与历史改写各自计数', () => {
  const report = auditEvents(events({
    toolKeys: [[{ name: 'a' }], [{ name: 'a' }], [{ name: 'a' }, { name: 'b' }]],
    rewrites: 3,
  }))
  assert.equal(report.toolVersions, 3)
  assert.equal(report.toolChanges.length, 1, '只有真的变了才算一次')
  assert.equal(report.rewrites.length, 3)
  assert.equal(report.shadowedTokens, 300)
})

test('auditEvents：空事件流不炸', () => {
  const report = auditEvents([])
  assert.equal(report.turns, 0)
  assert.equal(report.systemVersions, 0)
  assert.equal(report.earliestSystemDiff, null)
  assert.deepEqual(report.rewrites, [])
})
