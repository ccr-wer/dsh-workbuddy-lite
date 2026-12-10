/**
 * 图片附件取字节的回归测试。
 *
 * 这里锁的行为都是修 bug 时踩过的坑：
 *   - 以前拿不到字节会静默发空 data URL，上游只看到「空占位符 image.png」；
 *   - 以前订阅路径没检查 offloaded，被离载的图也会硬发；
 *   - 以前只读原始大图，部分上游拒收/截断；官方走 readImageRequest 压缩版。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { imageToDataUrl } from '../lib/image-attachment.js'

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
    imageRequestTarget: (p, m, img) => ({ width: 768, height: 480, maxBytes: 200_000 }),
    signal,
  })

  assert.equal(url, 'data:image/jpeg;base64,/9j/4A==')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].r, ref)
  assert.deepEqual(calls[0].target, { width: 768, height: 480, maxBytes: 200_000 })
  assert.equal(calls[0].signal, signal)
})

test('服务没实现投影 → 退回 readImage 原图，仍给出真实字节', async () => {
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

test('offloaded 的图明确报错，不硬发占位图', async () => {
  const store = {
    readImage() { throw new Error('不该读离载图') },
    readImageRequest() { throw new Error('不该投影离载图') },
  }
  await assert.rejects(
    () => imageToDataUrl(store, { type: 'image', attachment: ref, offloaded: true }, { LlmError: FakeLlmError }),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_OFFLOAD_REQUIRED' && e.message.includes('重新附加'),
  )
})

test('readImage 返回空字节 → 报 IMAGE_UNAVAILABLE，不再静默发空图', async () => {
  const store = { async readImage() { return { ref, data: new Uint8Array() } } }
  await assert.rejects(
    () => imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError }),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_UNAVAILABLE',
  )
})

test('readImage 完全没返回 data → 同样报错（老 bug 的复现路径）', async () => {
  const store = { async readImage() { return { ref } } }
  await assert.rejects(
    () => imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError }),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_UNAVAILABLE',
  )
})

test('投影返回空字节但原图可用 → 退回原图', async () => {
  const store = {
    async readImageRequest() { return { data: new Uint8Array(), mediaType: 'image/png' } },
    async readImage() { return { ref, data: PNG } },
  }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.equal(url, 'data:image/png;base64,iVBORw==')
})

test('投影返回 NOT_FOUND 这类硬错误 → 直接报，不退回原图掩盖', async () => {
  const store = {
    async readImageRequest() {
      const e = new Error('missing')
      e.code = 'ATTACHMENT_NOT_FOUND'
      throw e
    },
    readImage() { throw new Error('不该走到这里') },
  }
  await assert.rejects(
    () => imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError }),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_UNAVAILABLE',
  )
})

test('没有附件服务 → 报 IMAGE_UNAVAILABLE，提示更新 DSH', async () => {
  await assert.rejects(
    () => imageToDataUrl(undefined, { type: 'image', attachment: ref }, { LlmError: FakeLlmError }),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_UNAVAILABLE' && e.message.includes('DSH'),
  )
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
