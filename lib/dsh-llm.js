/**
 * `@deepseek-ai/dsh-llm` 的可选加载。
 *
 * 为什么不直接 `import`：插件是以软链方式装进 profile 的
 * （`node_modules/dsh-workbuddy -> D:\dsh-workbuddy`），Node 解析软链时会把
 * 模块 URL 还原成真实路径 `D:\dsh-workbuddy\lib\adapter.js`，于是裸模块
 * `@deepseek-ai/dsh-llm` 要从插件自己的目录往上找 —— 找不到 profile 里的那份。
 * 桌面版更麻烦：内核打进 Electron，`profiles/node_modules` 里只有一条指向
 * 别处 npm 全局安装的软链，换台机器/换个用户这条链就断了（实测就断在
 * 指向别的用户目录的软链上，读不了）。一旦 import 失败，整个插件在加载阶段
 * 就挂了，表现为「装上了但模型列表里什么都没有」。
 *
 * 所以这里先试真实包，拿不到就退到本地最小实现。退路是安全的：
 * `ctx.llm.registerAdapter()` 只做鸭子类型检查（`providerInfo` /
 * `providerRetryPolicy` / `prepareCall` / `stream`），不验 `instanceof`；
 * 拿到真实包时行为与直连完全一致。
 *
 * @module dsh-workbuddy/dsh-llm
 */

/** 真实包拿不到时的最小实现，方法签名与 dsh-llm 的 LlmAdapter 逐一对齐。 */
const FALLBACK = (() => {
  class LlmAdapter {
    providerInfo(provider) {
      return { id: provider, name: provider }
    }

    providerRetryPolicy(_provider) {}

    imageRequestPricing(_provider, _model) {}

    imageRequestTarget(_provider, _model, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes }
    }

    listModels(_provider) {
      return Promise.resolve([])
    }

    async prepareCall(provider, model, signal) {
      return {
        model: await this.resolveModel(provider, model, signal),
        stream: (options) => this.stream(options),
      }
    }
  }

  class LlmError extends Error {
    constructor(message, code, options) {
      if (typeof message !== 'string' || message.length === 0) throw new Error('LlmError message must be a non-empty string')
      if (typeof code !== 'string' || code.length === 0) throw new Error('LlmError code must be a non-empty string')
      super(message, options?.cause === undefined ? undefined : { cause: options.cause })
      this.name = 'LlmError'
      this.code = code
      this.failure = Object.freeze({
        message,
        code,
        ...(options?.status === undefined ? {} : { status: options.status }),
        ...(options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs }),
        ...(options?.requestId === undefined ? {} : { requestId: options.requestId }),
      })
    }
  }

  /**
   * dsh 的归属头只有一条 `user-agent: deepseek-harness/<ver> …`，而它恰好是
   * 上游渠道校验盯着的东西（发出去就 400 / 11128）。真实包在的时候我们照调、
   * 再由 mergeHeaders 丢掉同名的；退路里干脆不发，语义上更干净。
   */
  function attributionHeaders() {
    return {}
  }

  return { LlmAdapter, LlmError, attributionHeaders, source: 'fallback' }
})()

let pending

/**
 * 取 dsh 的 llm 接口。只解析一次，后续调用复用同一个 Promise。
 * @returns {Promise<{ LlmAdapter: Function, LlmError: Function, attributionHeaders: Function, source: 'package' | 'fallback' }>}
 */
export function loadDshLlm() {
  pending ??= (async () => {
    try {
      const mod = await import('@deepseek-ai/dsh-llm')
      return { ...mod, source: 'package' }
    } catch {
      return FALLBACK
    }
  })()
  return pending
}
