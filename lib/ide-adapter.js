/**
 * TRAE 国内 / 国际版的原生 LlmAdapter。
 *
 * 不走本地桥接进程，也不占端口：直接读桌面端已登录的凭据，按 SOLO 协议
 * 请求上游，把 SSE 翻成 dsh 的 StreamChunk。模型目录缓存 10 分钟。
 *
 * @module dsh-workbuddy/ide-adapter
 */
import { loadDshLlm } from './dsh-llm.js'
import { imageToDataUrl } from './image-attachment.js'
import { reasoningMeta } from './adapter.js'
import { modelBadge } from './model-badge.js'
import { createHeadersGuard, describeFetchError, headersTimeoutMessage, headersTimeoutMs } from './net-error.js'
import {
  TRAE_AGENT_HOST,
  TRAE_ENDPOINTS,
  fetchTraeModelCatalog,
  prepareTraeBody,
  prepareTraeBodyWithImages,
  safeModel,
  traeHeaders,
} from './ide-protocol.js'
import { traeChunks } from './ide-stream.js'
import { buildTraeV3Request, supportsTraeAgentV3 } from './trae-agent-v3.js'
import { createModelChangeNotifier } from './model-change.js'

const { LlmAdapter, LlmError } = await loadDshLlm()

const IDE_LABELS = {
  'trae-cn': 'TRAE 国内版',
  'trae-global': 'TRAE 国际版',
}
const IMAGE_OK = ['text', 'image']
const MODEL_TTL = 10 * 60 * 1000

/** 只保留 dsh 真正需要的模型字段，避免上游私有字段漏到 UI。 */
function normalizeModel(entry, provider) {
  // 思考强度：只有多档位才暴露（单档位没有可选项，DSH 会多出一个空菜单）。
  const reasoning = reasoningMeta(entry.reasoning)
  const badge = modelBadge(entry.multiplier)
  return {
    provider,
    id: entry.id,
    name: entry.name || entry.id,
    description: entry.description || undefined,
    inputModalities: IMAGE_OK,
    ...(badge ? { badge } : {}),
    ...(typeof entry.multiplier === 'number' ? { multiplier: entry.multiplier } : {}),
    context: { contextWindow: Number(entry.contextWindow) > 0 ? Number(entry.contextWindow) : 131072 },
    ...(reasoning ? { reasoning } : {}),
  }
}

export class IdeAdapter extends LlmAdapter {
  /**
   * @param {object} deps
   * @param {Function} deps.getCredential - (id) => 当前凭据（兼容旧接口）
   * @param {Function} [deps.listAccounts] - (id) => 账号池里的全部账号
   * @param {Function} [deps.onExhausted] - (id, accountId) => 切到下一个账号
   * @param {Function} [deps.getAttachments] - () => dsh 的附件服务；有它才能把图片真实发给上游
   * @param {Function} [deps.fetchImpl]
   * @param {object} [deps.logger]
   */
  constructor({ getCredential, syncCredential, listAccounts, onExhausted, onModelsChanged, getAttachments, fetchImpl = fetch, logger } = {}) {
    super()
    this.getCredential = getCredential
    this.syncCredential = syncCredential
    this.listAccounts = listAccounts
    this.onExhausted = onExhausted
    this.getAttachments = getAttachments
    this.fetchImpl = fetchImpl
    this.logger = logger
    this.cache = new Map()
    this.errors = new Map()
    this.changes = createModelChangeNotifier(onModelsChanged)
  }

  /** 凭据变化（重新登录 / 换号）后调它，避免模型目录串到旧账号。 */
  invalidate(provider) {
    if (provider) {
      this.cache.delete(provider)
      this.errors.delete(provider)
    } else {
      this.cache.clear()
      this.errors.clear()
    }
  }

  lastError(provider) {
    return this.errors.get(provider) ?? null
  }

  #known(provider) {
    return Object.hasOwn(IDE_LABELS, provider)
  }

  #credential(provider) {
    if (!this.#known(provider)) return null
    const cred = this.getCredential?.(provider)
    if (!cred?.token || !cred?.uid) return null
    return cred
  }

  providerInfo(provider) {
    return { id: provider, name: `${IDE_LABELS[provider] ?? provider}` }
  }

  /** 模型目录：优先缓存，过期后重新拉；账号/令牌变化或 force 时立即重拉。 */
  async #catalog(provider, { signal, force = false } = {}) {
    let cred = this.#credential(provider)
    if (!cred) {
      this.cache.delete(provider)
      this.errors.delete(provider)
      return { models: [], detailed: [] }
    }
    const accountKey = `${cred.id ?? ''}:${cred.uid ?? ''}:${cred.token ? String(cred.token).slice(0, 12) : ''}`
    const cached = this.cache.get(provider)
    if (!force && cached && cached.accountKey === accountKey && Date.now() - cached.at < MODEL_TTL) {
      return { models: cached.models, detailed: cached.detailed ?? cached.models }
    }
    try {
      let catalog
      try {
        catalog = await fetchTraeModelCatalog(provider, cred, { fetchImpl: this.fetchImpl, signal })
      } catch (err) {
        if ((err?.status === 401 || err?.status === 403) && typeof this.syncCredential === 'function') {
          const synced = this.syncCredential(provider)
          if (synced?.token && synced.token !== cred.token) {
            cred = synced
            catalog = await fetchTraeModelCatalog(provider, cred, { fetchImpl: this.fetchImpl, signal })
          } else {
            throw err
          }
        } else {
          throw err
        }
      }
      const nextKey = `${cred.id ?? ''}:${cred.uid ?? ''}:${cred.token ? String(cred.token).slice(0, 12) : ''}`
      this.errors.delete(provider)
      this.cache.set(provider, { at: Date.now(), accountKey: nextKey, models: catalog.models, detailed: catalog.detailed })
      // 后台重拉发现模型集合变了 → 通知宿主刷新主界面选择器（上游上新/下线模型全自动）。
      this.changes.note(provider, catalog.models, { force })
      return catalog
    } catch (error) {
      const msg = String(error?.message ?? error)
      this.errors.set(provider, msg)
      if (!force && cached?.accountKey === accountKey && cached?.models?.length) {
        this.logger?.warn?.(`${provider}: 模型目录刷新失败，沿用缓存：${msg}`)
        return { models: cached.models, detailed: cached.detailed ?? cached.models }
      }
      this.logger?.warn?.(`${provider}: 模型目录拉取失败：${msg}`)
      return { models: [], detailed: [] }
    }
  }

  async #models(provider, opts) {
    return (await this.#catalog(provider, opts)).models
  }

  async listModels(provider, opts) {
    const models = await this.#models(provider, opts)
    return models.map((entry) => normalizeModel(entry, provider))
  }

  /** 设置页专用：保留 `is_invisible_to_user` 等隐藏项，并透传三分类。 */
  async listDetailedModels(provider, opts) {
    const { detailed } = await this.#catalog(provider, opts)
    return detailed.map((entry) => ({
      ...normalizeModel(entry, provider),
      category: entry.category ?? 'public',
    }))
  }

  async resolveModel(provider, model) {
    const models = await this.#models(provider)
    const entry = models.find((m) => m.id === model)
    return normalizeModel(
      entry ?? { id: model, name: model, contextWindow: 131072 },
      provider,
    )
  }

  async *stream(options) {
    const provider = options.provider
    const cred = this.#credential(provider)
    if (!cred) {
      throw new LlmError(
        `${IDE_LABELS[provider] ?? provider} 还没登录。请先在桌面端登录，再完全退出 dsh 重启。`,
        'INVALID_CREDENTIAL',
      )
    }

    const model = safeModel(options.model)
    const host = TRAE_AGENT_HOST[provider]
    const useAgentV3 = supportsTraeAgentV3(provider)

    // agent-v3 把整段对话拍平成纯文本 prompt（无法带 image_url），图片只能降级占位；
    // 旧协议仍走真实图片解析。
    let makeRequest
    if (useAgentV3) {
      makeRequest = () => {
        try {
          return buildTraeV3Request({ ...options, model }, cred)
        } catch (error) {
          throw new LlmError(error?.message ?? 'TRAE 请求构造失败', 'INVALID_REQUEST', { cause: error })
        }
      }
    } else {
      // 有附件服务就把图片真实发出去（data URL），否则退回文本占位。
      // 没有附件服务时 imageToDataUrl 也会走本地磁盘兜底，读不到才返回 null 塞占位。
      const store = this.getAttachments?.()
      const resolveImage = (block) => imageToDataUrl(store, block, {
        provider,
        model,
        imageRequestTarget: this.imageRequestTarget?.bind(this),
        signal: options.signal,
      })
      let body
      try {
        body = resolveImage
          ? await prepareTraeBodyWithImages({ ...options, model }, resolveImage)
          : prepareTraeBody({ ...options, model })
      } catch (error) {
        throw new LlmError(error?.message ?? 'TRAE 请求构造失败', 'INVALID_REQUEST', { cause: error })
      }
      const payload = JSON.stringify(body)
      makeRequest = () => ({
        url: `${host}${TRAE_ENDPOINTS.chat}`,
        headers: traeHeaders(cred.token, cred.uid),
        body: payload,
      })
    }
    // 先构造一次：参数非法（空内容 / 非法工具定义）在这里就以 INVALID_REQUEST 报出，
    // 不进入重试循环。
    const firstRequest = makeRequest()

    let response
    // 等响应头自己计时：undici 默认要等 5 分钟，期间界面只有一个转圈，
    // 很容易被当成「模型在思考」。压到几十秒并重试一次，失败也说得清。
    const guard = createHeadersGuard(options.signal, headersTimeoutMs())
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const request = attempt === 0 ? firstRequest : makeRequest()
          response = await this.fetchImpl(request.url, {
            method: 'POST',
            headers: request.headers,
            body: request.body,
            signal: guard.signal,
            redirect: 'error',
          })
          break
        } catch (error) {
          if (options.signal?.aborted) throw error
          if (guard.timedOut) {
            if (attempt === 0) {
              this.logger?.warn?.(`${provider}: ${Math.round(headersTimeoutMs() / 1000)} 秒没等到响应头，重试一次`)
              guard.rearm()
              continue
            }
            throw new LlmError(
              headersTimeoutMessage(IDE_LABELS[provider], headersTimeoutMs(), { attempt: 2 }),
              'UPSTREAM_UNREACHABLE',
              { cause: error },
            )
          }
          const transient = /ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|EPIPE/i.test(
            `${error?.cause?.code ?? ''} ${error?.message ?? ''}`,
          )
          if (attempt === 0 && transient) {
            await new Promise((resolve) => setTimeout(resolve, 400))
            guard.rearm()
            continue
          }
          throw error
        }
      }
    } catch (error) {
      // 没拿到响应头就失败了：先停表，别让计时器吊着进程（重试计时是 90 秒级）。
      guard.dispose()
      if (options.signal?.aborted) throw error
      if (error instanceof LlmError) throw error
      throw new LlmError(describeFetchError(error, IDE_LABELS[provider]), 'UPSTREAM_UNREACHABLE', { cause: error })
    }
    guard.stop()

    try {
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const exhausted = response.status === 429
          || /quota|credit|usage.*limit|insufficient|额度|积分/i.test(detail)
        if (exhausted && typeof this.onExhausted === 'function') {
          const switched = this.onExhausted(provider, cred.id)
          if (switched && switched.id !== cred.id) {
            this.logger?.warn?.(`${provider}: 账号 ${cred.uid} 额度耗尽，已切到 ${switched.uid}`)
            this.cache.delete(provider)
            yield* this.stream({ ...options, model })
            return
          }
        }
        const hint = response.status === 401
          ? '。桌面端登录态可能已过期，请重新登录 TRAE 后重启 dsh'
          : exhausted
            ? '。当前账号额度用完，且没有其他可用账号可以切换'
            : ''
        throw new LlmError(
          `${IDE_LABELS[provider]} 拒绝了请求（HTTP ${response.status}）：${detail.slice(0, 600)}${hint}`,
          response.status === 401 ? 'INVALID_CREDENTIAL' : 'UPSTREAM_ERROR',
          { status: response.status },
        )
      }

      yield* traeChunks(response, { signal: guard.signal, accumulateUsage: useAgentV3 })
    } finally {
      guard.dispose()
    }
  }
}

/** 供设置页与 apply() 共用的 provider 列表。 */
export const IDE_PROVIDERS = Object.keys(IDE_LABELS)
export { IDE_LABELS }
