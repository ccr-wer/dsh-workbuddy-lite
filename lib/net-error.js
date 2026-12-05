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

/** 这些错误值得重试一次：纯传输层抖动，重发通常就过了。 */
export function isTransientNetworkError(error) {
  const code = String(error?.cause?.code ?? error?.code ?? '')
  return [
    'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  ].includes(code)
}
