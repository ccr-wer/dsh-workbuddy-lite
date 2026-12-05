/**
 * TRAE 国内 / 国际版的原生 LlmAdapter。
 *
 * 不走本地桥接进程，也不占端口：直接读桌面端已登录的凭据，按 SOLO 协议
 * 请求上游，把 SSE 翻成 dsh 的 StreamChunk。模型目录缓存 10 分钟。
 *
 * @module dsh-workbuddy/ide-adapter
 */
import { loadDshLlm } from './dsh-llm.js'
import { describeFetchError } from './net-error.js'
import {
  TRAE_AGENT_HOST,
  TRAE_ENDPOINTS,
  fetchTraeModels,
  prepareTraeBody,
  safeModel,
  traeHeaders,
} from './ide-protocol.js'
import { traeChunks } from './ide-stream.js'

const { LlmAdapter, LlmError } = await loadDshLlm()

const IDE_LABELS = {
  'trae-cn': 'TRAE 国内版',
  'trae-global': 'TRAE 国际版',
}
const IMAGE_OK = ['text', 'image']
const MODEL_TTL = 10 * 60 * 1000

/** 只保留 dsh 真正需要的模型字段，避免上游私有字段漏到 UI。 */
function normalizeModel(entry, provider) {
  return {
    provider,
    id: entry.id,
    name: entry.name || entry.id,
    description: entry.description || undefined,
    inputModalities: IMAGE_OK,
    context: { contextWindow: Number(entry.contextWindow) > 0 ? Number(entry.contextWindow) : 131072 },
  }
}

export class IdeAdapter extends LlmAdapter {
  /**
   * @param {object} deps
   * @param {Function} deps.getCredential - (id) => 当前凭据（兼容旧接口）
   * @param {Function} [deps.listAccounts] - (id) => 账号池里的全部账号
   * @param {Function} [deps.onExhausted] - (id, accountId) => 切到下一个账号
   * @param {Function} [deps.fetchImpl]
   * @param {object} [deps.logger]
   */
  constructor({ getCredential, listAccounts, onExhausted, fetchImpl = fetch, logger } = {}) {
    super()
    this.getCredential = getCredential
    this.listAccounts = listAccounts
    this.onExhausted = onExhausted
    this.fetchImpl = fetchImpl
    this.logger = logger
    this.cache = new Map()
  }

  /** 凭据变化（重新登录 / 换号）后调它，避免模型目录串到旧账号。 */
  invalidate(provider) {
    if (provider) this.cache.delete(provider)
    else this.cache.clear()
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

  /** 模型目录：优先缓存，过期后重新拉；上游失败时返回上次成功的结果。 */
  async #models(provider, { signal } = {}) {
    const cred = this.#credential(provider)
    if (!cred) return []
    const cached = this.cache.get(provider)
    if (cached && Date.now() - cached.at < MODEL_TTL) return cached.models
    try {
      const models = await fetchTraeModels(provider, cred, { fetchImpl: this.fetchImpl, signal })
      this.cache.set(provider, { at: Date.now(), models })
      return models
    } catch (error) {
      if (cached?.models?.length) {
        this.logger?.warn?.(`${provider}: 模型目录刷新失败，沿用缓存：${error?.message ?? error}`)
        return cached.models
      }
      this.logger?.warn?.(`${provider}: 模型目录拉取失败：${error?.message ?? error}`)
      return []
    }
  }

  async listModels(provider) {
    const models = await this.#models(provider)
    return models.map((entry) => normalizeModel(entry, provider))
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
    let body
    try {
      body = prepareTraeBody({ ...options, model })
    } catch (error) {
      throw new LlmError(error?.message ?? 'TRAE 请求构造失败', 'INVALID_REQUEST', { cause: error })
    }

    let response
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          response = await this.fetchImpl(`${host}${TRAE_ENDPOINTS.chat}`, {
            method: 'POST',
            headers: traeHeaders(cred.token, cred.uid),
            body: JSON.stringify(body),
            signal: options.signal,
            redirect: 'error',
          })
          break
        } catch (error) {
          if (options.signal?.aborted) throw error
          const transient = /ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|EPIPE/i.test(
            `${error?.cause?.code ?? ''} ${error?.message ?? ''}`,
          )
          if (attempt === 0 && transient) {
            await new Promise((resolve) => setTimeout(resolve, 400))
            continue
          }
          throw error
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      throw new LlmError(describeFetchError(error, IDE_LABELS[provider]), 'UPSTREAM_UNREACHABLE', { cause: error })
    }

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

    yield* traeChunks(response, { signal: options.signal })
  }
}

/** 供设置页与 apply() 共用的 provider 列表。 */
export const IDE_PROVIDERS = Object.keys(IDE_LABELS)
export { IDE_LABELS }
