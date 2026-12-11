/**
 * 把模型写在正文里的文本工具调用还原成结构化 tool_calls。
 *
 * 为什么需要：Qoder 的 `messages` 只接受 `{role, contents:[{type:'text'}]}`，
 * 历史里的 tool_calls 只能序列化成 `[tool_call id=X name=Y] {JSON}` 文本。
 * 模型看到这个格式会模仿，把工具调用当正文输出；dsh 解析不到结构化
 * tool_calls，工具不执行、正文变成一大段垃圾。
 *
 * 这里做反向解析：实时扫描 content 流，识别 `[tool_call ...] {JSON}` 并切成
 * 结构化 tool_calls。跨 chunk 的标记与 JSON 会先缓冲，收全再处理。
 *
 * @module dsh-workbuddy/tool-call-repair
 */
import { randomUUID } from 'node:crypto'

const MARK = '[tool_call'

/**
 * 分隔符 = 真空白 或 字面转义序列。
 *
 * 有模型会把整段输出压成一行、用字面 `\n`（反斜杠 + n）当换行符，于是标记头
 * 和参数 JSON 之间隔着的是两个可见字符而不是空白。只认 `\s` 时 `]` 后面读到
 * 反斜杠就以为 JSON 没开始，整段一直缓冲到流结束、原样吐成正文。
 */
const SEP = String.raw`(?:\s|\\[nrt])`
const HEAD_RE = new RegExp(String.raw`^\[tool_call${SEP}+id=([^\]\s\\]*)${SEP}+name=([^\]\s\\]+)\]`)

/** 跳过 `]` 与参数 JSON 之间的空白 / 字面 `\n` `\r` `\t`，返回 JSON 起点。 */
function skipSeparators(text, from) {
  let i = from
  for (;;) {
    const ch = text[i]
    if (ch === undefined) return i
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '\\' && /[nrt]/.test(text[i + 1] ?? '')) { i += 2; continue }
    return i
  }
}

/** 末尾有多少字符正好是 MARK 的前缀：跨 chunk 的标记不能提前 flush。 */
function partialMarkLength(text) {
  const max = Math.min(MARK.length - 1, text.length)
  for (let n = max; n > 0; n -= 1) {
    if (text.endsWith(MARK.slice(0, n))) return n
  }
  return 0
}

/**
 * 从 start（必须是 `{` 或 `[`）找配平的结束位置。
 * 字符串内的括号、转义引号都不计数，避免把参数里的 JSON 片段截断。
 */
function balancedEnd(text, start) {
  const open = text[start]
  if (open !== '{' && open !== '[') return -1
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** 从工具定义里取名字，兼容 `{name}` 与 `{type:'function',function:{name}}`。 */
function toolName(tool) {
  return String(tool?.function?.name ?? tool?.name ?? '').trim()
}

/** 模型有时会给 id / name 加引号（`id="call_x"`），去掉再比对。 */
function unquote(v) {
  const s = String(v ?? '').trim()
  return /^(['"]).*\1$/.test(s) ? s.slice(1, -1) : s
}

/**
 * @param {{ tools?: Array, newId?: () => string }} [options]
 *   tools 给了就做白名单校验：不在本轮工具清单里的 name 当普通文本，
 *   避免把正文里正常提到的 `[tool_call ...]` 误判成真实调用。
 * @returns {{ push(text: string): Array<{text?: string, call?: object}>, flush(): Array }}
 */
export function createTextToolCallRepairer({ tools, newId } = {}) {
  const allowed = Array.isArray(tools) && tools.length > 0
    ? new Set(tools.map(toolName).filter(Boolean))
    : null
  const makeId = typeof newId === 'function'
    ? newId
    : () => `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`
  let buffer = ''

  const drain = (final) => {
    const events = []
    for (;;) {
      if (!buffer) break
      const at = buffer.indexOf(MARK)
      if (at < 0) {
        // 没有完整标记；非结束时把末尾可能是标记前缀的部分留下。
        const keep = final ? 0 : partialMarkLength(buffer)
        const text = buffer.slice(0, buffer.length - keep)
        if (text) events.push({ text })
        buffer = buffer.slice(buffer.length - keep)
        break
      }
      if (at > 0) {
        events.push({ text: buffer.slice(0, at) })
        buffer = buffer.slice(at)
        continue
      }
      // buffer 以标记开头，先等头部 `[tool_call id=.. name=..]` 收全。
      const head = HEAD_RE.exec(buffer)
      if (!head) {
        if (final) { events.push({ text: buffer }); buffer = '' }
        break
      }
      const rest = buffer.slice(head[0].length)
      const start = skipSeparators(rest, 0)
      const end = balancedEnd(rest, start)
      if (end < 0) {
        // 参数 JSON 还没收全，等下一个 chunk。
        if (final) { events.push({ text: buffer }); buffer = '' }
        break
      }
      const rawId = unquote(head[1])
      const name = unquote(head[2])
      const args = rest.slice(start, end)
      const consumed = head[0].length + end
      const original = buffer.slice(0, consumed)
      buffer = buffer.slice(consumed)
      if (allowed && !allowed.has(name)) {
        events.push({ text: original })
        continue
      }
      events.push({ call: { id: makeId(), name, arguments: args, raw: rawId } })
    }
    return events
  }

  return {
    push(text) {
      if (typeof text !== 'string' || !text) return []
      buffer += text
      return drain(false)
    },
    flush() {
      return drain(true)
    },
  }
}
