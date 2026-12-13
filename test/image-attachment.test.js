/**
 * 图片附件取字节的回归测试。
 *
 * 锁的是三条规则：
 *   1. 历史图读不到 → 返回 null，调用方换文字占位，整轮不失败
 *   2. 本轮新发的图读不到 → 抛错，让人重新附加（悄悄丢掉更糟）
 *   3. 绝不静默发空 data URL
 *
 * 另外锁读取顺序：先看 block 内联字节（工具生成的图），再走附件服务；
 * 优先 readImageRequest 压缩版，投影不可用时退回原图。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  hasImageReader,
  imageToDataUrl,
  latestUserImages,
  criticalImages,
  toolImages,
  UNREADABLE_IMAGE_NOTE,
  TOOL_IMAGE_NOTE,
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

test('历史图引用无效（INVALID_ATTACHMENT_REF）→ 试过所有回退后返回 null 并回调 onSkip，不抛错', async () => {
  const tried = []
  const store = {
    async readImageRequest() {
      tried.push('project')
      const e = new Error('bad ref')
      e.code = 'INVALID_ATTACHMENT_REF'
      throw e
    },
    async readImage() {
      tried.push('original')
      const e = new Error('bad ref')
      e.code = 'INVALID_ATTACHMENT_REF'
      throw e
    },
  }
  const skipped = []
  // ref 的 hash 不是合法 64 位，磁盘兜底会跳过 —— 模拟"图确实彻底读不到"
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, {
    LlmError: FakeLlmError,
    onSkip: (block, reason) => skipped.push({ block, reason }),
  })
  assert.equal(url, null)
  assert.deepEqual(tried, ['project', 'original'], '投影失败后仍要试原图，不再提前放弃')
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

test('没有附件服务且磁盘也读不到 → 严格模式抛 IMAGE_UNAVAILABLE', async () => {
  // ref 的 hash 非 64 位，磁盘兜底会拒绝，模拟彻底读不到
  await assert.rejects(
    () => imageToDataUrl(undefined, { type: 'image', attachment: ref }, strict),
    (e) => e instanceof FakeLlmError && e.code === 'IMAGE_UNAVAILABLE',
  )
})

test('没有附件服务，但磁盘上有图 → 走磁盘兜底读到（不再直接失败）', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const hash = 'b'.repeat(64)
  const prev = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-nostore-'))
  process.env.DSH_HOME = home
  try {
    const dir = join(home, 'attachments', 'v1', 'objects', hash.slice(0, 2))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, hash), PNG)
    // store = undefined：纯 CLI / 服务名变更，也要能从磁盘读出来
    const url = await imageToDataUrl(undefined, {
      type: 'image', attachment: { attachmentId: `sha256:${hash}`, mediaType: 'image/png' },
    }, { LlmError: FakeLlmError })
    assert.equal(url, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await rm(home, { recursive: true, force: true })
  }
})

test('磁盘兜底也能命中 cache/request-images 压缩版目录', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const hash = 'c'.repeat(64)
  const prev = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-cache-'))
  process.env.DSH_HOME = home
  try {
    // 只放在 cache/request-images，objects 没有 —— 验证第二个候选位置
    const dir = join(home, 'cache', 'attachments', 'request-images', hash.slice(0, 2))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, hash), PNG)
    const url = await imageToDataUrl(undefined, {
      type: 'image', attachment: { attachmentId: `sha256:${hash}`, mediaType: 'image/png' },
    }, { LlmError: FakeLlmError })
    assert.equal(url, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await rm(home, { recursive: true, force: true })
  }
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

// —— 工具生成的图：字节内联在 block 上，附件服务里没有它 ——

test('工具图内联 Uint8Array 字节：不碰附件服务直接出 data URL', async () => {
  let touched = false
  const store = {
    readImage() { touched = true; throw new Error('不该读附件服务') },
    readImageRequest() { touched = true; throw new Error('不该读附件服务') },
  }
  const block = { type: 'image', attachment: { data: PNG, mediaType: 'image/png' } }
  const url = await imageToDataUrl(store, block, { LlmError: FakeLlmError })
  assert.equal(url, 'data:image/png;base64,iVBORw==')
  assert.equal(touched, false, '内联字节优先，不该去附件服务')
})

test('工具图内联在 block 顶层（无 attachment 包装）也能读', async () => {
  const url = await imageToDataUrl(undefined, { type: 'image', data: JPEG, mediaType: 'image/jpeg' }, {
    LlmError: FakeLlmError,
  })
  assert.equal(url, 'data:image/jpeg;base64,/9j/4A==')
})

test('工具图内联完整 data URL：原样透传，不二次 base64', async () => {
  const inline = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4'
  const url = await imageToDataUrl(undefined, { type: 'image', data: inline }, { LlmError: FakeLlmError })
  assert.equal(url, inline)
})

test('工具图内联裸 base64 字符串：补齐成 data URL', async () => {
  const url = await imageToDataUrl(undefined, {
    type: 'image', attachment: { data: 'iVBORw0KGgoAAAANSUhEUg', mediaType: 'image/png' },
  }, { LlmError: FakeLlmError })
  assert.equal(url, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg')
})

test('没有内联字节才回退附件服务（历史图行为不变）', async () => {
  const store = { async readImage() { return { ref, data: PNG } } }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.equal(url, 'data:image/png;base64,iVBORw==')
})

test('工具图（INVALID_ATTACHMENT_REF）走 optional：读不到返回 null，整轮不崩', async () => {
  const store = {
    readImage() { const e = new Error('invalid ref'); e.code = 'INVALID_ATTACHMENT_REF'; throw e },
    readImageRequest() { const e = new Error('invalid ref'); e.code = 'INVALID_ATTACHMENT_REF'; throw e },
  }
  const skipped = []
  const url = await imageToDataUrl(store, { type: 'image', attachment: { attachmentId: 'sha256:gone' } }, {
    LlmError: FakeLlmError, optional: true, source: 'tool',
    onSkip: (b, reason) => skipped.push(reason),
  })
  assert.equal(url, null)
  assert.deepEqual(skipped, ['INVALID_ATTACHMENT_REF'])
})

test('strict 只给本轮新图：读不到报错并提示重新附加', async () => {
  const store = { async readImage() { return { ref, data: new Uint8Array() } } }
  await assert.rejects(
    () => imageToDataUrl(store, { type: 'image', attachment: { attachmentId: 'sha256:gone' } }, {
      LlmError: FakeLlmError, optional: false, source: 'user',
    }),
    (e) => /重新附加/.test(e.message),
  )
})

test('工具图占位文案：提示重新运行工具 / 请用户确认，不是让用户重新附加', async () => {
  assert.match(TOOL_IMAGE_NOTE, /重新运行工具|请用户确认/)
  assert.doesNotMatch(TOOL_IMAGE_NOTE, /重新附加/)
})

// —— 关键图识别：工具结果里的图必须走严格模式 ——

test('criticalImages 含最后一条 user 消息里的图 + 所有工具结果图', () => {
  const fresh = { type: 'image', attachment: { attachmentId: 'fresh' } }
  const toolImg = { type: 'image', attachment: { attachmentId: 'tool' } }
  const history = { type: 'image', attachment: { attachmentId: 'history' } }
  const messages = [
    { role: 'user', content: [history] },
    { role: 'assistant', content: [{ type: 'text', text: '调用工具' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'image', attachment: { attachmentId: 'tool' } }] },
    { role: 'user', content: [fresh] },
  ]
  const critical = criticalImages(messages)
  assert.equal(critical.has(fresh), true)
  assert.equal(critical.has(messages[2].content[0]), true, '工具结果图算关键图')
  assert.equal(critical.has(history), false, '更早的历史图不算关键图')
})

test('toolImages 只收 role=tool 里的图片块', () => {
  const img = { type: 'image', attachment: { attachmentId: 'x' } }
  const set = toolImages([
    { role: 'user', content: [img] },
    { role: 'tool', content: [{ type: 'text', text: 'ok' }, img] },
  ])
  assert.equal(set.size, 1)
  assert.equal(set.has(img), true)
})

// —— 读取回退链：投影失败 → 原图 → 本地磁盘直读 ——

test('readImageRequest 抛 INVALID_ATTACHMENT_REF 时，继续回退原图而不是直接放弃', async () => {
  const store = {
    async readImageRequest() { const e = new Error('bad ref'); e.code = 'INVALID_ATTACHMENT_REF'; throw e },
    async readImage() { return { data: PNG, ref: { mediaType: 'image/png' } } },
  }
  const url = await imageToDataUrl(store, { type: 'image', attachment: ref }, { LlmError: FakeLlmError })
  assert.equal(url, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`)
})

test('宿主 API 全部抛 INVALID_ATTACHMENT_REF 时，按 sha256 从本地磁盘兜底读到字节', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const hash = 'a'.repeat(64)
  const prev = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-attach-'))
  process.env.DSH_HOME = home
  try {
    const dir = join(home, 'attachments', 'v1', 'objects', hash.slice(0, 2))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, hash), PNG)

    const store = {
      async readImageRequest() { const e = new Error('bad'); e.code = 'INVALID_ATTACHMENT_REF'; throw e },
      async readImage() { const e = new Error('bad'); e.code = 'INVALID_ATTACHMENT_REF'; throw e },
    }
    const url = await imageToDataUrl(store, {
      type: 'image',
      attachment: { attachmentId: `sha256:${hash}`, mediaType: 'image/png' },
    }, { LlmError: FakeLlmError })
    assert.equal(url, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await rm(home, { recursive: true, force: true })
  }
})

test('磁盘兜底拒绝非 64 位 hash，杜绝路径穿越', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const prev = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-attach-'))
  process.env.DSH_HOME = home
  try {
    const store = {
      async readImageRequest() { throw new Error('bad') },
      async readImage() { throw new Error('bad') },
    }
    // '../../etc/passwd' 这种形态必须被拒，返回占位（optional）而不是读到文件
    const url = await imageToDataUrl(store, {
      type: 'image', attachment: { attachmentId: 'sha256:../../etc/passwd', mediaType: 'image/png' },
    }, { LlmError: FakeLlmError, optional: true })
    assert.equal(url, null)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await rm(home, { recursive: true, force: true })
  }
})
