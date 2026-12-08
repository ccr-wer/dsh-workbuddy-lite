/**
 * 会话级稳定标识：同一 dsh 会话多轮请求必须复用同一个上游会话 ID。
 *
 * 为什么需要：WorkBuddy / Qoder 的上游缓存按会话+账号+模型定位。原先每个
 * 请求都随机生成 `X-Conversation-ID` / `session_id`，多轮之间缓存找不到，
 * 命中率自然低。dsh 的 `GenerateOptions.sessionId` 已经是稳定的会话标识，
 * 优先直接使用；没有时退到「system + 首条用户消息 + 工具名」的稳定哈希。
 *
 * 注意：这里只生成模型不可见的传输元数据，不改请求正文，不改变 tools /
 * system / messages 的顺序和字节，避免反过来破坏前缀缓存。
 *
 * @module dsh-workbuddy/session-affinity
 */
import { createHash } from 'node:crypto'

/** 从 content 里抽纯文本；兼容 dsh 的 block 数组。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/**
 * 会话键：优先用宿主给的 sessionId，否则用稳定前缀做兜底。
 *
 * 兜底只用会话开头不会变的内容，不能把整段历史算进去，否则每轮都会变。
 * 没有足够信息时返回 null，由调用方退回随机 ID，绝不硬造一个可能串会话的键。
 *
 * @param {object} options - dsh GenerateOptions。
 * @returns {string | null}
 */
export function sessionKey(options) {
  if (options?.sessionId) return String(options.sessionId)

  const messages = Array.isArray(options?.messages) ? options.messages : []
  const firstUser = messages.find((message) => message?.role === 'user')
  const system = typeof options?.system === 'string' ? options.system : ''
  const firstUserText = firstUser ? textOf(firstUser.content) : ''
  const tools = Array.isArray(options?.tools)
    ? options.tools.map((tool) => String(tool?.name ?? '')).filter(Boolean)
    : []

  if (!system && !firstUserText && tools.length === 0) return null
  return createHash('sha256')
    .update(JSON.stringify({ system, firstUser: firstUserText.slice(0, 4000), tools }))
    .digest('hex')
    .slice(0, 32)
}

/** 稳定 32 位十六进制 ID（WorkBuddy 的 X-Conversation-ID 形状）。 */
export function stableHex(key, length = 32) {
  return createHash('sha256')
    .update(String(key))
    .digest('hex')
    .slice(0, Math.max(1, Math.min(64, Number(length) || 32)))
}

/** 稳定 UUID（Qoder 的 session_id 形状），同一 key 永远得到同一个值。 */
export function stableUuid(key) {
  const hex = createHash('sha256').update(String(key)).digest('hex')
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}
