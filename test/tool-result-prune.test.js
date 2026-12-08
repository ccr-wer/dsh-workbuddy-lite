/**
 * 工具结果剪枝的单测。
 *
 * 重点不是「能不能剪短」，而是三件事：
 *   1. 纯函数：同样的输入永远同样的字节（前缀缓存全靠这个）；
 *   2. 不劈代理对：按 Unicode 码点切，emoji 不能被切成两半；
 *   3. 没超预算就**原样返回原对象**，不能因为「顺手复制一份」把前缀改掉。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PRUNE_MARKER, PRUNE_DEFAULTS, resolvePruneConfig, codePointLength,
  pruneToolContent, pruneMessages,
} from '../lib/tool-result-prune.js'
import { guardAdapter } from '../lib/usage-guard.js'

const CONFIG = resolvePruneConfig({ thresholdChars: 100, headChars: 40, tailChars: 20 })

const textBlock = (text) => ({ type: 'text', text })
const toolMessage = (text, extra = {}) => ({ role: 'tool', toolCallId: 'c1', content: [textBlock(text)], ...extra })

test('resolvePruneConfig：默认预算只剪异常值，且自身必须合法', () => {
  // 默认比 dsh 的 pruner（8192/4096/1024）宽松：只剪 0.7% 的异常大结果，
  // 8K～16K 这一档（正常的大文件读取）不动。
  assert.deepEqual({ ...resolvePruneConfig() }, { thresholdChars: 16384, headChars: 12288, tailChars: 4000 })
  assert.deepEqual({ ...PRUNE_DEFAULTS }, { thresholdChars: 16384, headChars: 12288, tailChars: 4000 })
  // 返回的是冻结对象，避免运行期被改掉
  assert.ok(Object.isFrozen(resolvePruneConfig()))
  // 默认值本身必须过「头 + 标记 + 尾 ≤ 阈值」这道校验（改默认值时最容易踩的坑）
  const { thresholdChars, headChars, tailChars } = PRUNE_DEFAULTS
  assert.ok(headChars + PRUNE_MARKER.length + tailChars <= thresholdChars, '默认预算自相矛盾')
})

test('resolvePruneConfig：坏配置直接拒绝，不悄悄修正', () => {
  assert.throws(() => resolvePruneConfig({ thresholdChars: 0 }), /thresholdChars 必须大于 0/)
  assert.throws(() => resolvePruneConfig({ headChars: -1 }), /headChars 必须是非负整数/)
  assert.throws(() => resolvePruneConfig({ headChars: 1.5 }), /headChars 必须是非负整数/)
  assert.throws(() => resolvePruneConfig({ unknown: 1 }), /不认识的配置项/)
  // 头 + 标记 + 尾 超过阈值 → 剪完还是超预算，必须拒绝
  assert.throws(() => resolvePruneConfig({ thresholdChars: 50, headChars: 40, tailChars: 40 }), /不能超过 thresholdChars/)
})

test('codePointLength：按码点数，不是 UTF-16 长度', () => {
  assert.equal(codePointLength('abc'), 3)
  assert.equal(codePointLength('🐳'), 1)
  assert.equal('🐳'.length, 2, '前置：UTF-16 下是 2')
})

test('pruneToolContent：没超预算返回 null（调用方保持原对象）', () => {
  assert.equal(pruneToolContent([textBlock('短内容')], CONFIG), null)
  // 正好等于阈值也算「没超」
  assert.equal(pruneToolContent([textBlock('x'.repeat(100))], CONFIG), null)
  assert.equal(pruneToolContent([], CONFIG), null)
  assert.equal(pruneToolContent(undefined, CONFIG), null)
})

test('pruneToolContent：超预算挖掉中段，保留头 40 + 尾 20', () => {
  const head = 'H'.repeat(40)
  const middle = 'M'.repeat(200)
  const tail = 'T'.repeat(20)
  const pruned = pruneToolContent([textBlock(head + middle + tail)], CONFIG)
  assert.ok(pruned, '应该被剪')
  assert.equal(pruned.length, 1)
  assert.equal(pruned[0].text, head + PRUNE_MARKER + tail)
  assert.ok(pruned[0].text.length < head.length + middle.length + tail.length)
})

test('pruneToolContent：非文本块原样保留、也不计入长度', () => {
  const image = { type: 'image', source: { kind: 'ref', id: 'x' } }
  const pruned = pruneToolContent([image, textBlock('y'.repeat(300)), image], CONFIG)
  assert.ok(pruned)
  assert.deepEqual(pruned.filter((b) => b.type === 'image'), [image, image], '图片块引用不变、顺序不变')
  assert.match(pruned[1].text, /^y{40}\n\n\[\.\.\. tool result middle pruned \.\.\.\]\n\ny{20}$/)
})

test('pruneToolContent：多个文本块被当成一条连续字符流来切', () => {
  // 三块各 100 字符：头 40 落在第一块内，尾 20 落在第三块末尾
  const blocks = [textBlock('a'.repeat(100)), textBlock('b'.repeat(100)), textBlock('c'.repeat(100))]
  const pruned = pruneToolContent(blocks, CONFIG)
  assert.ok(pruned)
  // 中间整块被挖空后不保留空块，所以只剩两块（和 dsh 的 pruner 一致）
  assert.equal(pruned.length, 2)
  assert.equal(pruned[0].text, 'a'.repeat(40) + PRUNE_MARKER, '头在第一块，标记也在这里')
  assert.equal(pruned[1].text, 'c'.repeat(20))
  assert.equal(pruned.filter((b) => b.text.includes(PRUNE_MARKER)).length, 1, '标记只能出现一次')
})

test('pruneToolContent：不会把代理对劈成半个', () => {
  // 全部是 4 字节 emoji，头 40 码点 / 尾 20 码点都必须落在字符边界上
  const pruned = pruneToolContent([textBlock('🐳'.repeat(200))], CONFIG)
  assert.ok(pruned)
  const kept = pruned[0].text.replace(PRUNE_MARKER, '')
  // 每个字符仍是完整的 emoji：长度能被 2 整除，且不含孤立代理项
  assert.equal(kept.length % 2, 0)
  assert.equal(codePointLength(kept), 60)
  assert.doesNotMatch(kept, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
})

test('pruneToolContent：是纯函数，同样输入字节完全一样', () => {
  const blocks = [textBlock('z'.repeat(500))]
  const a = pruneToolContent(blocks, CONFIG)
  const b = pruneToolContent(blocks, CONFIG)
  assert.deepEqual(a, b)
  // 原对象没被改动
  assert.equal(blocks[0].text.length, 500)
})

test('pruneMessages：只动 tool 消息，其余原样；无改动时返回原数组引用', () => {
  const user = { role: 'user', content: [textBlock('u'.repeat(500))] }
  const assistant = { role: 'assistant', content: [textBlock('a'.repeat(500))] }
  const shortTool = toolMessage('短')
  const longTool = toolMessage('t'.repeat(300))

  const input = [user, assistant, shortTool, longTool]
  const out = pruneMessages(input, CONFIG)

  assert.notEqual(out, input, '有改动就换新数组')
  assert.equal(out[0], user, 'user 消息引用不变')
  assert.equal(out[1], assistant, 'assistant 消息引用不变')
  assert.equal(out[2], shortTool, '没超预算的 tool 消息引用不变')
  assert.notEqual(out[3], longTool)
  assert.match(out[3].content[0].text, /pruned/)
  assert.equal(out[3].toolCallId, 'c1', '其余字段原样保留')
  assert.equal(longTool.content[0].text.length, 300, '原消息没被就地改写')

  // 全都短 → 返回同一个数组引用，上层可以据此跳过复制
  const untouched = [user, shortTool]
  assert.equal(pruneMessages(untouched, CONFIG), untouched)
  assert.equal(pruneMessages(undefined, CONFIG), undefined)
})

test('pruneMessages：已经是 dsh 剪过的内容会原样放行（不出现两套省略号）', () => {
  const already = toolMessage('H'.repeat(40) + PRUNE_MARKER + 'T'.repeat(20))
  const out = pruneMessages([already], CONFIG)
  assert.equal(out, out, 'no-op')
  assert.equal(out[0], already)
})

test('guardAdapter：出站前真的把超长工具结果剪掉，且两个入口都覆盖', async () => {
  const seen = []
  const adapter = {
    stream(options) {
      seen.push(options.messages)
      return (async function* () { /* 空流 */ })()
    },
    prepareCall() {
      return Promise.resolve({
        stream: (options) => {
          seen.push(options.messages)
          return (async function* () { /* 空流 */ })()
        },
      })
    },
  }
  const guarded = guardAdapter(adapter, { prepareMessages: (messages) => pruneMessages(messages, CONFIG) })
  const messages = [{ role: 'user', content: [textBlock('hi')] }, toolMessage('q'.repeat(400))]

  for await (const _ of guarded.stream({ messages })) { /* 消费掉 */ }
  const prepared = await guarded.prepareCall('p', 'm', undefined)
  for await (const _ of prepared.stream({ messages })) { /* 消费掉 */ }

  assert.equal(seen.length, 2)
  for (const sent of seen) {
    assert.match(sent[1].content[0].text, /pruned/, 'stream 与 prepareCall 两条路都要剪')
    assert.equal(sent[0].content[0].text, 'hi')
  }
  assert.equal(messages[1].content[0].text.length, 400, '原始 options 没被就地改写')
})

test('guardAdapter：没传 prepareMessages 时行为不变', async () => {
  const seen = []
  const adapter = {
    stream(options) {
      seen.push(options.messages)
      return (async function* () {})()
    },
  }
  const guarded = guardAdapter(adapter)
  const messages = [toolMessage('q'.repeat(400))]
  for await (const _ of guarded.stream({ messages })) { /* 消费掉 */ }
  assert.equal(seen[0], messages, '原样透传，连对象都不换')
})

test('剪枝幂等：同一份预算跑两遍，第二遍必须原样放行', () => {
  // 出站前每轮都会跑一次这个变换，所以它必须幂等：剪过的内容再进来不能再被剪
  // （否则每轮字节都在变，前缀缓存永远打不中）。
  const original = [textBlock('x'.repeat(60_000))]
  const ours = pruneToolContent(original, resolvePruneConfig())
  assert.ok(ours)
  assert.equal(pruneToolContent(ours, resolvePruneConfig()), null, '已经剪过的内容必须原样放行')
})

test('剪枝：预算比宿主宽松时，宿主再剪一次会真的改变字节（一次性代价，已知取舍）', () => {
  // 默认预算（16384/12288/4000）比 dsh 的（8192/4096/1024）宽松，所以宿主 compaction
  // 时会把我们保留的那一段再剪短。这一次前缀会变、要重读一次 —— 这是「不伤质量」
  // 换来的代价，不是 bug。想要零成本就把预算调回和宿主一致。
  const original = [textBlock('x'.repeat(60_000))]
  const ours = pruneToolContent(original, resolvePruneConfig())
  const hostBudget = resolvePruneConfig({ thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
  const host = pruneToolContent(ours, hostBudget)
  assert.ok(host, '宿主预算更紧，会再剪一次')
  assert.ok(measure(host) < measure(ours), '宿主剪完更短')
})

/** 量一段内容的字符数（测试内部用）。 */
function measure(blocks) {
  return blocks.reduce((sum, block) => sum + (block?.type === 'text' ? block.text.length : 0), 0)
}
