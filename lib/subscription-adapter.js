/**
 * 订阅账号 LlmAdapter：用用户自己的 ChatGPT / Claude / Gemini 订阅额度对话。
 *
 * 一个 adapter 服务多个订阅账号，provider 路由形如 `sub:<accountId>`。
 * 模型 id 用 `<provider>/<model>` 之外的普通 id，dsh 侧只认 provider 路由。
 *
 * @module dsh-workbuddy/subscription-adapter
 */
import { loadDshLlm } from './dsh-llm.js'
import { imageToDataUrl, criticalImages, toolImages, UNREADABLE_IMAGE_NOTE } from './image-attachment.js'
import { envelope as agyEnvelope, DEFAULT_MODELS as AGY_DEFAULT_MODELS, describeError as describeAntigravityError } from './antigravity.js'
import { refreshToken, resolveSubscription, tokenDue, publicAccount } from './subscriptions.js'
import { parseClaudeStream, parseResponsesStream, parseGeminiStream } from './subscription-stream.js'
import { createHeadersGuard, describeFetchError, headersTimeoutMessage, headersTimeoutMs, isTransientNetworkError } from './net-error.js'
import {
  isPlanRejection,
  planLabelOf,
  prettyClaudeName,
  tierOf,
  usableModels,
} from './claude-models.js'

const { LlmAdapter, LlmError } = await loadDshLlm()

/** 三家订阅的模型都是现代多模态，全部声明 image；传输由 flattenMessages + build*Body 完成。 */
const IMAGE_OK = ['text', 'image']

/**
 * 默认模型清单：只在「账号还没探测过目录」时用。
 *
 * Claude 导入后 probeClaudeAccount() 会用上游 `/v1/models` 覆盖这份兜底；
 * 这里给 Sonnet + Opus 的组合，探测失败时也不至于只剩基础型号。
 */
export const DEFAULT_MODELS = {
  codex: ['gpt-5', 'gpt-5-codex', 'gpt-4.1', 'o4-mini'],
  claude: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
  gemini: AGY_DEFAULT_MODELS,
}

/**
 * 订阅通道的模型清单是内置的，没有上游窗口字段可读；按各家真实上限给默认值。
 * 写死 131072 会让 1M 窗口的 Gemini / 400K 的 Codex 被当成 128K，dsh 误判
 * 超窗口、白白触发压缩。
 */
const PROVIDER_WINDOW = {
  claude: 200000,
  codex: 400000,
  gemini: 1000000,
}

/**
 * 账号当前可选的模型清单。
 *
 * `modelList` 是探测出来的（带 name/description/tier/locked），`models` 是早期落盘的
 * 纯 id 数组 —— 两种都要认，老账号不用重新导入。
 */
export function accountModels(account) {
  if (Array.isArray(account?.modelList) && account.modelList.length > 0) {
    return account.modelList
  }
  const ids = Array.isArray(account?.models) && account.models.length > 0
    ? account.models
    : DEFAULT_MODELS[account?.provider] ?? []
  return ids.map((id) => ({
    id,
    name: account?.provider === 'claude' ? prettyClaudeName(id) : id,
    tier: account?.provider === 'claude' ? tierOf(id) : null,
    available: true,
    locked: false,
  }))
}

/** 取 dsh 消息里的纯文本。 */
function messageText(message) {
  const blocks = message?.content ?? []
  return typeof blocks === 'string'
    ? blocks
    : blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('')
}

/** 展平成一串 {role, text, images?}，工具相关块降级为文本占位（订阅协议不统一）。 */
export async function flattenMessages(options, { resolveImage } = {}) {
  const out = []
  if (options.system) out.push({ role: 'system', text: options.system })
  for (const message of options.messages ?? []) {
    const blocks = message?.content ?? []
    const text = typeof blocks === 'string'
      ? blocks
      : blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('')
    const role = message.role === 'tool' ? 'user' : message.role
    if (!['system', 'developer', 'user', 'assistant'].includes(role)) continue
    if (role === 'developer') { out.push({ role: 'system', text }); continue }

    // 图片块 → data URL（字节由 ctx.attachments.readImage 换出）。
    // 解析器降级时返回 null：把这张图换成文字占位拼进 text，
    // 而不是把 null 塞进 images（那会让下游拼出坏掉的 data URL）。
    const images = []
    const skipped = []
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (block?.type !== 'image') continue
      if (!resolveImage) throw new LlmError('消息里带了图片但没有可用的图片解析器', 'IMAGE_UNAVAILABLE')
      const url = await resolveImage(block)
      if (url) images.push(url)
      else skipped.push(UNREADABLE_IMAGE_NOTE)
    }
    const fullText = [text, ...skipped].filter(Boolean).join('\n')
    if (!fullText && images.length === 0) continue
    const entry = { role, text: fullText, ...(images.length > 0 ? { images } : {}) }
    out.push(entry)
    if (message.role === 'tool' && fullText) {
      out[out.length - 1].text = `工具结果：${fullText}`
    }
  }
  return out
}

/** data URL → { mediaType, data }。解析失败返回 null（由调用方决定丢弃还是报错）。 */
function parseDataUrl(url) {
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(String(url))
  return match ? { mediaType: match[1], data: match[2] } : null
}

/** Claude Messages 请求体。 */
export function buildClaudeBody(options, { mapped, maxTokens }) {
  const system = mapped.filter((m) => m.role === 'system').map((m) => m.text).join('\n\n')
  const messages = mapped.filter((m) => m.role !== 'system').map((m) => {
    const content = []
    for (const url of m.images ?? []) {
      const parsed = parseDataUrl(url)
      if (parsed) content.push({ type: 'image', source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data } })
    }
    content.push({ type: 'text', text: m.text })
    return { role: m.role, content }
  })
  const body = {
    model: options.model,
    messages,
    max_tokens: maxTokens,
    stream: true,
  }
  if (system) body.system = system
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    // 工具统一转成 Claude tool_use 格式；订阅账号下工具调用是尽力而为。
    body.tools = options.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      input_schema: tool.parameters ?? { type: 'object', properties: {} },
    }))
  }
  return body
}

/** OpenAI Responses 请求体（Codex 订阅）。 */
export function buildResponsesBody(options, { mapped }) {
  const input = mapped.map((m) => {
    const content = []
    for (const url of m.images ?? []) {
      content.push({ type: 'input_image', image_url: url })
    }
    content.push({ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.text })
    return { role: m.role, content }
  })
  const body = {
    model: options.model,
    input,
    stream: true,
    store: false,
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    }))
  }
  return body
}

/**
 * Antigravity 请求体（v1internal:streamGenerateContent）。
 *
 * 与老的 Gemini CLI 直接给 contents 不同，网关要在顶层包一层信封：
 * { project, model, request:{contents, systemInstruction, generationConfig}, userAgent, requestId }。
 */
export function buildGeminiBody(options, { mapped, project, maxTokens }) {
  const systemInstruction = mapped.filter((m) => m.role === 'system').map((m) => m.text).join('\n\n')
  const contents = mapped.filter((m) => m.role !== 'system').map((m) => {
    const parts = []
    for (const url of m.images ?? []) {
      const parsed = parseDataUrl(url)
      if (parsed) parts.push({ inlineData: { mimeType: parsed.mediaType, data: parsed.data } })
    }
    parts.push({ text: m.text })
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts,
    }
  })
  const request = { contents, generationConfig: { maxOutputTokens: maxTokens } }
  if (systemInstruction) request.systemInstruction = { parts: [{ text: systemInstruction }] }
  return agyEnvelope(project, options.model, request)
}

export class SubscriptionAdapter extends LlmAdapter {
  #refreshes = new Map()

  /**
   * @param {object} deps
   * @param {Function} deps.getAccounts - () => 已导入的订阅账号数组
   * @param {Function} deps.saveAccounts - (accounts) => void
   * @param {Function} [deps.getAttachments] - () => ctx.attachments，图片字节来源
   * @param {object} [deps.logger]
   */
  constructor({ getAccounts, saveAccounts, getAttachments, logger } = {}) {
    super()
    this.getAccounts = getAccounts
    this.saveAccounts = saveAccounts
    this.getAttachments = getAttachments
    this.logger = logger
  }

  /** provider 路由名：sub:<id> */
  providerInfo(provider) {
    const account = this.#account(provider)
    return { id: provider, name: `订阅 · ${account.label}` }
  }

  #account(provider) {
    const id = String(provider ?? '').replace(/^sub:/, '')
    const account = this.getAccounts().find((a) => a.id === id)
    if (!account) throw new LlmError(`订阅账号 "${id}" 不存在，请到设置页重新导入`, 'INVALID_CREDENTIAL')
    if (account.enabled === false) throw new LlmError(`订阅账号 "${account.label}" 已禁用`, 'INVALID_CREDENTIAL')
    return account
  }

  /** 拿有效 token，必要时刷新并落盘（并发只刷一次）。 */
  async #token(account, signal) {
    const refreshes = this.#refreshes
    let current = account
    if (!tokenDue(current)) return current.credentials.accessToken
    if (refreshes.has(current.id)) return refreshes.get(current.id)

    const pending = (async () => {
      const fresh = await refreshToken(current, { signal })
      const all = this.getAccounts()
      const index = all.findIndex((a) => a.id === fresh.id)
      if (index >= 0) {
        all[index] = fresh
        this.saveAccounts(all)
      }
      return fresh.credentials.accessToken
    })()
    refreshes.set(current.id, pending)
    const cleanup = () => refreshes.delete(current.id)
    void pending.then(cleanup, cleanup)
    return pending
  }

  /** 把某个型号记成「当前套餐用不了」，落盘后不再出现在模型选择器里。 */
  #lockModel(account, modelId) {
    try {
      const all = this.getAccounts()
      const index = all.findIndex((a) => a.id === account.id)
      if (index < 0) return
      const current = all[index]
      const modelList = accountModels(current).map((m) =>
        m.id === modelId ? { ...m, available: false, locked: true } : m)
      all[index] = { ...current, modelList }
      this.saveAccounts(all)
    } catch (error) {
      this.logger?.warn?.(`workbuddy: 锁定型号 ${modelId} 失败：${error?.message ?? error}`)
    }
  }

  async listModels(provider) {
    const account = this.#account(provider)
    // 锁定的型号（套餐不够）不进选择器：选了也是被上游拒，不如不给人选。
    return usableModels(accountModels(account)).map((entry) => ({
      provider,
      id: entry.id,
      name: entry.name || entry.id,
      description: entry.description || undefined,
      inputModalities: IMAGE_OK,
    }))
  }

  async resolveModel(provider, model) {
    const account = this.#account(provider)
    const entry = accountModels(account).find((m) => m.id === model)
    const fallback = PROVIDER_WINDOW[account?.provider] ?? 131072
    const contextWindow = Number(entry?.contextWindow) > 0 ? Number(entry.contextWindow) : fallback
    return {
      provider,
      id: model,
      name: entry?.name || (account.provider === 'claude' ? prettyClaudeName(model) : model),
      description: entry?.description ?? (entry ? undefined : '自定义模型'),
      inputModalities: IMAGE_OK,
      context: { contextWindow },
      defaultMaxTokens: 8192,
    }
  }

  async *stream(options) {
    const provider = options.provider
    const account = this.#account(provider)
    const getToken = (acc, signal) => this.#token(acc, signal)

    let resolved
    try {
      resolved = await resolveSubscription(account, options.model, {
        signal: options.signal,
        getToken,
      })
    } catch (error) {
      throw new LlmError(`订阅账号 "${account.label}" 不可用：${error?.message ?? error}`,
        error.code === 'AUTH_REQUIRED' ? 'INVALID_CREDENTIAL' : 'UPSTREAM_UNREACHABLE')
    }

    // 图片块 → data URL。与 WorkBuddy 适配器共用取图逻辑：优先用
    // readImageRequest 拿压缩后的请求版本；本轮新发的图和工具结果图严格，
    // 只有更早的历史图允许降级。
    const critical = criticalImages(options.messages)
    const toolSet = toolImages(options.messages)
    const resolveImage = async (block) => imageToDataUrl(this.getAttachments?.(), block, {
      LlmError,
      provider,
      model: options.model,
      imageRequestTarget: this.imageRequestTarget?.bind(this),
      signal: options.signal,
      optional: !critical.has(block),
      source: toolSet.has(block) ? 'tool' : 'user',
    })
    const mapped = await flattenMessages(options, { resolveImage })
    const maxTokens = Number(options.maxTokens) > 0 ? Number(options.maxTokens) : 8192

    let body
    let parser
    if (resolved.wire === 'messages') {
      body = buildClaudeBody(options, { mapped, maxTokens })
      parser = parseClaudeStream
    } else if (resolved.wire === 'responses') {
      body = buildResponsesBody(options, { mapped })
      parser = parseResponsesStream
    } else {
      body = buildGeminiBody(options, { mapped, project: resolved.project, maxTokens })
      parser = parseGeminiStream
    }

    let response
    // 等响应头自己计时：undici 默认 5 分钟，期间界面只有一个转圈，很容易被
    // 当成「模型在思考」。压到几十秒 + 重试一次，失败也说得清。
    const guard = createHeadersGuard(options.signal, headersTimeoutMs())
    try {
      // 与 WorkBuddy 通道一致：传输层抖动重发一次（此时还没产生任何 token）。
      try {
        for (let attempt = 0; ; attempt += 1) {
          try {
            response = await fetch(resolved.endpoint, {
              method: 'POST',
              headers: resolved.headers,
              body: JSON.stringify(body),
              signal: guard.signal,
              redirect: 'error',
            })
            break
          } catch (error) {
            if (options.signal?.aborted) throw error
            if (guard.timedOut) {
              if (attempt === 0) {
                this.logger?.warn?.(`${account.label}: ${Math.round(headersTimeoutMs() / 1000)} 秒没等到响应头，重试一次`)
                guard.rearm()
                continue
              }
              throw new LlmError(
                headersTimeoutMessage(account.label, headersTimeoutMs(), { attempt: 2 }),
                'UPSTREAM_UNREACHABLE',
                { cause: error },
              )
            }
            if (attempt === 0 && isTransientNetworkError(error)) {
              await new Promise((resolve) => setTimeout(resolve, 400))
              guard.rearm()
              continue
            }
            throw error
          }
        }
      } catch (error) {
        guard.dispose()
        if (options.signal?.aborted) throw error
        if (error instanceof LlmError) throw error
        throw new LlmError(describeFetchError(error, account.label), 'UPSTREAM_UNREACHABLE', { cause: error })
      }
      guard.stop()

      if (!response.ok) {
        const detail = await response.text().catch(() => '')

        // Antigravity 的 403 有三类（订阅/地区/验证），都与插件配置无关，
        // 用社区整理的话术说清楚，避免用户反复重试连坐其它账号。
        if (account.provider === 'gemini') {
          const hint = describeAntigravityError(response.status, detail)
          if (hint) throw new LlmError(`${account.label}：${hint}`, 'UPSTREAM_ERROR', { status: response.status })
        }

        // 套餐不含这个型号：点超出档位的 Opus / Fable 会撞到这里。
        // 把型号就地锁掉（下次 listModels 不再放出来），并告诉用户当前套餐能选什么。
        if (account.provider === 'claude' && isPlanRejection(response.status, detail)) {
          const list = accountModels(account)
          const planLabel = planLabelOf(account.plan) ?? '当前套餐'
          const usable = usableModels(list).filter((m) => m.id !== options.model)
          this.#lockModel(account, options.model)
          throw new LlmError(
            `${account.label} 的「${prettyClaudeName(options.model)}」需要更高套餐（现在是 ${planLabel}）。` +
            `已把它从模型列表移除，可用：${usable.map((m) => m.name || m.id).join(' / ') || 'Sonnet / Haiku 线'}` +
            '。要解锁请到 claude.ai/upgrade 升级后点「刷新模型」。',
            'UPSTREAM_ERROR',
            { status: response.status },
          )
        }

        // 订阅额度按 5 小时窗口计算，撞额度时上游回 429 —— 说清楚是额度不是坏了。
        if (account.provider === 'claude' && response.status === 429) {
          throw new LlmError(
            `${account.label} 的额度用完了（HTTP 429）。订阅额度按 5 小时窗口计算，稍后再试，或在 claude.ai/upgrade 升级。`,
            'UPSTREAM_ERROR',
            { status: 429 },
          )
        }

        // 401 往往意味着订阅 token 过期且无法自动刷新，提示重新导入。
        throw new LlmError(
          `${account.label} 拒绝了请求（HTTP ${response.status}）：${detail.slice(0, 800)}${
            response.status === 401 ? '。请在官方 CLI 重新登录，再到设置页重新导入' : ''}`,
          response.status === 401 ? 'INVALID_CREDENTIAL' : 'UPSTREAM_ERROR',
          { status: response.status },
        )
      }

      yield* parser(response, options)
    } finally {
      guard.dispose()
    }
  }
}

/** 订阅账号 → provider 名。 */
export function subscriptionProvider(account) {
  return `sub:${account.id}`
}

export { publicAccount }
