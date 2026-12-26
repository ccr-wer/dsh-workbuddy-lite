/**
 * TRAE 国内 / 国际版的请求协议。
 *
 * 两个版本共用同一套 SOLO 网关协议，只是 host 不同；这套字段映射来自
 * jiunianyyds/traework2api-android（MIT）的实测事实，由我们自己用 Node 重写。
 * 端点已用本机登录态实测：CN = trae-api-cn.mchost.guru，
 * 国际 = core-normal.traeapi.us（都会回 200 + config_info_list）。
 *
 * 几个不能改的坑：
 *   - X-Uid 为空时上游收连接却不吐数据，表现是请求挂死。
 *   - function 必须 solo_work_remote，新模型只挂在这个 function 下。
 *   - tools[].function.parameters 必须是字符串，不是对象。
 *   - 上游 SSE 是命名事件 output/token_usage/done/error，不是 OpenAI chunk。
 *
 * @module dsh-workbuddy/ide-protocol
 */
import { createHash } from 'node:crypto'
import { UNREADABLE_IMAGE_NOTE } from './image-attachment.js'
import { parseMultiplier } from './model-badge.js'
import {
  buildFamilyMaxMap,
  isAliasModel,
  isLegacyOutsideModel,
} from './model-classify.js'

export const TRAE_IDE = {
  appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  version: '0.1.43',
  versionCode: '20260716',
  brand: '83DG',
  osVersion: 'Windows 11 Pro',
}

/** 两版的 agent host（不是登录页 host；登录 host 只用来换 token）。 */
export const TRAE_AGENT_HOST = {
  'trae-cn': 'https://trae-api-cn.mchost.guru',
  'trae-global': 'https://core-normal.traeapi.us',
}

export const TRAE_ENDPOINTS = {
  chat: '/api/agent/v3/llm_utils_chat',
  models: '/api/ide/v1/get_detail_param',
  usage: '/trae/api/v2/pay/ide_user_ent_usage',
}

const FUNCTION = 'solo_work_remote'
const MODEL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
const FALLBACK_MODEL = 'DeepSeek-V4-Flash'

export function safeModel(model) {
  const value = String(model ?? '').trim()
  return MODEL_ID_RE.test(value) ? value : FALLBACK_MODEL
}

/**
 * 设备身份三件套：从 uid 确定性派生，同一账号稳定、不同账号天然隔离。
 *
 * 上游按**设备维度**判定请求：缺这套标识（或格式不对）会被当成「共用设备 /
 * 异常客户端」，在聊天接口回 `4011 exceeded the rate limit`、在签到接口回
 * `9074 操作太过频繁`——看起来像限流，其实是设备身份不独立。这两个坑都踩过。
 * 算法对齐 traework2api-android 的 TraeUpstream.kt（seed = salt:uid，
 * 反复 SHA-256(salt:seed || 计数器大端 4 字节) 取字节流）。
 */
function seededStream(seed, salt, nbytes) {
  const data = Buffer.from(`${salt}:${seed}`, 'utf8')
  const out = []
  let i = 0
  while (out.length < nbytes) {
    const counter = Buffer.alloc(4)
    counter.writeUInt32BE(i >>> 0, 0)
    out.push(...createHash('sha256').update(data).update(counter).digest())
    i += 1
  }
  return Buffer.from(out.slice(0, nbytes))
}

/** X-Device-Id：15 位纯数字（不是 hex，格式错了上游不认）。 */
export function deviceIdFor(uid) {
  const bytes = seededStream(String(uid), 'devid', 16)
  let out = ''
  for (let i = 0; i < 15; i += 1) out += String(bytes[i] % 10)
  return out
}

/** Vscode-Sessionid：64 位 hex。 */
export function sessionIdFor(uid) {
  return seededStream(String(uid), 'sess', 32).toString('hex').slice(0, 64)
}

/** X-Market-User-Id：确定性 UUID v4（修正 version / variant 位）。 */
export function marketUserIdFor(uid) {
  const bytes = seededStream(String(uid), 'market', 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const h = bytes.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** 请求头。token 只在内存里，绝不写日志。 */
export function traeHeaders(token, uid, { stream = true } = {}) {
  const id = String(uid ?? '')
  return {
    Accept: stream ? 'text/event-stream' : 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': `Trae/${TRAE_IDE.version}`,
    Authorization: `Cloud-IDE-JWT ${token}`,
    'X-Cloudide-Token': token,
    'X-Ide-Token': token,
    'X-Uid': id,
    'X-App-Id': TRAE_IDE.appId,
    'X-App-Version': 'default',
    'X-Ide-Version': TRAE_IDE.version,
    'X-Ide-Version-Code': TRAE_IDE.versionCode,
    'X-App-Version-Code': TRAE_IDE.versionCode,
    'X-Ide-Version-Type': 'stable',
    'X-Device-Type': 'windows',
    'X-OS-Version': TRAE_IDE.osVersion,
    'X-Device-Brand': TRAE_IDE.brand,
    'Request-Traffic-Type': 'prod',
    // 设备身份：缺这些会被上游判成共用设备 → 4011（聊天）/ 9074（签到）。
    'X-Market-Client-Id': 'VSCode 1.107.1',
    'X-Market-User-Id': marketUserIdFor(id),
    'X-Device-Id': deviceIdFor(id),
    'Vscode-Sessionid': sessionIdFor(id),
    'X-Lgw-Req-Sdk-Type': '3',
    'Package-Type': 'stable_cn',
    'X-Lscbd-Aid': '787976',
    'X-Lscbd-Platform': 'windows',
    'App-Version': '0.1.45',
    'X-User-Region': 'CN',
  }
}

const EMPTY_PARAMETERS = { type: 'object', properties: {} }

function objectParameters(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* 落到默认 schema */ }
  }
  return { ...EMPTY_PARAMETERS }
}

/**
 * 图片 block 只有 dsh 内部附件引用（attachmentId），TRAE 上游读不到，
 * 原样透传会直接触发 4001 param invalid。降级成一行文本说明。
 */
function imagePlaceholder(block) {
  const attachment = block?.attachment ?? {}
  const name = String(attachment.name ?? attachment.attachmentId ?? 'image').trim() || 'image'
  const media = String(attachment.mediaType ?? '').trim()
  return `[图片未随请求发送：${name}${media ? `（${media}）` : ''}]`
}

/**
 * dsh content block → TRAE content。
 *
 * TRAE 上游只接受 `{ type: 'text', text }`（tool-call 由 tool_calls 单独承载）。
 * 真实 Agent 会话里还会出现 reasoning / image / tool-addition / tool-removal
 * 等 dsh 私有 block，**任何一个原样透传都会让上游回 4001 param invalid**，
 * 所以这里严格白名单：已知类型转成安全文本，未知类型直接丢弃。
 */
function traeContent(message, resolveImage) {
  const content = message?.content
  if (typeof content === 'string') return content ? { out: [{ type: 'text', text: content }], pending: [] } : { out: [], pending: [] }
  if (!Array.isArray(content)) return { out: [], pending: [] }
  const out = []
  const pending = []
  for (const block of content) {
    if (typeof block === 'string') {
      if (block) out.push({ type: 'text', text: block })
      continue
    }
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      const text = String(block.text ?? block.content ?? '')
      if (text) out.push({ type: 'text', text })
      continue
    }
    // tool-call 由 traeToolCalls() 单独承载，不能再出现在 content 里。
    if (block.type === 'tool-call') continue
    // reasoning 是模型内部思考，重放给上游只会污染上下文。
    if (block.type === 'reasoning') continue
    // tool-addition / tool-removal 是 dsh 的工具变更标记，上游不认。
    if (block.type === 'tool-addition' || block.type === 'tool-removal') continue
    if (block.type === 'image') {
      // 有解析器就发真实图片（OpenAI 兼容 image_url + data URL）；
      // 没有就退回文本占位（同步路径 / 无附件服务）。
      if (resolveImage) {
        const slot = { type: 'image_url', image_url: { url: '' } }
        out.push(slot)
        // 解析器降级时返回 null：把这个槽就地换成文字占位，
        // 位置不变，上游收到的仍是合法的混合 content。
        pending.push(resolveImage(block).then((url) => {
          if (url) slot.image_url.url = url
          else {
            slot.type = 'text'
            slot.text = UNREADABLE_IMAGE_NOTE
            delete slot.image_url
          }
        }))
      } else {
        out.push({ type: 'text', text: imagePlaceholder(block) })
      }
      continue
    }
    // 其余未知 block 一律丢弃，绝不原样透传。
  }
  return { out, pending }
}

/** OpenAI tool_calls 与 dsh tool-call block → TRAE 的 function_call 形状。 */
function traeToolCalls(message) {
  const out = []
  const push = (call, fallbackIndex) => {
    const fn = call?.function ?? call?.function_call ?? {}
    const name = String(call?.name ?? fn?.name ?? '').trim()
    if (!name) return
    const next = {
      type: 'function',
      function_call: {
        name,
        arguments: String(call?.arguments ?? fn?.arguments ?? '{}'),
      },
    }
    const id = String(call?.id ?? '').trim()
    if (id) next.id = id
    else next.id = `call_${fallbackIndex}`
    out.push(next)
  }
  for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) push(call, out.length)
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === 'tool-call') push(block, out.length)
  }
  return out
}

function traeMessage(message, resolveImage) {
  const role = message?.role === 'developer' ? 'system' : message?.role
  const next = { role }
  const { out: content, pending } = traeContent(message, resolveImage)
  const toolCalls = role === 'assistant' ? traeToolCalls(message) : []
  if (content.length > 0) next.content = content
  else if (role === 'tool') next.content = [{ type: 'text', text: '(no output)' }]
  if (toolCalls.length > 0) next.tool_calls = toolCalls
  if (role === 'tool') {
    const id = String(message?.tool_call_id ?? message?.toolCallId ?? '').trim()
    if (id) next.tool_call_id = id
  }
  if (message?.name) next.name = message.name
  return { msg: next, pending }
}

/** TRAE 只认 function tools，且 parameters 必须是 JSON 字符串。 */
export function normalizeTraeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => {
    const fn = tool?.function && typeof tool.function === 'object' ? tool.function : tool
    const name = String(fn?.name ?? tool?.name ?? '').trim()
    if (!name) throw new Error('TRAE 只支持 function 工具：当前工具定义缺少 name')
    const parameters = fn?.parameters ?? tool?.parameters
    const normalized = {
      name,
      description: String(fn?.description ?? tool?.description ?? ''),
      parameters: typeof parameters === 'string' ? parameters : JSON.stringify(objectParameters(parameters)),
    }
    if (fn?.strict !== undefined) normalized.strict = fn.strict
    return { type: 'function', function: normalized }
  })
}

/** dsh 的 options → TRAE 请求体。不改原对象。
 * @param {object} options
 * @param {Function} [options.resolveImage] - 图片解析器；不传则图片降级成文本占位（同步兼容路径）。
 */
function buildTraeBody(options, resolveImage) {
  const body = {
    model: safeModel(options.model),
    messages: [],
    stream: true,
    function: FUNCTION,
    temperature: options.temperature,
    max_tokens: options.maxTokens,
  }
  if (options.temperature === undefined) delete body.temperature
  if (options.maxTokens === undefined) delete body.max_tokens
  // 思考强度：桌面端 LLMRawChatV2 组装处确认字段名就是 reasoning_effort，
  // 取值直接用模型目录 reasoning_effort_config.options 的原值。
  if (options.reasoningEffort !== undefined) body.reasoning_effort = String(options.reasoningEffort)
  body.config_name = body.model

  const source = []
  if (typeof options.system === 'string' && options.system.trim()) {
    source.push({ role: 'system', content: options.system })
  }
  for (const message of Array.isArray(options.messages) ? options.messages : []) source.push(message)
  const pending = []
  body.messages = source
    .map((msg) => {
      const built = traeMessage(msg, resolveImage)
      if (built.pending?.length) pending.push(...built.pending)
      return built.msg
    })
    .filter((message) => {
      if (!['system', 'user', 'assistant', 'tool'].includes(message.role)) return false
      return Array.isArray(message.content) || Array.isArray(message.tool_calls)
    })
  if (body.messages.length === 0) {
    throw new Error('TRAE 请求内容为空：至少需要一条用户消息、系统提示或工具结果')
  }

  const tools = normalizeTraeTools(options.tools)
  if (tools) body.tools = tools
  if (options.toolChoice !== undefined) {
    const tc = options.toolChoice
    if (tc === 'none') { delete body.tool_choice; delete body.tools }
    else if (typeof tc === 'string') body.tool_choice = tc
    else if (tc && typeof tc === 'object') {
      const type = String(tc.type ?? '').toLowerCase()
      if (type === 'none') { delete body.tool_choice; delete body.tools }
      else if (type === 'auto' || type === 'required') body.tool_choice = type
      else if (type === 'function') body.tool_choice = String(tc.function?.name ?? tc.name ?? '') || 'auto'
    }
  }
  return pending.length ? { body, pending } : body
}

/** 同步版：图片降级成文本占位。保留给无附件服务的场景与测试。 */
export function prepareTraeBody(options) {
  const out = buildTraeBody(options, undefined)
  return out?.body ?? out
}

/** 异步版：把图片解析成真实 data URL 塞进 image_url。adapter 走这条。
 *  任一图片解析失败会 reject —— 让 dsh 提示用户重新附加，而不是发半张图。
 */
export async function prepareTraeBodyWithImages(options, resolveImage) {
  const out = buildTraeBody(options, resolveImage)
  if (!out?.pending) return out
  await Promise.all(out.pending)
  return out.body
}

export function traeModelsBody() {
  return {
    function: FUNCTION,
    config_names: null,
    need_prompt: false,
    current_config_info: null,
    poly_prompt: true,
    mode_type: null,
    agent_type: null,
  }
}

function isChatModel(config, { includeHidden = false } = {}) {
  if (config?.config_source !== 1) return false
  if (config.display_config?.is_custom_model === true) return false
  if (!includeHidden && config.is_invisible_to_user === true) return false
  const id = String(config.config_name ?? '').trim().toLowerCase()
  if (id.startsWith('custom_model')) return false
  return !['agent', 'subagent', 'summary', 'sagitta', 'aquila', 'file_search', 'explore_', 'computer_use', 'browser_use']
    .some((word) => id.includes(word))
}

// `preview` 后缀只用于识别「历史上叫预览、后来已正式发布」的命名习惯
// （如 step-5-preview 的展示名是 Step-5、kimi-k2.8-preview 早已全量上线）。
const TRAE_HISTORICAL_PREVIEW_RE = /(?:^|[-_.])preview(?:[-_.]\d*|$)/i

/**
 * 上游 id 可能带 8 位日期快照后缀（如 `glm-5.4-20261101`），
 * 只在剥离日期快照后相等才视为同一型号。不能用前缀匹配 —— 否则
 * `glm-5.3-flash` 会被 `glm-5.3`、`kimi-k3.1-pro-highspeed` 会被 `kimi-k3.1-pro` 误吞。
 */
function stripSnapshot(id) {
  return String(id ?? '').replace(/-\d{8}$/, '')
}

function sameModel(a, b) {
  return stripSnapshot(a) === stripSnapshot(b)
}

/**
 * 上游 `reasoning_effort_config` → DSH 的 reasoning 元数据。
 *
 * 2026-12 实测 trae-cn 55 个模型里只有 MiniMax-M4 / M4-Highspeed / M3.1-Flash
 * 标了 `support_thinking:true`，形状：
 * `{ default_level:'extra_high', options:['light','high','extra_high'], support_thinking:true }`；
 * 其余模型是 `{ support_thinking:false }`。请求侧字段 `reasoning_effort` 的取值
 * 就是 options 原值（桌面端客户端源码里 LLMRawChatV2 的组装处确认）。
 */
function traeReasoning(config) {
  const rc = config?.reasoning_effort_config
  if (!rc || rc.support_thinking !== true) return undefined
  const options = Array.isArray(rc.options) ? rc.options.filter((v) => typeof v === 'string' && v) : []
  if (options.length === 0) return undefined
  const def = typeof rc.default_level === 'string' && options.includes(rc.default_level) ? rc.default_level : undefined
  return { efforts: options, ...(def ? { defaultEffort: def } : {}) }
}

/**
 * 上游模型倍率：`display_contact_config` 是 JSON 字符串，里面的
 * `consumption_rate.data.rate` 就是当前生效的消耗倍率（0.2 / 0.06 / 1.91…），
 * 活动折扣已计入（`activity_discount.data.current` 里的 before/after 只是详情）。
 * 解析不到（自定义模型 / 字段缺失）返回 undefined。
 */
function traeMultiplier(config) {
  const raw = config?.display_contact_config
  if (typeof raw !== 'string' || !raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parseMultiplier(parsed?.consumption_rate?.data?.rate)
  } catch {
    return undefined
  }
}

/** 上游模型表 → 标准模型项。空表返回 []。 */
export function parseTraeModels(payload, { includeHidden = false } = {}) {
  const list = payload?.config_info_list
  if (!Array.isArray(list)) return []

  // 先收集过滤后的候选，再用可见模型的家族最高版本识别「隐藏的旧版兼容型号」。
  const candidates = []
  for (const config of list) {
    if (!isChatModel(config, { includeHidden })) continue
    const id = String(config.config_name ?? '').trim()
    if (!id) continue
    const dup = candidates.findIndex((c) => sameModel(c.id, id))
    if (dup >= 0) {
      const prev = candidates[dup]
      const preferNew = (prev.hidden && config.is_invisible_to_user !== true)
        || (prev.hidden === (config.is_invisible_to_user === true) && id.length < prev.id.length)
      if (preferNew) {
        candidates[dup] = { id, config, hidden: config.is_invisible_to_user === true }
      }
      continue
    }
    candidates.push({ id, config, hidden: config.is_invisible_to_user === true })
  }

  const visibleIds = candidates.filter((c) => !c.hidden).map((c) => c.id)
  // 家族最高版本按「本次拿到的全部候选」算（含隐藏项）：只要全集里已出现更高版本，
  // 隐藏的更老型号就一定是历史旧版兼容项。
  const familyMax = buildFamilyMaxMap(candidates.map((c) => c.id))
  // 可见型号的规范名集合：同时收录「去掉 -official 后缀」的写法，
  // 这样隐藏的 `DeepSeek-V4-Pro` 会被认成 `DeepSeek-V4-Pro-Official` 的重复项（旧版兼容）。
  const visibleCanonicalIds = new Set()
  for (const id of visibleIds) {
    const lower = String(id).toLowerCase()
    visibleCanonicalIds.add(lower)
    visibleCanonicalIds.add(lower.replace(/-official$/, ''))
  }

  const out = []
  for (const { id, config, hidden } of candidates) {
    const dc = config.display_config ?? {}
    const name = String(dc.display_name ?? '').trim() || id
    const context = Number(config.context_window_tokens?.dev) > 0
      ? Number(config.context_window_tokens.dev)
      : Number(config.model_detail_list?.[0]?.max_input_tokens) > 0
        ? Number(config.model_detail_list[0].max_input_tokens)
        : 131072
    const alias = isAliasModel(id, name)
    // 展示名指向一个默认可见的真实型号 → 它是隐藏别名/重复项。
    // 实测 `seed-code-pro-0430` 展示名是 `Doubao-Seed-2.1-Pro`、`Doubao-Seed-2.0-Code`
    // 展示名是 `Doubao-Seed-2.1-Turbo`，两者都已在默认列表里。
    const displayPointsToVisible = hidden
      && visibleCanonicalIds.has(String(dc.display_name ?? '').trim().toLowerCase())
    // 型号名带 preview 但展示名已去掉预览 → 历史预览命名的正式型号。
    // 实测 `step-5-preview` 展示名是 `Step-5`，Step 5 已于 2026-12-01 正式发布。
    const idPreviewOnly = TRAE_HISTORICAL_PREVIEW_RE.test(id)
    // 是不是旧版要看家族版本 / 规范名，而不是上游的 is_new 营销字段。
    const legacy = !alias && (
      idPreviewOnly
      || (hidden && (displayPointsToVisible || isLegacyOutsideModel(id, { familyMax, visibleCanonicalIds })))
    )
    const category = alias ? 'alias' : legacy ? 'legacy' : 'public'
    const reasoning = traeReasoning(config)
    const multiplier = traeMultiplier(config)
    out.push({
      id,
      name,
      description: String(dc.description ?? '').trim() || undefined,
      contextWindow: context,
      category,
      ...(reasoning ? { reasoning } : {}),
      ...(multiplier !== undefined ? { multiplier } : {}),
    })
  }
  return out
}

/** 一次请求同时解析「普通可见列表」和「含隐藏项的完整列表」。 */
export async function fetchTraeModelCatalog(id, cred, { fetchImpl = fetch, signal } = {}) {
  const host = TRAE_AGENT_HOST[id]
  if (!host) throw new Error(`未知的 TRAE 版本：${id}`)
  const response = await fetchImpl(`${host}${TRAE_ENDPOINTS.models}`, {
    method: 'POST',
    headers: traeHeaders(cred.token, cred.uid, { stream: false }),
    body: JSON.stringify(traeModelsBody()),
    signal,
  })
  if (!response.ok) {
    const err = new Error(`TRAE 模型目录 HTTP ${response.status}`)
    err.status = response.status
    throw err
  }
  const payload = await response.json()
  const models = parseTraeModels(payload)
  const detailed = parseTraeModels(payload, { includeHidden: true })
  if (!models.length && !detailed.length) throw new Error('TRAE 模型目录为空（账号可能没有内置模型权限）')
  return { models: models.length ? models : detailed, detailed }
}

/** 拉模型列表：只读，失败抛错由调用方降级。 */
export async function fetchTraeModels(id, cred, { fetchImpl = fetch, signal } = {}) {
  const { models } = await fetchTraeModelCatalog(id, cred, { fetchImpl, signal })
  return models
}

/** 额度：国内版按积分，国际版按 token；失败返回 null，不阻塞对话。 */
export async function fetchTraeUsage(id, cred, { fetchImpl = fetch, signal } = {}) {
  const host = id === 'trae-cn' ? 'https://api.trae.cn' : TRAE_AGENT_HOST[id]
  if (!host) return null
  try {
    const response = await fetchImpl(`${host}${TRAE_ENDPOINTS.usage}`, {
      headers: traeHeaders(cred.token, cred.uid, { stream: false }),
      signal,
    })
    if (!response.ok) return null
    return await response.json()
  } catch { return null }
}

/** 从 uid 稳定派生设备标识（签到等扩展用，聊天不需要）。 */
function seeded(seed, salt, bytes) {
  const chunks = []
  let total = 0
  for (let i = 0; total < bytes; i += 1) {
    const h = createHash('sha256').update(`${salt}:${seed}`).update(Buffer.from([
      (i >>> 24) & 0xff, (i >>> 16) & 0xff, (i >>> 8) & 0xff, i & 0xff,
    ])).digest()
    chunks.push(h)
    total += h.length
  }
  return Buffer.concat(chunks).subarray(0, bytes)
}

export function traeDeviceId(uid) {
  const bs = seeded(String(uid), 'devid', 16)
  let out = ''
  for (let i = 0; i < 15; i += 1) out += String(bs[i] % 10)
  return out
}
