/**
 * 传输层错误的翻译。
 *
 * `fetch failed` 本身没有信息量：Node 的 undici 把真实原因塞在 `error.cause.code`
 * 里（ECONNRESET / ENOTFOUND / UND_ERR_CONNECT_TIMEOUT…），不翻出来就只能看到一句
 * 干巴巴的 fetch failed，容易让人误判成「额度用完」或「上下文超限」。
 *
 * 这里只做一件事：把 code 翻成人话，并明确写清「这不是额度问题」。
 *
 * @module dsh-workbuddy/net-error
 */

const HINTS = {
  ENOTFOUND: 'DNS 解析失败 —— 域名查不到，检查网络或 DNS 设置',
  EAI_AGAIN: 'DNS 暂时解析不了 —— 网络不稳或 DNS 被拦截',
  ECONNREFUSED: '连接被拒绝 —— 可能被代理或防火墙拦了',
  ECONNRESET: '连接被上游重置 —— 多为网络抖动、代理中断，或长连接被掐',
  EPIPE: '连接已断开 —— 上游提前关了套接字',
  ETIMEDOUT: '连接超时 —— 网络慢或被墙',
  UND_ERR_CONNECT_TIMEOUT: '连接超时 —— 网络慢或被墙',
  UND_ERR_HEADERS_TIMEOUT: '等响应头超时 —— 上游长时间没有回应',
  UND_ERR_BODY_TIMEOUT: '读响应体超时 —— 上游中途卡住',
  UND_ERR_SOCKET: '连接中途断开 —— 网络抖动',
  UND_ERR_CLOSED: '连接被提前关闭',
  CERT_HAS_EXPIRED: 'HTTPS 证书过期 —— 可能被中间人代理',
  SELF_SIGNED_CERT_IN_CHAIN: '证书链不被信任 —— 可能被中间人代理',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书链不被信任 —— 可能被中间人代理',
}

/**
 * @param {unknown} error - fetch() 抛出的错误
 * @param {string} label - 上游名（如 "WorkBuddy 上游"）
 * @returns {string} 可直接展示给人看的一句话
 */
export function describeFetchError(error, label = '上游') {
  const code = String(error?.cause?.code ?? error?.code ?? '')
  const hint = HINTS[code] ?? '传输层失败 —— 请求没到上游，既不是额度用完，也不是上下文超限'
  const detail = [error?.message, code].filter(Boolean).join(' / ')
  return `连不上 ${label}：${hint}${detail ? `（${detail}）` : ''}`
}

/**
 * 等响应头的上限（毫秒）。
 *
 * 正常时上游几百毫秒就回 SSE 头；90 秒还没动静基本就是挂住了。超大请求体
 * （十几万 token）也给得下——真慢到这份上，换条连接重试更靠谱。
 * 用 `WORKBUDDY_HEADERS_TIMEOUT_MS` 可覆盖（下限 100ms，方便测试）。
 */
export function headersTimeoutMs(envValue = process.env.WORKBUDDY_HEADERS_TIMEOUT_MS) {
  const raw = Number(envValue)
  return Number.isFinite(raw) && raw >= 100 ? raw : 90_000
}

/**
 * 只给「等响应头」这一段加超时。
 *
 * 为什么要自己管：Node 的 fetch（undici）默认 `headersTimeout` 是 5 分钟。
 * 上游挂住时，这 5 分钟里界面只有一个转圈，看起来跟「模型在思考」一模一样，
 * 于是人就干等着。压到几十秒并在错误里说清「上游没响应，不是在想」，
 * 才不会再把超时误当成思考。
 *
 * 拿到响应头之后必须 `stop()`：超时只约束「等到头」这一段，不能掐正在
 * 正常输出的流（思考型模型正文可能要跑几分钟）。
 *
 * @param {AbortSignal} [outerSignal] - 宿主传进来的取消信号
 * @param {number} ms - 等响应头的上限
 */
export function createHeadersGuard(outerSignal, ms) {
  let controller = new AbortController()
  let timedOut = false
  let timer

  const onOuterAbort = () => controller.abort(outerSignal?.reason)

  const arm = () => {
    clearTimeout(timer)
    timedOut = false
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('headers timeout'))
    }, ms)
  }

  // 每次重试都换一个干净的 controller：已经 abort 过的 signal 不能复用，
  // 否则第二次 fetch 会立刻带着上一次的「headers timeout」失败。
  const reset = () => {
    clearTimeout(timer)
    controller = new AbortController()
    if (outerSignal?.aborted) controller.abort(outerSignal.reason)
    arm()
  }

  if (outerSignal) {
    if (outerSignal.aborted) controller.abort(outerSignal.reason)
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true })
  }
  arm()

  return {
    get signal() {
      return controller.signal
    },
    get timedOut() {
      return timedOut
    },
    /** 重试前换一条干净的信号并重新计时。 */
    rearm: reset,
    /** 拿到响应头：停止计时，但仍保留宿主的取消能力（正文还在流）。 */
    stop() {
      clearTimeout(timer)
      timer = undefined
    },
    dispose() {
      clearTimeout(timer)
      timer = undefined
      outerSignal?.removeEventListener('abort', onOuterAbort)
    },
  }
}

/** 等响应头超时的统一文案：明确区分「上游挂住」与「模型在思考」。 */
export function headersTimeoutMessage(label, ms, { bytes, attempt = 1 } = {}) {
  const size = Number.isFinite(bytes) && bytes > 0 ? `，本次请求体 ${(bytes / 1024 / 1024).toFixed(1)} MB` : ''
  const tries = attempt > 1 ? `重试 ${attempt - 1} 次仍未响应` : '上游没返回响应头'
  return `连不上 ${label}：等 ${Math.round(ms / 1000)} 秒没等到响应头（${tries}${size}）`
    + ' —— 这是上游挂住或请求被卡，不是模型在思考'
}

/** 这些错误值得重试一次：纯传输层抖动，重发通常就过了。 */
export function isTransientNetworkError(error) {
  const code = String(error?.cause?.code ?? error?.code ?? '')
  return [
    'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  ].includes(code)
}
