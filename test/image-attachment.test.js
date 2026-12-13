/**
 * 图片附件取字节的回归测试。
 *
 * 锁的是三条规则：
 *   1. 历史图读不到 → 返回 null，调用方换文字占位，整轮不失败
 *   2. 本轮新发的图读不到 → 抛错，让人重新附加（悄悄丢掉更糟）
 *   3. 绝不静默发空 data URL
 *
 * 另外锁读取顺序：优先 readImageRequest 压缩版，投影不可用时退回原图。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  hasImageReader,
  imageToDataUrl,
  latestUserImages,
  UNREADABLE_IMAGE_NOTE,
} from '../lib/image-attachment.js'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])

class FakeLlmError extends Error {
  constructor(message, code, options) {
    super(message, { cause: options?.cause })
    this.name = 'LlmError'
    this.code = code
  }
}

const ref = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: PNG.length, width: 1920, height: 1200 }
const strict = { LlmError: FakeLlmError, optional: false }

test('优先用 readImageRequest 的压缩版本，并传入 adapter 决定的 target', async () => {
  const calls = []
  const store = {
    readImage() { throw new Error('不该走原图读取') },
    async readImageRequest(r, target, signal) {
      calls.push({ r, target, signal })
      return { data: JPEG, mediaType: 'image/jpeg', bytes: JPEG.length, width: 768, height: 480 }
    },
  }
  const signal = new AbortController().signal
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, {
    LlmError: FakeLlmError,
    provider: 'sub:x',
    model: 'claude-sonnet-4-5',
    imageRequestTarget: () => ({ width: 768, height: 480, maxBytes: 200_000 }),
    signal,
  })

  assert.equal(url, 'data:image/jpeg;base64,/9j/4A==')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].r, ref)
  assert.deepEqual(calls[0].target, { width: 768, height: 480, maxBytes: 200_000 })
  assert.equal(calls[0].signal, signal)
})

test('服务没实现投影 → 退回 readImage 原图', async () => {
  const store = {
    async readImageRequest() {
      const e = new Error('not implemented')
      e.code = 'ATTACHMENT_PROJECTION_UNSUPPORTED'
      throw e
    },
    async readImage() { return { ref, data: PNG } },
  }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.equal(url, 'data:image/png;base64,iVBORw==')
})

test('老服务只有 readImage → 直接读原图', async () => {
  const store = { async readImage() { return { ref, data: PNG } } }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.equal(url, 'data:image/png;base64,iVBORw==')
})

/* ── 规则 1：历史图读不到就跳过 ─────────────────────────────────── */

test('历史图引用无效（INVALID_ATTACHMENT_REF）→ 返回 null 并回调 onSkip，不抛错', async () => {
  const store = {
    async readImageRequest() {
      const e = new Error('bad ref')
      e.code = 'INVALID_ATTACHMENT_REF'
      throw e
    },
    readImage() { throw new Error('不该再试原图') },
  }
  const skipped = []
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, {
    LlmError: FakeLlmError,
    onSkip: (block, reason) => skipped.push({ block, reason }),
  })
  assert.equal(url, null)
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0].reason, 'INVALID_ATTACHMENT_REF')
})

test('历史图离载（offloaded）→ 直接 null，不读也不报错', async () => {
  let read = 0
  const store = {
    readImage() { read += 1; throw new Error('不该读') },
    readImageRequest() { read += 1; throw new Error('不该读') },
  }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref, offloaded: true }, { LlmError: FakeLlmError })
  assert.equal(url, null)
  assert.equal(read, 0)
})

test('历史图空字节 → null，不静默发空图', async () => {
  const store = { async readImage() { return { ref, data: new Uint8Array() } } }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.equal(url, null)
})

test('没有附件服务（纯 CLI）→ 历史图降级 null', async () => {
  const url = await imageToDataUrl(undefined, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.equal(url, null)
})

test('ref 缺失 → 历史图降级 null', async () => {
  const store = { async readImage() { throw new Error('不该读') } }
  const url = await imageToDataUrl(store, { type: 'image' }, { LlmError: FakeLlmError })
  assert.equal(url, null)
})

/* ── 规则 2：本轮新发的图必须报错 ───────────────────────────────── */

test('本轮新图引用无效 → 抛 IMAGE_UNAVAILABLE，提示重新附加', async () => {
  const store = {
    async readImageRequest() {
      const e = new Error('bad ref')
      e.code = 'INVALID_ATTACHMENT_REF'
      throw e
    },
  }
  await assert.rejects(
    () => imageToDataUrl(store, { type: 'image', attachment: ref }, strict),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_UNAVAILABLE' && e.message.includes('重新附加'),
  )
})

test('本轮新图离载 → IMAGE_OFFLOAD_REQUIRED', async () => {
  const store = { async readImage() { return { ref, data: PNG } } }
  await assert.rejects(
    () => imageToDataUrl(store, { type: 'image', attachment: ref, offloaded: true }, strict),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_OFFLOAD_REQUIRED',
  )
})

test('本轮新图空字节 → IMAGE_UNAVAILABLE', async () => {
  const store = { async readImage() { return { ref, data: new Uint8Array() } } }
  await assert.rejects(
    () => imageToDataUrl(store, { type: 'image', attachment: ref }, strict),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_UNAVAILABLE',
  )
})

test('没有附件服务 → 严格模式报错并提示更新 DSH', async () => {
  await assert.rejects(
    () => imageToDataUrl(undefined, { type: 'image', attachment: ref }, strict),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_UNAVAILABLE' && e.message.includes('DSH'),
  )
})

/* ── 读取顺序与兜底细节 ────────────────────────────────────────── */

test('投影返回空字节但原图可用 → 退回原图', async () => {
  const store = {
    async readImageRequest() { return { data: new Uint8Array(), mediaType: 'image/png' } },
    async readImage() { return { ref, data: PNG } },
  }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.equal(url, 'data:image/png;base64,iVBORw==')
})

test('没有 target 决策函数时用保守默认值，不会抛错', async () => {
  let seen
  const store = {
    async readImageRequest(r, target) { seen = target; return { data: PNG, mediaType: 'image/png' } },
    readImage() { throw new Error('不该走原图') },
  }
  await imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.deepEqual(seen, { width: 1568, height: 1568, maxBytes: 1_000_000 })
})

test('imageRequestTarget 抛错时回落默认 target，不中断读图', async () => {
  const store = { async readImageRequest() { return { data: PNG, mediaType: 'image/png' } } }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, {
    LlmError: FakeLlmError,
    imageRequestTarget: () => { throw new Error('boom') },
  })
  assert.equal(url, 'data:image/png;base64,iVBORw==')
})

/* ── 辅助函数 ──────────────────────────────────────────────────── */

test('hasImageReader：有压缩版读取也算能读图', () => {
  assert.equal(hasImageReader(undefined), false)
  assert.equal(hasImageReader({}), false)
  assert.equal(hasImageReader({ readImage() {} }), true)
  assert.equal(hasImageReader({ readImageRequest() {} }), true)
})

test('latestUserImages 只取最后一条 user 消息里的图', () => {
  const old1 = { type: 'image', attachment: { attachmentId: 'a' } }
  const old2 = { type: 'image', attachment: { attachmentId: 'b' } }
  const fresh = { type: 'image', attachment: { attachmentId: 'c' } }
  const messages = [
    { role: 'user', content: [old1] },
    { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
    { role: 'user', content: [old2] },
    { role: 'user', content: [{ type: 'text', text: '再看这张' }, fresh] },
  ]
  const set = latestUserImages(messages)
  assert.equal(set.has(fresh), true)
  assert.equal(set.has(old1), false)
  assert.equal(set.has(old2), false)
  assert.equal(set.size, 1)
})

test('latestUserImages：没有 user 消息时返回空集合', () => {
  assert.equal(latestUserImages([]).size, 0)
  assert.equal(latestUserImages([{ role: 'assistant', content: [{ type: 'text', text: 'x' }] }]).size, 0)
})

test('占位文案说明「读取失败」而不是「已省略」，模型才能区分', () => {
  assert.match(UNREADABLE_IMAGE_NOTE, /读取失败/)
  assert.match(UNREADABLE_IMAGE_NOTE, /重新附加/)
  assert.doesNotMatch(UNREADABLE_IMAGE_NOTE, /已省略/)
})
