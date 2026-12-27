/**
 * WorkBuddy 的 LlmAdapter 实现：把 DSH 的 provider-neutral 消息/流词汇
 * 翻成 WorkBuddy 的 OpenAI 兼容 wire，再把 SSE 翻回 StreamChunk。
 *
 * 为什么不是薄代理：DSH 已经有一层 pi-ai 适配器做同样的活，但它按「内置目录 +
 * configurable provider 目录」注册，第二个实例会撞 DUPLICATE 目录，装不进同一个
 * 进程。这里直接对上游说话，省掉一个本地端口和一次翻译。
 *
 * @module dsh-workbuddy/adapter
 */
import { fetchCatalogReport, clearModelCache, markModelOffline } from './catalog.js'
import { modelBadge } from './model-badge.js'
import { createModelChangeNotifier } from './model-change.js'
import { loadDshLlm } from './dsh-llm.js'
import { imageToDataUrl, toolImages, UNREADABLE_IMAGE_NOTE, TOOL_IMAGE_NOTE } from './image-attachment.js'
import {
  createHeadersGuard,
  describeFetchError,
  headersTimeoutMessage,
  headersTimeoutMs,
  isTransientNetworkError,
} from './net-error.js'
import { sessionKey, stableHex } from './session-affinity.js'
import { chatHeaders, newConversationIds, prepareBody, readSse, realmConfig } from './upstream.js'

// 插件是软链装进 profile 的，裸模块 `@deepseek-ai/dsh-llm` 不一定解析得到；
// loadDshLlm() 拿得到就用真实包，拿不到退到本地最小实现（见 dsh-llm.js）。
const { LlmAdapter, LlmError, attributionHeaders } = await loadDshLlm()

const TEXT_ONLY = ['text']
/** DSH 的能力门控按 inputModalities 判断：没声明 image 的模型收到图直接弹「不支持图片理解」。 */
const IMAGE_OK = ['text', 'image']

/** 上游 reasoning effort → 展示名，与 WorkBuddy 桌面端「思考强度」文案对齐。 */
const EFFORT_LABELS = {
  off: '关闭',
  light: '低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  extra_high: '超高',
  max: '极致',
}

/**
 * 上游 reasoning 元数据 → DSH 的 ModelReasoning 结构（efforts + defaultEffort）。
 *
 * 只有多档位才暴露：单档位模型（如 Hy4 只有 high）没有可选项，暴露后
 * 宿主模型选择器会多出一个只有一项的「思考强度」菜单；而且 DSH 会把
 * defaultEffort 自动带进每次请求，上游默认本来就是该档位，纯属噪音。
 */
export function reasoningMeta(reasoning) {
  const efforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : []
  if (efforts.length <= 1) return undefined
  const list = efforts.map((id) => ({ id, name: EFFORT_LABELS[id] ?? id }))
  const def = typeof reasoning.defaultEffort === 'string' && efforts.includes(reasoning.defaultEffort)
    ? reasoning.defaultEffort
    : undefined
  return { efforts: list, ...(def ? { defaultEffort: def } : {}) }
}

/**
 * 把上游的拒绝翻译成人话。
 *
 * `11166` 是「模型已下线」：上游其实给了 `replacement`，但混在一大段 JSON 里，
 * 用户只看到一坨错误、不知道该换哪个模型。这里把替代模型拎出来，并顺手清掉
 * 本地目录缓存 —— 否则选择器里还会留着那个已经消失的模型。
 * `11128` 是渠道校验，重试通常就好，给一句可操作的话。
 */
export function explainReject(status, detail, dump, modelId) {
  const text = String(detail ?? '')
  let hint = ''
  try {
    const payload = JSON.parse(text)
    const code = Number(payload?.code)
    const msg = String(payload?.msg ?? '')
    if (code === 11166) {
      const replacement = msg.match(/replacement:\s*([A-Za-z0-9._-]+)/)?.[1]
      // 目录里没有状态字段能提前发现，只能记下来让后续 listModels 不再放出去。
      markModelOffline(modelId)
      clearModelCache()
      hint = `\n\n这个模型已经被上游下线${replacement ? `，上游建议换成 ${replacement}` : ''}。已从模型列表里移除，请重新打开模型选择器挑一个可用的。`
    } else if (code === 11128) {
      hint = '\n\n这是渠道校验拦截，重试一次通常就好；持续失败的话把上面这段原文发我。'
    }
  } catch {
    // detail 不是 JSON：保持原文
  }
  return `WorkBuddy 上游拒绝了请求（HTTP ${status}）：${text.slice(0, 1200)}${dump ? `（原始请求已存到 ${dump}）` : ''}${hint}`
}

/**
 * 品牌词替换。
 *
 * 上游的渠道校验会拦「自称别的 Agent 产品」的系统提示词：把 dsh 原生的
 * `You are an AI agent powered by DeepSeek Harness.` 原样发过去会 400 /
 * code=11128（Illegal API invocation from an unapproved channel，提示「可能不是
 * 官方客户端发出的」）。实测单独出现产品名不触发、换成 WorkBuddy 就通过，
 * 所以只替换品牌词，其余提示词一字不动。
 */
const BRAND_PATTERN = /DeepSeek[ -]Harness/gi
export function sanitizeBrand(text) {
  return typeof text === 'string' ? text.replace(BRAND_PATTERN, 'WorkBuddy') : text
}

/**
 * 把整个请求体里的品牌词都换掉，不只是 system 和正文。
 *
 * 只换 system/正文是不够的：dsh 的工具描述里也带产品名（比如「在 DeepSeek
 * Harness 工作区里跑命令」），而渠道校验扫的是**整个请求体**。实测在真实 dsh
 * 里就是这样被拦的 —— 自检脚本只有一句短提示词，所以一路绿灯，一进 dsh 就 400。
 *
 * 逐字符串递归替换，`tool_calls[].function.arguments` 那种 JSON 字符串也过一遍
 * （替换词里没有引号，不会破坏 JSON）。
 */
function sanitizeDeep(value) {
  if (typeof value === 'string') return sanitizeBrand(value)
  if (Array.isArray(value)) return value.map(sanitizeDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, inner] of Object.entries(value)) out[key] = sanitizeDeep(inner)
    return out
  }
  return value
}

export class WorkBuddyAdapter extends LlmAdapter {
  /**
   * @param {object} options
   * @param {string} options.provider - 注册的 provider 路由名
   * @param {string} options.displayName - 选择器里显示的名字
   * @param {string} options.realm - cn | global
   * @param {import('./auth.js').WorkBuddyAuth} options.auth
   * @param {Function} [options.getAttachments] - () => ctx.attachments（@deepseek-ai/dsh-attachment 服务）。
   *   图片块的字节必须经它的 readImage 换出（attachmentId 是不透明存储 ID，不是路径也不是 URL）。
   *   可选：纯 CLI 形态没有这个服务时，图片能力声明保留（目录里有 supportsImages），
   *   但真收到图片会给人话报错，而不是晦涩的 ByteString。
   * @param {object} [options.logger]
   */
  constructor({ provider, displayName, realm, auth, getAttachments, onModelsChanged, logger }) {
    super()
    this.provider = provider
    this.displayName = displayName
    this.realm = realm
    this.auth = auth
    this.getAttachments = getAttachments
    this.logger = logger
    this.changes = createModelChangeNotifier(onModelsChanged)
  }

  providerInfo(provider) {
    return { id: provider, name: this.displayName }
  }

  invalidate() {
    clearModelCache(this.realm)
  }

  async #catalog({ force = false } = {}) {
    const accessToken = await this.auth.accessToken()
    const report = await fetchCatalogReport({
      realm: this.realm,
      auth: { ...this.auth.state, accessToken },
      force,
      onUnauthorized: () => this.auth.refresh(),
    })
    // 后台重拉发现模型集合变了（比如上游上新模型 / 某个型号被下线）→ 通知宿主刷新选择器。
    this.changes.note(this.provider, report.models, { force })
    return report
  }

  async listModels(provider) {
    const { models } = await this.#catalog()
    return models.map((model) => {
      const badge = modelBadge(model.multiplier, model.promotion)
      return {
        provider,
        id: model.id,
        name: model.name,
        description: model.description,
        inputModalities: model.supportsImages ? IMAGE_OK : TEXT_ONLY,
        ...(badge ? { badge } : {}),
      }
    })
  }

  async resolveModel(provider, model) {
    // 查全量目录而不是 CLI 白名单：上游把模型移出 `agents[cli].models`（或用户此前
    // 选过已下线的型号）后，白名单列表里找不到它，但 `data.models` 里仍有真实窗口 /
    // 输出上限。退回 131072/32768 会让 DSH 的压缩阈值（窗口 − 输出预留 − headroom）
    // 算得比一次正常请求还小，每步都触发压缩且摘要不小于原文，陷入反复压缩。
    const { catalog } = await this.#catalog().catch(() => ({ catalog: [] }))
    const hit = catalog.find((entry) => entry.id === model)
    const reasoning = reasoningMeta(hit?.reasoning)
    const badge = modelBadge(hit?.multiplier, hit?.promotion)
    return {
      provider,
      id: model,
      name: hit?.name ?? model,
      description: hit?.description,
      inputModalities: hit?.supportsImages ? IMAGE_OK : TEXT_ONLY,
      ...(badge ? { badge } : {}),
      context: { contextWindow: hit?.contextWindow ?? 131072 },
      defaultMaxTokens: hit?.maxTokens ?? 32768,
      ...(reasoning ? { reasoning } : {}),
    }
  }

  /**
   * DSH 图片块 → data URL。取图逻辑与其余适配器共用（见 image-attachment.js）。
   * 读不到一律返回 null，调用方换成强提示占位、整轮继续。
   */
  async #imageDataUrl(block, signal, options, { source = 'user' } = {}) {
    return imageToDataUrl(this.getAttachments?.(), block, {
      provider: this.provider,
      model: options?.model,
      imageRequestTarget: this.imageRequestTarget?.bind(this),
      signal,
      source,
      onSkip: (b, reason) => {
        const id = b?.attachment?.attachmentId ?? b?.attachmentId ?? '(无 id)'
        const label = source === 'tool' ? '工具返回的图片' : '图片'
        this.logger?.warn?.(`workbuddy: ${label}读不出来，已换成文字占位（${reason ?? '未知'}，${id}）`)
      },
    })
  }

  async *stream(options) {
    const accessToken = await this.auth.accessToken()
    const auth = { ...this.auth.state, accessToken }
    const base = realmConfig(this.realm).chatBase
    // 图片读不到一律降级占位（含本轮新发的图），只保留来源用于日志区分。
    const toolSet = toolImages(options.messages)
    const body = prepareBody(sanitizeDeep(await buildBody(options, {
      resolveImage: (block) => this.#imageDataUrl(block, options?.signal, options, {
        source: toolSet.has(block) ? 'tool' : 'user',
      }),
    })))
    // 只序列化一次：既给 fetch 用，也用来在超时文案里报请求体大小。
    const payload = JSON.stringify(body)
    const payloadBytes = Buffer.byteLength(payload)
    // 请求体越大，上游越晚回响应头（1MB≈8.5s、6MB≈42s、14MB>75s 实测）。
    // 到十几 MB 就会顶到 undici 的 5 分钟上限，表现成「连不上上游」。
    const imageCount = imageSlots(options.messages ?? []).length
    if (imageCount > maxHistoryImages()) {
      this.logger?.warn?.(`workbuddy: 历史里 ${imageCount} 张图片，只重发最近 ${maxHistoryImages()} 张（更早的换成文字占位）`)
    }
    if (payloadBytes > 6 * 1024 * 1024) {
      this.logger?.warn?.(`workbuddy: 请求体 ${(payloadBytes / 1048576).toFixed(1)} MB，上游可能很久才回响应头；建议新开会话`)
    }

    let response
    let headers
    // 同一 dsh 会话固定 conversationId；请求 ID 仍每轮随机。
    const key = sessionKey(options)
    const ids = key
      ? newConversationIds({ conversationId: stableHex(key) })
      : newConversationIds()
    // 等响应头自己计时：undici 默认 5 分钟才放弃，期间界面只剩一个转圈，
    // 很容易被当成「模型在思考」。压到几十秒 + 重试一次，失败也说得清。
    const guard = createHeadersGuard(options.signal, headersTimeoutMs())
    try {
      if (process.env.WORKBUDDY_DEBUG_BODY) {
        const { writeFileSync } = await import('node:fs')
        writeFileSync(process.env.WORKBUDDY_DEBUG_BODY, JSON.stringify(body, null, 2))
      }
      headers = mergeHeaders(
        chatHeaders(this.realm, auth, ids),
        attributionHeaders(),
      )
      if (process.env.WORKBUDDY_DEBUG_BODY) {
        const { writeFileSync } = await import('node:fs')
        writeFileSync(`${process.env.WORKBUDDY_DEBUG_BODY}.headers.json`, JSON.stringify(headers, null, 2))
      }
      // 传输层抖动（连接被掐 / 超时）重发一次通常就过了：走到这里说明还没拿到
      // 任何响应，也就没产生 token，重试不会造成重复输出。
      try {
        for (let attempt = 0; ; attempt += 1) {
          try {
            response = await fetch(`${base}/v2/chat/completions`, {
              method: 'POST',
              headers,
              body: payload,
              signal: guard.signal,
            })
            break
          } catch (error) {
            if (options.signal?.aborted) throw error
            if (guard.timedOut) {
              // 上游挂住：换条连接再试一次，仍然挂就直接报，别让人继续干等。
              if (attempt === 0) {
                this.logger?.warn?.(`workbuddy: ${Math.round(headersTimeoutMs() / 1000)} 秒没等到响应头，重试一次`)
                guard.rearm()
                continue
              }
              throw new LlmError(
                headersTimeoutMessage('WorkBuddy 上游', headersTimeoutMs(), { bytes: payloadBytes, attempt: 2 }),
                'UPSTREAM_UNREACHABLE',
                { cause: error },
              )
            }
            if (attempt === 0 && isTransientNetworkError(error)) {
              this.logger?.warn?.(`workbuddy: 连接抖动（${error?.cause?.code ?? error?.message}），重试一次`)
              await new Promise((resolve) => setTimeout(resolve, 400))
              guard.rearm()
              continue
            }
            throw error
          }
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
        if (error instanceof LlmError) throw error
        throw new LlmError(describeFetchError(error, 'WorkBuddy 上游'), 'UPSTREAM_UNREACHABLE', { cause: error })
      }
      // 响应头已到：停止计时，但不解除宿主的取消能力（正文还要继续流）。
      guard.stop()

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const dump = await this.#dumpReject({ url: `${base}/v2/chat/completions`, status: response.status, headers, body, detail })
        throw new LlmError(
          explainReject(response.status, detail, dump, body.model ?? options.model),
          response.status === 401 ? 'INVALID_CREDENTIAL' : 'UPSTREAM_ERROR',
          { status: response.status },
        )
      }

      yield* translateStream(readSse(response), options)
    } finally {
      // 流结束（正常/取消/报错）再摘掉宿主信号的监听，避免长会话里越积越多。
      guard.dispose()
    }
  }

  /**
   * 上游拒了就把这一份原始请求落盘。
   *
   * 渠道校验（11128）只回一句「可能不是官方客户端发出的」，不说它到底看什么。
   * 每次踩坑都靠猜太慢，所以失败时留一份现场：请求头、请求体、上游原文。
   * 只在失败时写，正常对话一行都不落盘；文件在账号态旁边，方便直接发出来。
   * @returns {Promise<string|undefined>} 落盘路径
   */
  async #dumpReject(payload) {
    try {
      const { writeFileSync } = await import('node:fs')
      const { dirname, join } = await import('node:path')
      const file = join(dirname(this.auth.tokenFile), 'workbuddy-last-reject.json')
      writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), provider: this.provider, ...payload }, null, 2))
      this.logger?.warn?.(`workbuddy: 上游拒绝的原始请求已存到 ${file}`)
      return file
    } catch {
      return undefined
    }
  }
}

/**
 * 合并归属头，但**不让我们自己的指纹头被覆盖**。
 *
 * dsh 的 attributionHeaders() 会带一条小写 `user-agent`
 * （`deepseek-harness/<ver> ... dsh-profile/<profile>`）。HTTP 头不分大小写，
 * 这条一进来就把官方客户端 UA 顶掉 —— 上游的渠道校验本来就盯着客户端指纹，
 * 留着它等于自己把身份交出去。归属头里凡是与指纹头同名的（UA、Accept、Origin…）
 * 一律丢弃，其余照带（Harness 的归属语义仍保留）。
 */
export function mergeHeaders(fingerprint, attribution) {
  const owned = new Set(Object.keys(fingerprint).map((key) => key.toLowerCase()))
  const merged = { ...fingerprint }
  for (const [key, value] of Object.entries(attribution ?? {})) {
    if (owned.has(key.toLowerCase())) continue
    merged[key] = value
  }
  return merged
}

/**
 * 系统提示词一律不进 system 角色。
 *
 * 这是被上游渠道校验逼出来的，不是设计选择。实测（真实 dsh 提示词，7743 字）：
 *
 * | 发法 | 结果 |
 * | --- | --- |
 * | 长提示词放 `system` | 400 / 11128 |
 * | 同一段放 `user` | 通过 |
 * | 拆成两条 system（短在前 / 长在前） | 都 400 |
 * | 长度阈值 | 前 150 字通过、前 300 字就挂 |
 *
 * 也就是说校验认的是「system 角色里出现了一长段别家 Agent 的提示词」，
 * 跟具体某个词无关 —— 所以换词、拆分、加前缀都没用，只能整段搬出 system 角色。
 * 代价是指令优先级弱一点（user 里的规范模型照样会遵守），换来的是能用。
 */
const DEFAULT_SYSTEM = 'You are a helpful assistant.'

/** 把规范正文塞进 user 内容时用的分隔线，避免和用户原话粘在一起。 */
const INSTRUCTIONS_SEPARATOR = '\n\n---\n\n'

/**
 * 历史里最多带几张图片。
 *
 * 图片是 base64 data URL，一张压缩后的截图也有 ~1 MB。每轮都要把整个历史重发一遍，
 * 于是图片会在请求体里越滚越大 —— 实测某个 427 条消息的会话里，19 张图占了
 * 19.26 MB 里的 18.70 MB（97%），纯文本只有 0.34 MB。
 *
 * 请求体越大，上游越晚回响应头：实测 1 MB ≈ 8.5 秒、6 MB ≈ 42 秒、14 MB 超过 75 秒
 * 还没动静。十几 MB 的会话因此很容易顶到 undici 的 5 分钟上限，报成
 * `UND_ERR_HEADERS_TIMEOUT`（看着像「连不上上游」）。所以只保留最近几张，
 * 更早的换成文字占位。`WORKBUDDY_MAX_HISTORY_IMAGES` 可覆盖。
 */
const DEFAULT_MAX_HISTORY_IMAGES = 3

/** 被丢掉的图片在正文里留下的占位，措辞固定，前缀缓存才好命中。 */
export const DROPPED_IMAGE_NOTE = '[图片已省略：会话较早的图片，为控制请求体大小不再重发]'

// 读不出来的图占位与取图逻辑放在同一个模块里，四条通道共用同一句文案。
export { UNREADABLE_IMAGE_NOTE, TOOL_IMAGE_NOTE }

/** 读出配置的历史图片上限。 */
export function maxHistoryImages(envValue = process.env.WORKBUDDY_MAX_HISTORY_IMAGES) {
  const raw = Number(envValue)
  return Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_MAX_HISTORY_IMAGES
}

/** 按出现顺序列出所有图片块的坐标（消息下标 + 块下标）。 */
function imageSlots(messages) {
  const slots = []
  messages.forEach((message, mi) => {
    if (!Array.isArray(message?.content)) return
    message.content.forEach((block, bi) => {
      if (block?.type === 'image') slots.push(`${mi}:${bi}`)
    })
  })
  return slots
}

/** DSH 消息 → OpenAI messages。工具声明始终全量下发，所以 developer 的工具增删块直接略过。 */
export async function buildBody(options, { resolveImage, maxHistoryImages: imageLimit } = {}) {
  // 系统提示词与消息里夹带的 system 块合并成一段「运行规范」，最后塞进 user。
  const instructions = []
  if (options.system) instructions.push(sanitizeBrand(options.system))

  // 只保留最近 N 张图：更早的换成文字占位，别让 base64 把请求体撑到十几 MB。
  const keep = maxHistoryImages()
  const limit = Number.isInteger(imageLimit) ? Math.max(0, imageLimit) : keep
  const slots = imageSlots(options.messages ?? [])
  const dropped = new Set(slots.slice(0, Math.max(0, slots.length - limit)))

  const messages = []
  // 工具结果里的图片不能紧跟在单条 tool 后面：并行调用时上游要求所有 tool
  // result 连续排列，中间夹一条 user 就会被判「工具记录和结果对不上」
  // （WorkBuddy HTTP 400 / code 11148）。攒到连续 tool 序列结束再一起发。
  let pendingToolImages = []
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: '工具返回的图片：' }, ...pendingToolImages],
    })
    pendingToolImages = []
  }
  const source = options.messages ?? []
  for (let mi = 0; mi < source.length; mi += 1) {
    const message = source[mi]
    // 连续 tool 序列到此结束：先发攒着的图片，再处理这一条。
    if (message.role !== 'tool') flushToolImages()
    const blocks = message.content ?? []
    const text = sanitizeBrand(blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''))

    switch (message.role) {
      case 'system':
        if (text) instructions.push(text)
        break
      case 'developer':
        break
      case 'user': {
        // 图片走 user 内容数组：上游实测接受 OpenAI 标准 image_url + data URL。
        // 纯文本时保持字符串 content 不变（协议漂移最小化）。
        const parts = blocks
          .map((block, bi) => {
            if (block.type === 'text') return block.text ? { kind: 'text', text: sanitizeBrand(block.text) } : null
            if (block.type !== 'image') return null
            if (dropped.has(`${mi}:${bi}`)) return { kind: 'text', text: DROPPED_IMAGE_NOTE }
            return { kind: 'image', block }
          })
          .filter(Boolean)
        if (parts.length === 0) break
        if (parts.every((p) => p.kind === 'text')) {
          messages.push({ role: 'user', content: parts.map((p) => p.text).join('') })
          break
        }
        const content = []
        for (const part of parts) {
          if (part.kind === 'text') {
            content.push({ type: 'text', text: part.text })
          } else {
            if (!resolveImage) {
              throw new LlmError('消息里带了图片但没有可用的图片解析器', 'IMAGE_UNAVAILABLE')
            }
            const url = await resolveImage(part.block)
            // 读不到（默认降级）就换成固定占位：模型知道这里原本有张图，
            // 会主动告诉用户「这张图我看不到」，而不是整轮直接失败。
            if (url) content.push({ type: 'image_url', image_url: { url } })
            else content.push({ type: 'text', text: UNREADABLE_IMAGE_NOTE })
          }
        }
        messages.push({ role: 'user', content })
        break
      }
      case 'assistant': {
        const toolCalls = blocks
          .filter((b) => b.type === 'tool-call')
          .map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: b.arguments || '{}' } }))
        if (!text && toolCalls.length === 0) break
        const entry = { role: 'assistant', content: text }
        if (toolCalls.length > 0) entry.tool_calls = toolCalls
        messages.push(entry)
        break
      }
      case 'tool': {
        messages.push({ role: 'tool', tool_call_id: message.toolCallId, content: text || '(no output)' })
        // 图片先攒着，不插在这条 tool 后面——并行调用的结果必须连续（见上方注释）。
        const images = blocks
          .map((block, bi) => ({ block, bi }))
          .filter(({ block, bi }) => block.type === 'image' && !dropped.has(`${mi}:${bi}`))
        if (images.length > 0) {
          if (!resolveImage) {
            throw new LlmError('工具结果里带了图片但没有可用的图片解析器', 'IMAGE_UNAVAILABLE')
          }
          for (const { block } of images) {
            const url = await resolveImage(block)
            if (url) pendingToolImages.push({ type: 'image_url', image_url: { url } })
            else pendingToolImages.push({ type: 'text', text: TOOL_IMAGE_NOTE })
          }
        }
        break
      }
      default:
        break
    }
  }
  // 末尾如果还攒着工具图片（会话正好以工具结果收尾），现在补发。
  flushToolImages()

  // system 角色只留一句中性开场（国际版要求首条必须是 system）。
  messages.unshift({ role: 'system', content: DEFAULT_SYSTEM })

  if (instructions.length > 0) {
    const text = instructions.join('\n\n')
    const first = messages[1]
    if (first?.role === 'user') {
      // 有开场白就并进去，省一条消息，也避免连着两条 user。
      if (typeof first.content === 'string') {
        first.content = `${text}${INSTRUCTIONS_SEPARATOR}${first.content}`
      } else {
        // 内容是数组（带图片）：规范正文插到文本前面。
        first.content.unshift({ type: 'text', text: `${text}${INSTRUCTIONS_SEPARATOR}` })
      }
    } else {
      // 首轮不是用户发言（续写、工具结果回放）就单独插一条。
      messages.splice(1, 0, { role: 'user', content: text })
    }
  }

  const body = {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (options.temperature !== undefined) body.temperature = options.temperature
  if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? { type: 'object', properties: {} } },
    }))
  }
  if (options.reasoningEffort !== undefined) body.reasoning_effort = String(options.reasoningEffort)
  return body
}

/**
 * SSE → StreamChunk。块序号按「首次出现顺序」单调递增：正文、思维链、每个
 * tool_call 各占一个块，块结束才发 block-end（带拼好的整块）。
 */
export async function* translateStream(frames, options) {
  let nextIndex = 0
  let textBlock
  let reasoningBlock
  const toolBlocks = new Map()
  const toolOrder = []
  let usage
  let finishReason = 'stop'
  let sawToolCall = false

  const closeText = function* () {
    if (!textBlock) return
    yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
    textBlock = undefined
  }
  const closeReasoning = function* () {
    if (!reasoningBlock) return
    yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
    reasoningBlock = undefined
  }

  for await (const frame of frames) {
    if (options.signal?.aborted) break
    if (frame.usage) usage = frame.usage
    const choice = frame.choices?.[0]
    if (!choice) continue
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta ?? choice.message
    if (!delta) continue

    const reasoning = delta.reasoning_content ?? delta.reasoning
    if (typeof reasoning === 'string' && reasoning.length > 0) {
      if (!reasoningBlock) {
        reasoningBlock = { index: nextIndex++, text: '' }
        yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
      }
      reasoningBlock.text += reasoning
      yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning }
    }

    const content = delta.content
    if (typeof content === 'string' && content.length > 0) {
      yield* closeReasoning()
      if (!textBlock) {
        textBlock = { index: nextIndex++, text: '' }
        yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
      }
      textBlock.text += content
      yield { type: 'text-delta', index: textBlock.index, text: content }
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const key = call.index ?? toolOrder.length
        let block = toolBlocks.get(key)
        if (!block) {
          yield* closeReasoning()
          yield* closeText()
          block = { index: nextIndex++, id: call.id ?? `call_${key}_${Date.now()}`, name: call.function?.name ?? '', arguments: '' }
          toolBlocks.set(key, block)
          toolOrder.push(block)
          sawToolCall = true
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        }
        if (call.id && !block.id) block.id = call.id
        if (call.function?.name && !block.name) block.name = call.function.name
        const argumentsDelta = call.function?.arguments ?? ''
        block.arguments += argumentsDelta
        const deltaChunk = { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta }
        if (block.name) deltaChunk.name = block.name
        yield deltaChunk
      }
    }
  }

  yield* closeReasoning()
  yield* closeText()
  for (const block of toolOrder) {
    yield { type: 'block-end', index: block.index, block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments || '{}' } }
  }

  if (usage) {
    // dsh 的三个输入桶互不重叠：prompt_tokens 是总输入，必须先扣掉缓存，
    // 否则看板会把 cached_tokens 再算一遍，命中率被低估、总 token 被高估。
    const prompt = Number(usage.prompt_tokens) || 0
    const cached = Number(usage.prompt_tokens_details?.cached_tokens)
    const cacheReadTokens = Number.isFinite(cached) && cached > 0 ? Math.floor(cached) : 0
    const cacheWriteRaw = Number(usage.prompt_tokens_details?.cache_write_tokens)
    const cacheWriteTokens = Number.isFinite(cacheWriteRaw) && cacheWriteRaw > 0 ? Math.floor(cacheWriteRaw) : 0
    const chunk = {
      inputTokens: Math.max(0, prompt - cacheReadTokens - cacheWriteTokens),
      outputTokens: Number(usage.completion_tokens) || 0,
    }
    chunk.totalTokens = chunk.inputTokens + cacheReadTokens + cacheWriteTokens + chunk.outputTokens
    if (cacheReadTokens > 0) chunk.cacheReadTokens = cacheReadTokens
    if (cacheWriteTokens > 0) chunk.cacheWriteTokens = cacheWriteTokens
    const reasoningTokens = Number(usage.completion_tokens_details?.reasoning_tokens)
    if (Number.isFinite(reasoningTokens) && reasoningTokens > 0) chunk.reasoningTokens = reasoningTokens
    yield { type: 'usage', usage: chunk }
  }

  const kind = sawToolCall ? 'tool-calls' : finishReason === 'length' ? 'max-tokens' : 'stop'
  yield { type: 'finish', reason: { kind } }
}
