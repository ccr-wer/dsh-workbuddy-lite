/**
 * Qoder 两套网关账号体系的原生 LlmAdapter。
 *
 * id 沿用 qoder-cn / qoder-global 保持兼容；这里说的「版本」只指
 * authenticationContext 里的 openapi host，不代表客户端产品版本，
 * 也不由 GitHub / Google / 邮箱等登录方式决定。
 *
 * 协议（设备授权 + COSY 签名网关 + 自定义 base64）在 qoder-protocol.js；
 * 这里只负责把 dsh 的 options 翻成网关请求、把网关双层 SSE 翻回 StreamChunk。
 *
 * @module dsh-workbuddy/qoder-adapter
 */
import { loadDshLlm } from './dsh-llm.js'
import { describeFetchError } from './net-error.js'
import { translateStream } from './adapter.js'
import { readSse } from './upstream.js'
import { formatQoderUpstreamError } from './qoder-stream.js'
import { isAliasModel } from './model-classify.js'
import { createModelChangeNotifier } from './model-change.js'
import { sessionKey, stableUuid } from './session-affinity.js'
import {
  QODER,
  QODER_GLOBAL,
  buildCosyBearer,
  cosyHeaders,
  fetchQoderModels,
  newCosySession,
  qEncode,
  refreshDeviceIdentity,
  toQoderRequest,
} from './qoder-protocol.js'

const { LlmAdapter, LlmError } = await loadDshLlm()

const LABELS = {
  'qoder-cn': 'Qoder 国内网关',
  'qoder-global': 'Qoder qoder.com 账号',
}
const CFG = { 'qoder-cn': QODER, 'qoder-global': QODER_GLOBAL }
const IMAGE_OK = ['text', 'image']
const MODEL_TTL = 10 * 60 * 1000

function toEpochMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000
  if (typeof v === 'string' && v.trim()) {
    const num = Number(v)
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? num : num * 1000
    const parsed = Date.parse(v)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** dsh 把长系统提示放在 options.system；Qoder 协议只认 messages，先并进去。 */
export function qoderAdapterMessages(options) {
  const messages = []
  if (typeof options.system === 'string' && options.system.trim()) {
    messages.push({ role: 'system', content: options.system })
  }
  for (const message of Array.isArray(options.messages) ? options.messages : []) messages.push(message)
  return messages
}

function normalizeModel(entry, provider) {
  return {
    provider,
    id: entry.id,
    name: entry.displayName || entry.id,
    description: entry.description || undefined,
    inputModalities: IMAGE_OK,
    context: { contextWindow: 131072 },
  }
}

/** 网关 wrapper.body 是字符串化的 OpenAI chunk，先拆包再交给通用转换器。 */
async function* unwrapFrames(response, signal) {
  for await (const wrapper of readSse(response)) {
    if (signal?.aborted) return
    // 上游把业务错误伪装成 HTTP 200 的 SSE 帧（statusCodeValue>=400），
    // 或塞进 error / details 字段。只取 message 会丢掉最内层的真实原因。
    const status = Number(wrapper?.statusCodeValue)
    if (wrapper?.error || (Number.isFinite(status) && status >= 400)) {
      throw new LlmError(
        formatQoderUpstreamError(wrapper),
        status === 401 ? 'INVALID_CREDENTIAL' : 'UPSTREAM_ERROR',
        Number.isFinite(status) ? { status } : undefined,
      )
    }
    if (typeof wrapper?.body !== 'string' || !wrapper.body) continue
    try { yield JSON.parse(wrapper.body) } catch { /* 畸形帧跳过 */ }
  }
}

export class QoderAdapter extends LlmAdapter {
  constructor({ getCredential, saveCredential, listAccounts, onExhausted, onModelsChanged, fetchImpl = fetch, logger } = {}) {
    super()
    this.getCredential = getCredential
    this.saveCredential = saveCredential
    this.listAccounts = listAccounts
    this.onExhausted = onExhausted
    this.fetchImpl = fetchImpl
    this.logger = logger
    this.cache = new Map()
    this.errors = new Map()
    this.refreshing = new Map()
    this.changes = createModelChangeNotifier(onModelsChanged)
  }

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
    return Object.hasOwn(LABELS, provider)
  }

  #credential(provider) {
    if (!this.#known(provider)) return null
    const cred = this.getCredential?.(provider)
    return cred?.token && cred?.uid ? cred : null
  }

  providerInfo(provider) {
    return { id: provider, name: LABELS[provider] ?? provider }
  }

  /** token 到期前刷新；refresh token 会轮换，必须写回。并发只刷一次。 */
  async #token(provider, signal, { force = false } = {}) {
    const cred = this.#credential(provider)
    if (!cred) throw new LlmError(`${LABELS[provider]} 尚未登录，请在设置页点「登录」`, 'INVALID_CREDENTIAL')
    const exp = toEpochMs(cred.expiresAt)
    if (!force && (!exp || exp > Date.now() + 10 * 60 * 1000)) return cred.token
    if (!cred.refreshToken) {
      if (!force && exp && exp <= Date.now()) {
        throw new LlmError(`${LABELS[provider]} 登录已过期且无 refresh token，请重新登录`, 'INVALID_CREDENTIAL')
      }
      return cred.token
    }
    if (this.refreshing.has(provider)) return this.refreshing.get(provider)

    const pending = (async () => {
      const cfg = CFG[provider]
      const fresh = await refreshDeviceIdentity(cred, this.fetchImpl, cfg)
      this.saveCredential?.(provider, fresh)
      this.cache.delete(provider)
      return fresh.token
    })()
    this.refreshing.set(provider, pending)
    const done = () => this.refreshing.delete(provider)
    void pending.then(done, done)
    return pending
  }

  async #models(provider, { signal, force = false } = {}) {
    const cred = this.#credential(provider)
    if (!cred) {
      this.cache.delete(provider)
      this.errors.delete(provider)
      return []
    }
    const accountKey = `${cred.id ?? ''}:${cred.uid ?? ''}:${cred.token ? String(cred.token).slice(0, 12) : ''}`
    const cached = this.cache.get(provider)
    if (!force && cached && cached.accountKey === accountKey && Date.now() - cached.at < MODEL_TTL) {
      return cached.models
    }
    try {
      let token = await this.#token(provider, signal)
      let models
      try {
        models = await fetchQoderModels({ ...cred, token }, {
          fetchImpl: this.fetchImpl,
          signal,
          cfg: CFG[provider],
        })
      } catch (err) {
        if ((err?.status === 401 || err?.status === 403) && cred.refreshToken) {
          token = await this.#token(provider, signal, { force: true })
          const freshCred = this.#credential(provider) ?? cred
          models = await fetchQoderModels({ ...freshCred, token }, {
            fetchImpl: this.fetchImpl,
            signal,
            cfg: CFG[provider],
          })
        } else {
          throw err
        }
      }
      this.errors.delete(provider)
      this.cache.set(provider, { at: Date.now(), accountKey, models })
      // 后台重拉发现模型集合变了 → 通知宿主刷新主界面选择器。
      this.changes.note(provider, models, { force })
      return models
    } catch (error) {
      const msg = String(error?.message ?? error)
      this.errors.set(provider, msg)
      if (!force && cached?.accountKey === accountKey && cached?.models?.length) {
        this.logger?.warn?.(`${provider}: 模型目录刷新失败，沿用缓存：${msg}`)
        return cached.models
      }
      this.logger?.warn?.(`${provider}: 模型目录拉取失败：${msg}`)
      return []
    }
  }

  async listModels(provider, opts) {
    return (await this.#models(provider, opts)).map((entry) => normalizeModel(entry, provider))
  }

  /** 设置页专用：透传三分类。 */
  async listDetailedModels(provider, opts) {
    return (await this.#models(provider, opts)).map((entry) => {
      const base = normalizeModel(entry, provider)
      const alias = isAliasModel(base.id, base.name)
      return {
        ...base,
        category: entry.category ?? (alias ? 'alias' : 'public'),
      }
    })
  }

  async resolveModel(provider, model) {
    const entries = await this.#models(provider)
    const entry = entries.find((m) => m.id === model)
    return normalizeModel(entry ?? { id: model }, provider)
  }

  async *stream(options) {
    const provider = options.provider
    const cred = this.#credential(provider)
    if (!cred) {
      throw new LlmError(`${LABELS[provider] ?? provider} 尚未登录，请在设置页点「登录」`, 'INVALID_CREDENTIAL')
    }
    const cfg = CFG[provider]
    const models = await this.#models(provider, { signal: options.signal })
    const modelKey = models.some((m) => m.id === options.model)
      ? options.model
      : models[0]?.id
    if (!modelKey) {
      throw new LlmError(`${LABELS[provider]} 暂时拿不到模型列表，请稍后点「刷新模型」重试`, 'UPSTREAM_ERROR')
    }

    // dsh Agent 把长系统提示放在 options.system，messages 里可能只有工具结果甚至为空。
    // 不并进去会生成空 prompt，上游返回 400 / invalid_parameter_error。
    const key = sessionKey(options)
    const sessionId = key ? stableUuid(key) : undefined
    let body
    try {
      body = toQoderRequest({
        messages: qoderAdapterMessages(options),
        temperature: options.temperature,
        max_tokens: options.maxTokens,
        reasoning_effort: options.reasoningEffort,
        tool_choice: options.toolChoice,
        tools: options.tools,
      }, modelKey, cred.userType ?? 'personal_standard', { sessionId })
    } catch (error) {
      throw new LlmError(error?.message ?? 'Qoder 请求构造失败', 'INVALID_REQUEST', { cause: error })
    }

    const token = await this.#token(provider, options.signal)
    // 刷新令牌会写回账号池，这里要重新取一次凭据，避免把已轮换作废的 refresh token
    // 塞进 COSY 身份块。
    const latest = this.#credential(provider) ?? cred
    const identity = { ...latest, token }
    const session = newCosySession(identity)
    const encoded = qEncode(JSON.stringify(body))
    const path = cfg.chatPath.split('?')[0]
    const date = String(Math.floor(Date.now() / 1000))
    const bearer = buildCosyBearer(session, date, encoded, path)
    const headers = cosyHeaders(session, identity, bearer, date, 'text/event-stream')

    let response
    try {
      response = await this.fetchImpl(`${cfg.gateway}${cfg.chatPath}`, {
        method: 'POST',
        headers,
        body: encoded,
        signal: options.signal,
        redirect: 'error',
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      throw new LlmError(describeFetchError(error, LABELS[provider]), 'UPSTREAM_UNREACHABLE', { cause: error })
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new LlmError(
        `${LABELS[provider]} 拒绝了请求（HTTP ${response.status}）：${detail.slice(0, 600)}`,
        response.status === 401 ? 'INVALID_CREDENTIAL' : 'UPSTREAM_ERROR',
        { status: response.status },
      )
    }

    let exhausted = false
    try {
      yield* translateStream(unwrapFrames(response, options.signal), options)
    } catch (error) {
      exhausted = /额度|订阅|quota|credit|insufficient/i.test(String(error?.message ?? ''))
      if (!exhausted) throw error
      const switched = typeof this.onExhausted === 'function'
        ? this.onExhausted(provider, cred.id)
        : null
      if (!switched || switched.id === cred.id) throw error
      this.logger?.warn?.(`${provider}: 账号 ${cred.uid} 额度耗尽，已切到 ${switched.uid}`)
      this.cache.delete(provider)
      yield* this.stream({ ...options, model: modelKey })
    }
    void exhausted
  }
}

export { LABELS as QODER_LABELS, CFG as QODER_CFG }
