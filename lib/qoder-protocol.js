/**
 * Qoder CN 协议实现（设备授权登录 + COSY 签名网关 + 积分接口）。
 *
 * 协议事实参考 MIT 项目 zhanghaojie513/waygate-qoder 与其引用的
 * EchoPing07/Qoder-2API-Go，均逆向自官方客户端并于 2026-10 对真网关实测。
 * 这里用我们自己的 Node 代码重写，仅保留「让请求被网关接受」所必需的
 * 常量与算法步骤；致谢见 README。上游协议随时可能变，届时改本文件即可。
 *
 * 三套宿主各司其职，别混：
 *   qoder.cn              浏览器设备授权页
 *   openapi.qoder.com.cn  poll / refresh / 积分（Bearer + Cosy-* 头，无 md5 签名）
 *   gateway.qoder.com.cn  模型表 + 聊天（COSY bearer + md5 签名 + 自定义 base64）
 *
 * @module dsh-workbuddy/scripts/qoder-cn-bridge/qoder-cn
 */
import { createHash, publicEncrypt, createCipheriv, randomUUID, randomBytes, constants } from 'node:crypto'
import { UNREADABLE_IMAGE_NOTE } from './image-attachment.js'
import { parseMultiplier } from './model-badge.js'
import {
  buildFamilyMaxMap,
  compareVersion,
  extractFamilyVersion,
  isAliasModel,
} from './model-classify.js'

export const QODER_PLACEHOLDER = {
  authBase: 'https://qoder.cn',
  openapi: 'https://openapi.qoder.com.cn',
  gateway: 'https://gateway.qoder.com.cn',
  clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
  cliVersion: '1.1.61',
  cosyVersion: '0.1.43',
  clientType: '5', // CLI 形态
  loginVersion: 'v2',
  chatPath: '/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1',
  modelsPath: '/algo/api/v2/model/list?Encode=1',
}

/** qoder.com 账号体系：域换成 qoder.com / qoder.sh，协议步骤与国内网关一致。 */
export const QODER_GLOBAL = {
  ...QODER_PLACEHOLDER,
  authBase: 'https://qoder.com',
  openapi: 'https://openapi.qoder.sh',
  // qoder.com 账号真实网关是 center.qoder.sh（从桌面端日志里的 host 交叉验证，
  // gateway.qoder.sh 不存在）。模型表 / 聊天都走这里。
  gateway: 'https://center.qoder.sh',
}

export const QODER = QODER_PLACEHOLDER

/** 网关 RSA 公钥（客户端内写死值，用于加密临时 AES key）。 */
const SERVER_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`

const OUT_UA = `qodercli/${QODER.cliVersion} node/${process.versions.node}`
const md5hex = (s) => createHash('md5').update(s, 'utf8').digest('hex')

/* ── 网关自定义 base64：字母表替换 + 三段轮转 + '='→'$' ───────────── */
const CUSTOM_ALPHABET = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!'
const STD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const S2C = new Map()
const C2S = new Map()
for (let i = 0; i < 64; i++) {
  S2C.set(STD_ALPHABET[i], CUSTOM_ALPHABET[i])
  C2S.set(CUSTOM_ALPHABET[i], STD_ALPHABET[i])
}
S2C.set('=', '$')
C2S.set('$', '=')

function rotateThirds(s) {
  const n = s.length
  const a = Math.floor(n / 3)
  return s.slice(n - a) + s.slice(a, n - a) + s.slice(0, a)
}

/** 标准请求体 → 网关自定义编码（Encode=1 端点必用；直接发 JSON 会被拒）。 */
export function qEncode(plain) {
  const std = Buffer.from(plain, 'utf8').toString('base64')
  let out = ''
  for (const ch of rotateThirds(std)) {
    const mapped = S2C.get(ch)
    if (mapped === undefined) throw new Error(`qEncode 遇到字母表外字符：${JSON.stringify(ch)}`)
    out += mapped
  }
  return out
}

/** 网关自定义编码 → 原文（响应解码用）。 */
export function qDecode(encoded) {
  let std = ''
  for (const ch of encoded) {
    const mapped = C2S.get(ch)
    if (mapped === undefined) throw new Error(`qDecode 遇到字母表外字符：${JSON.stringify(ch)}`)
    std += mapped
  }
  return Buffer.from(rotateThirds(std), 'base64').toString('utf8')
}

/* ── COSY 会话：身份块加密 + 请求签名 ────────────────────────────── */

/**
 * 建会话：tempKey=uuid[:16]（AES-128，IV 同 key），cosyKey=RSA(tempKey)，
 * info=AES-CBC(身份 JSON)。会话与签名无关，可按身份缓存复用。
 */
export function newCosySession(identity, { randomUUIDImpl = randomUUID } = {}) {
  const tempKey = Buffer.from(randomUUIDImpl().slice(0, 16), 'utf8')
  const cosyKey = publicEncrypt(
    { key: SERVER_PUBLIC_KEY, padding: constants.RSA_PKCS1_PADDING },
    tempKey,
  ).toString('base64')
  const plain = Buffer.from(JSON.stringify({
    name: identity.name ?? 'qoder-user',
    aid: '',
    uid: identity.uid,
    yx_uid: '',
    organization_id: '',
    organization_name: '',
    user_type: identity.userType ?? 'personal_standard',
    security_oauth_token: identity.token,
    refresh_token: identity.refreshToken ?? '',
  }), 'utf8')
  const padLen = 16 - (plain.length % 16)
  const padded = Buffer.concat([plain, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv('aes-128-cbc', tempKey, tempKey.subarray(0, 16))
  cipher.setAutoPadding(false)
  const info = Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64')
  return { cosyKey, info }
}

/** 签名用路径：剥掉 /algo 前缀。 */
export function sigPath(urlPath) {
  return String(urlPath).startsWith('/algo') ? String(urlPath).slice('/algo'.length) : String(urlPath)
}

/** 组装完整 COSY bearer。date=unix 秒；body 是已编码的自定义 base64 串。 */
export function buildCosyBearer(session, unixDate, encodedBody, urlPath, { randomUUIDImpl = randomUUID } = {}) {
  const payloadB64 = Buffer.from(JSON.stringify({
    cosyVersion: QODER.cosyVersion,
    ideVersion: '',
    info: session.info,
    requestId: randomUUIDImpl(),
    version: 'v1',
  }), 'utf8').toString('base64')
  const sig = md5hex([payloadB64, session.cosyKey, String(unixDate), String(encodedBody), sigPath(urlPath)].join('\n'))
  return `Bearer COSY.${payloadB64}.${sig}`
}

/** 出站头全部在此构造，绝不透传入站头。机器身份按进程单例（与官方一致）。 */
let machineSingleton = null
function machineIdentity() {
  if (!machineSingleton) {
    machineSingleton = {
      machineId: randomUUID(),
      machineToken: (randomUUID() + randomUUID()).slice(0, 50),
      machineType: randomUUID().slice(0, 18),
    }
  }
  return machineSingleton
}

export function cosyHeaders(session, identity, bearer, unixDate, accept) {
  const m = machineIdentity()
  return {
    'cosy-data-policy': 'AGREE',
    'content-type': 'application/json',
    'cosy-machinetype': m.machineType,
    'cosy-clienttype': QODER.clientType,
    'cosy-date': String(unixDate),
    'cosy-user': identity.uid,
    'cosy-key': session.cosyKey,
    accept,
    authorization: bearer,
    'accept-encoding': 'identity',
    'cosy-version': QODER.cosyVersion,
    'cosy-machineid': m.machineId,
    'cosy-machinetoken': m.machineToken,
    'login-version': QODER.loginVersion,
    'user-agent': OUT_UA,
  }
}

/* ── 设备授权登录（PKCE + poll + refresh 轮换）────────────────────── */

/** 生成 PKCE challenge + nonce + 稳定 machineId，返回授权链接与待轮询 state。 */
export function startDeviceLogin(stableMachineId, cfg = QODER) {
  const codeVerifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
  const nonce = randomUUID()
  const machineId = stableMachineId
  const qs = new URLSearchParams({
    challenge,
    challenge_method: 'S256',
    nonce,
    machine_id: machineId,
    client_id: cfg.clientId,
  })
  return {
    codeVerifier,
    nonce,
    machineId,
    authUrl: `${cfg.authBase}/device/selectAccounts?${qs.toString()}`,
    expiresAt: Date.now() + 5 * 60 * 1000,
  }
}

function epochMs(v) {
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000
  return undefined
}

/** 打一次 poll。404 = 用户还没在浏览器授权（正常待机，不是错误）。 */
export async function pollOnce(state, fetchImpl = fetch, cfg = QODER) {
  const qs = new URLSearchParams({
    nonce: state.nonce,
    verifier: state.codeVerifier,
    challenge_method: 'S256',
  })
  const url = `${cfg.openapi}/api/v1/deviceToken/poll?${qs.toString()}`
  let res
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'qoder/waygate' },
      signal: AbortSignal.timeout(20000),
    })
  } catch (error) {
    return { kind: 'error', message: `轮询授权状态失败（openapi 不可达）：${error.message}` }
  }
  if (res.status === 404) return { kind: 'pending' }
  const raw = await res.text().catch(() => '')
  let body = {}
  try { body = raw ? JSON.parse(raw) : {} } catch { return { kind: 'error', message: `轮询返回非 JSON（HTTP ${res.status}）` } }
  if (res.status >= 400) return { kind: 'error', message: `轮询失败（HTTP ${res.status}）：${String(body.errorMessage ?? body.error ?? '').slice(0, 200)}` }
  const token = typeof body.token === 'string' ? body.token : ''
  if (!token) return { kind: 'pending' }
  const identity = {
    token,
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : '',
    uid: typeof body.user_id === 'string' ? body.user_id : '',
    name: typeof body.user_name === 'string' ? body.user_name : 'qoder-user',
    userType: 'personal_standard',
    expiresAt: epochMs(body.expires_at) ?? (typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : undefined),
    refreshExpiresAt: epochMs(body.refresh_token_expires_at),
    machineId: state.machineId,
  }
  if (!identity.uid) return { kind: 'error', message: '取票成功但上游没返回 user_id，无法组装 COSY 身份，请重试' }
  return { kind: 'ok', identity }
}

/** 刷新设备令牌。refresh token 会轮换，调用方必须写回返回值。 */
export async function refreshDeviceIdentity(identity, fetchImpl = fetch, cfg = QODER) {
  if (!identity.refreshToken) throw new Error('凭证没有 refresh token，请重新登录')
  const body = { refresh_token: identity.refreshToken }
  if (identity.machineId) {
    body.machine_id = identity.machineId
    body.machine_type = 'waygate'
  }
  let res
  try {
    res = await fetchImpl(`${cfg.openapi}/api/v1/deviceToken/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'qoder/waygate' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
  } catch (error) {
    throw new Error(`刷新令牌失败（openapi 不可达）：${error.message}`)
  }
  const raw = await res.text().catch(() => '')
  let parsed = {}
  try { parsed = raw ? JSON.parse(raw) : {} } catch { throw new Error(`刷新返回非 JSON（HTTP ${res.status}）`) }
  if (!res.ok) throw new Error(`刷新令牌被拒（HTTP ${res.status}）：${String(parsed.errorMessage ?? parsed.error ?? '').slice(0, 200)}`)
  const token = typeof parsed.device_token === 'string' ? parsed.device_token : ''
  if (!token) throw new Error('刷新响应缺少 device_token')
  return {
    ...identity,
    token,
    refreshToken: typeof parsed.refresh_token === 'string' && parsed.refresh_token ? parsed.refresh_token : identity.refreshToken,
    expiresAt: epochMs(parsed.expires_at) ?? (typeof parsed.expires_in === 'number' ? Date.now() + parsed.expires_in * 1000 : undefined),
    refreshExpiresAt: epochMs(parsed.refresh_token_expires_at),
  }
}

/* ── 模型列表 ───────────────────────────────────────────────────── */

// `preview` 后缀只用于识别历史命名（K2.8 Preview 已于 2026-09 全量上线）。
const QODER_HISTORICAL_PREVIEW_RE = /(?:^|[-_.])preview(?:[-_.]\d*|$)/i

/** 历史 preview 命名 + 同家族已有更新版本 → 旧版（kmodel 的 Kimi-K2.8-Preview）。 */
function isHistoricalPreviewLegacy(id, displayName, familyMax) {
  if (!QODER_HISTORICAL_PREVIEW_RE.test(id) && !QODER_HISTORICAL_PREVIEW_RE.test(displayName)) return false
  const fv = extractFamilyVersion(displayName) ?? extractFamilyVersion(id)
  const max = fv ? familyMax.get(fv.family) : null
  return Boolean(fv && max && compareVersion(fv.version, max) < 0)
}

/** 从网关响应抽模型：{ sceneName: [{key, display_name, enable}] }，优先取非空的 chat 场景。 */
/**
 * 上游 `max_input_tokens` 才是真实输入窗口；缺了再用 `context_config` 的默认档。
 *
 * 之前 adapter 一律写死 131072，导致 1M 窗口的 dfmodel 被当成 128K —— dsh 会
 * 误判「历史超窗口」强制压缩，压缩不缩小又切不过去。这里如实上报。
 */
function qoderContextWindow(item) {
  const direct = Number(item?.max_input_tokens)
  if (Number.isFinite(direct) && direct > 0) return direct
  const cfg = item?.context_config
  if (cfg && typeof cfg === 'object') {
    const values = Object.values(cfg).filter((v) => v && typeof v === 'object')
    const preferred = values.find((v) => v.is_default) ?? values[0]
    const count = Number(preferred?.token_count)
    if (Number.isFinite(count) && count > 0) return count
  }
  return undefined
}

/**
 * 上游 `thinking_config` → `{ efforts, defaultEffort? }`（DSH 的 reasoning 元数据）。
 *
 * 2026-12 实测形状：`thinking_config.enabled.efforts` 的 key 即档位
 * （low/medium/high/xhigh/max），其中某一档带 `is_default:true`。
 * 不能用 `is_reasoning` 判断：Kimi-K3.1-Pro 标了 `is_reasoning:false`，
 * 但 `thinking_config` 仍带三档 effort，且请求侧 `enable_thinking` 是按
 * 选中的 `reasoning_effort` 决定的，与目录里的 `is_reasoning` 无关。
 */
function qoderReasoning(item) {
  const efforts = item?.thinking_config?.enabled?.efforts
  if (!efforts || typeof efforts !== 'object' || Array.isArray(efforts)) return undefined
  const ids = Object.keys(efforts).filter((k) => efforts[k] && typeof efforts[k] === 'object')
  if (ids.length === 0) return undefined
  const def = ids.find((k) => efforts[k].is_default === true)
  return { efforts: ids, ...(def ? { defaultEffort: def } : {}) }
}

export function parseQoderModels(payload) {
  if (!payload || typeof payload !== 'object') return []
  const scenes = payload
  const raw = Array.isArray(scenes.chat) && scenes.chat.length > 0
    ? scenes.chat
    : (Object.values(scenes).find((v) => Array.isArray(v) && v.length > 0) ?? [])
  const rows = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    // 注：2026-12 实测网关把所有模型都标 enable:false + status:idle（语义与
    // waygate 2026-10 实测时相反——当时 enable:true 才可用）。再按 enable=false
    // 跳过会把全部模型滤光；改为只要求有 key，可用性由对话请求的实际结果说话。
    const id = typeof item.key === 'string' ? item.key : null
    if (!id) continue
    const displayName = typeof item.display_name === 'string' && item.display_name ? item.display_name : id
    // 上游倍率：price_factor 是积分倍率数字（0.3 / 1 / 2），is_free 是免费标记。
    const multiplier = parseMultiplier(item.price_factor) ?? (item.is_free === true ? 0 : undefined)
    rows.push({ id, displayName, contextWindow: qoderContextWindow(item), reasoning: qoderReasoning(item), multiplier })
  }
  // Qoder 的 id 多是 kmodel / gfmodel 这种短码，家族版本只能从展示名抽。
  const familyMax = buildFamilyMaxMap(rows.flatMap((r) => [r.displayName, r.id]))
  const out = []
  for (const { id, displayName, contextWindow, reasoning, multiplier } of rows) {
    const alias = isAliasModel(id, displayName)
    const legacy = !alias && isHistoricalPreviewLegacy(id, displayName, familyMax)
    const category = alias ? 'alias' : legacy ? 'legacy' : 'public'
    const row = { id, displayName, category }
    if (contextWindow) row.contextWindow = contextWindow
    if (reasoning) row.reasoning = reasoning
    if (multiplier !== undefined) row.multiplier = multiplier
    out.push(row)
  }
  return out
}

/** 真拉网关模型表（COSY 签名，GET，body 为空）。 */
export async function fetchQoderModels(identity, { fetchImpl = fetch, session = newCosySession(identity), cfg = QODER } = {}) {
  const path = cfg.modelsPath.split('?')[0]
  const date = String(Math.floor(Date.now() / 1000))
  const bearer = buildCosyBearer(session, date, '', path)
  const res = await fetchImpl(`${cfg.gateway}${cfg.modelsPath}`, {
    method: 'GET',
    headers: cosyHeaders(session, identity, bearer, date, 'application/json'),
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    const err = new Error(`模型清单 HTTP ${res.status}（凭证过期？重新登录）`)
    err.status = res.status
    throw err
  }
  const text = await res.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { throw new Error('模型清单响应不是 JSON（网关协议可能变了）') }
  const models = parseQoderModels(parsed)
  if (models.length === 0) throw new Error('模型清单解析出 0 个模型（响应形状变化？）')
  return models
}

/* ── 请求翻译：OpenAI Chat Completions → Qoder agent_chat ───────── */

const BLANK_USAGE = {
  prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
  completion_tokens_details: { reasoning_tokens: 0 },
  prompt_tokens_details: { cached_tokens: 0 },
}

function qMsg(role, text) {
  return {
    role,
    content: '',
    response_meta: { id: '', usage: { ...BLANK_USAGE, completion_tokens_details: { ...BLANK_USAGE.completion_tokens_details }, prompt_tokens_details: { ...BLANK_USAGE.prompt_tokens_details } } },
    reasoning_content_signature: '',
    contents: Array.isArray(text) ? text : [{ type: 'text', text }],
  }
}

/** dsh 的 message.content 是 block 数组；旧脚本也可能直接传字符串。统一取纯文本。 */
function qoderMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (typeof block === 'string') return block
      if (!block || typeof block !== 'object') return ''
      if (block.type === 'text') return String(block.text ?? block.content ?? '')
      return ''
    }).join('')
  }
  if (content == null) return ''
  if (typeof content === 'object') {
    if (content.type === 'text') return String(content.text ?? '')
    return ''
  }
  return String(content)
}

/**
 * 历史里的工具调用按上游原生形状透传：`assistant.tool_calls` + `role:'tool'`。
 *
 * 2026-12-11 实测（`.research/qoder-native-shapes.mjs`）：网关完整支持这套形状，
 * 包括一条 assistant 里多个并行调用、assistant 无正文、以及历史以 tool 结果收尾
 * （dsh agent 循环的常态）。模型能复述只存在于 tool 消息里的内容，证明是真解析。
 *
 * 之前序列化成 `[tool_call id=X name=Y] {JSON}` 文本，是在教模型把工具调用当正文写。
 * 同时认 OpenAI 的 tool_calls 与 dsh 的 tool-call block。
 */
function nativeToolCalls(message) {
  const rows = []
  const push = (id, name, args) => {
    const fnName = String(name ?? '').trim()
    if (!fnName) return
    rows.push({
      id: String(id ?? '').trim() || `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      type: 'function',
      function: {
        name: fnName,
        arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
      },
    })
  }
  for (const c of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
    push(c?.id, c?.function?.name ?? c?.name, c?.function?.arguments ?? c?.arguments)
  }
  for (const b of Array.isArray(message?.content) ? message.content : []) {
    if (b?.type !== 'tool-call') continue
    push(b.id, b.name ?? b.function?.name, b.arguments ?? b.function?.arguments ?? '{}')
  }
  return rows
}

/**
 * 折叠 messages → Qoder user/assistant/tool 历史 + 本轮 prompt。
 *
 * 三个必须处理的现实问题：
 * 1. dsh 的 content 是 block 数组，直接 JSON.stringify 会把提示词变成转义 JSON，
 *    上游会返回 400 / invalid_parameter_error。
 * 2. 工具调用与工具结果走原生形状（见 nativeToolCalls），不再文本化。
 * 3. 只有 system（或只有 tool 结果）时，折叠后不能没有 user 消息，否则同样 400。
 *
 * @param {Array} messages
 * @param {Function} [resolveImage] - 图片 block → Promise<data URL>。不传则图片降级成文本占位。
 *   传了就先塞 `{type:'image_url',image_url:{url:''}}` 占位槽，把 Promise 登记到 pending，
 *   由调用方 await 完再回填（图片解析是异步的，这里保持同步）。
 * @returns {{history: Array, prompt: string, pending: Promise[]}}
 */
export function buildQoderMessages(messages, resolveImage) {
  const folded = []
  const pending = []
  let pendingPrefix = []
  let latestPrompt = ''
  for (const m of Array.isArray(messages) ? messages : []) {
    const text = qoderMessageText(m)
    // 收集本条消息里的图片 block（Qoder 格式：图片 part 排在 text part 前面）。
    const imageParts = []
    if (resolveImage && Array.isArray(m?.content)) {
      for (const block of m.content) {
        if (!block || typeof block !== 'object' || block.type !== 'image') continue
        const slot = { type: 'image_url', image_url: { url: '' } }
        imageParts.push(slot)
        // 解析器降级时返回 null：槽位就地变文字占位，位置不变，
        // 上游收到的仍是合法 contents 混合数组。
        pending.push(resolveImage(block).then((url) => {
          if (url) slot.image_url.url = url
          else {
            slot.type = 'text'
            slot.text = UNREADABLE_IMAGE_NOTE
            delete slot.image_url
          }
        }))
      }
    }
    if (m.role === 'system' || m.role === 'developer') {
      if (text.trim()) pendingPrefix.push(`[system] ${text}`)
      continue
    }
    if (m.role === 'tool') {
      const callId = String(m.tool_call_id ?? m.toolCallId ?? '').trim()
      const toolMessage = qMsg('tool', text || '(no output)')
      if (callId) toolMessage.tool_call_id = callId
      folded.push(toolMessage)
      // agent 循环里历史常以工具结果收尾，此时 chat_context.text 要跟着最新一条走，
      // 否则上游拿到的还是几轮之前的用户输入。
      latestPrompt = text || '(no output)'
      continue
    }
    if (m.role === 'assistant') {
      const calls = nativeToolCalls(m)
      if (!text.trim() && calls.length === 0) continue
      const assistantMessage = qMsg('assistant', text)
      if (calls.length > 0) assistantMessage.tool_calls = calls
      folded.push(assistantMessage)
      continue
    }
    if (m.role !== 'user') continue
    const merged = [...pendingPrefix, text].filter((s) => String(s).trim() !== '').join('\n\n')
    pendingPrefix = []
    if (!merged.trim() && imageParts.length === 0) continue
    latestPrompt = merged
    const parts = [...imageParts, { type: 'text', text: merged }]
    folded.push(qMsg('user', parts))
  }
  if (pendingPrefix.length > 0) {
    const text = pendingPrefix.join('\n\n')
    const last = folded[folded.length - 1]
    if (last?.role === 'user') {
      const firstTextIdx = last.contents.findIndex((p) => p.type === 'text')
      const prev = firstTextIdx >= 0 ? String(last.contents[firstTextIdx].text ?? '') : ''
      const merged = `${prev}\n\n${text}`.trim()
      if (firstTextIdx >= 0) last.contents[firstTextIdx] = { type: 'text', text: merged }
      else last.contents.push({ type: 'text', text: merged })
      latestPrompt = merged
    } else {
      folded.push(qMsg('user', text))
      latestPrompt = text
    }
  }
  return { history: folded, prompt: latestPrompt, pending }
}

/** 异步版：等所有图片解析完再返回。没有图片时零开销。 */
export async function buildQoderMessagesWithImages(messages, resolveImage) {
  const out = buildQoderMessages(messages, resolveImage)
  if (out.pending.length) await Promise.all(out.pending)
  return { history: out.history, prompt: out.prompt }
}

const PARAM_KEYS = ['temperature', 'top_p', 'stop', 'frequency_penalty', 'presence_penalty', 'seed', 'response_format', 'tool_choice', 'reasoning_effort', 'max_thinking_tokens']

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
 * Qoder 网关只接受 OpenAI function tools。
 *
 * dsh 给 adapter 的工具是扁平形状 `{name, description, parameters}`，直接透传会被上游判成
 * 非 function tool：`only function tools are supported`。已经嵌套好的形状原样规范化。
 */
export function normalizeQoderTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => {
    const fn = tool?.function && typeof tool.function === 'object' ? tool.function : tool
    const name = String(fn?.name ?? tool?.name ?? '').trim()
    if (!name) throw new Error('Qoder 只支持 function 工具：当前工具定义缺少 name')
    const normalized = {
      name,
      description: String(fn?.description ?? tool?.description ?? ''),
      parameters: objectParameters(fn?.parameters ?? tool?.parameters),
    }
    if (fn?.strict !== undefined) normalized.strict = fn.strict
    return { type: 'function', function: normalized }
  })
}

/** tool_choice 也只保留 OpenAI function 语义；none 时连 tools 一起撤掉。 */
export function normalizeQoderToolChoice(choice, hasTools) {
  if (!hasTools || choice == null) return undefined
  if (typeof choice === 'string') return choice
  if (typeof choice !== 'object') return undefined
  const type = String(choice.type ?? '').toLowerCase()
  if (type === 'function') {
    const name = String(choice.function?.name ?? choice.name ?? '').trim()
    return name ? { type: 'function', function: { name } } : 'required'
  }
  return ['auto', 'required', 'none'].includes(type) ? type : undefined
}

/** 组 Qoder 请求体。modelKey 即目录 id（如 qfmodel）。 */
/** 用已折叠的 {history, prompt} 组请求体；同步/异步两版共用。 */
function assembleQoderRequest(body, folded, modelKey, userType, { randomUUIDImpl, sessionId }) {
  const { history, prompt } = folded
  if (!String(prompt ?? '').trim() && !history.some((m) => m.role === 'user' && m.contents?.some((p) => p.type === 'image_url'))) {
    throw new Error('Qoder 请求内容为空：至少需要一条用户消息、系统提示或工具结果')
  }
  const textForMeta = String(prompt ?? '') || '[image]'
  const nid = randomUUIDImpl()
  const isReasoning = body.reasoning_effort != null && body.reasoning_effort !== 'none'
  const parameters = {}
  for (const k of PARAM_KEYS) if (body[k] !== undefined) parameters[k] = body[k]
  let tools = normalizeQoderTools(body.tools)
  const toolChoice = normalizeQoderToolChoice(body.tool_choice, Boolean(tools?.length))
  if (toolChoice === 'none') {
    tools = undefined
    delete parameters.tool_choice
  } else if (toolChoice === undefined) delete parameters.tool_choice
  else parameters.tool_choice = toolChoice
  // 必须与 model_config.is_reasoning 成对；否则网关按默认开思考，正文被 reasoning 吃光。
  parameters.enable_thinking = isReasoning
  if (body.max_tokens !== undefined) parameters.max_tokens = body.max_tokens
  else if (parameters.max_tokens === undefined) parameters.max_tokens = 8192
  return {
    request_id: nid,
    request_set_id: randomUUIDImpl(),
    chat_record_id: nid,
    stream: true,
    chat_task: 'FREE_INPUT',
    chat_context: {
      extra: { modelConfig: { is_reasoning: isReasoning, key: modelKey }, originalContent: { type: 'text', text: textForMeta } },
      text: { type: 'text', text: textForMeta },
    },
    session_id: sessionId ?? randomUUIDImpl(),
    source: 1,
    version: '3',
    aliyun_user_type: userType,
    session_type: 'qodercli',
    agent_id: 'agent_common',
    task_id: 'common',
    model_config: { key: modelKey, is_vl: true, is_reasoning: isReasoning, source: 'system' },
    messages: history,
    business: { id: randomUUIDImpl(), name: textForMeta.slice(0, 30) || 'chat', begin_at: Date.now() },
    parameters,
    tools,
  }
}

/** 同步版：图片降级成文本占位，兼容旧调用（测试 / 无附件服务）。 */
export function toQoderRequest(body, modelKey, userType = 'personal_standard', { randomUUIDImpl = randomUUID, sessionId } = {}) {
  const folded = buildQoderMessages(body.messages)
  return assembleQoderRequest(body, folded, modelKey, userType, { randomUUIDImpl, sessionId })
}

/** 异步版：resolveImage(block) → Promise<data URL>，把图片真实塞进 contents。 */
export async function toQoderRequestWithImages(body, modelKey, userType = 'personal_standard', resolveImage, { randomUUIDImpl = randomUUID, sessionId } = {}) {
  const folded = await buildQoderMessagesWithImages(body.messages, resolveImage)
  return assembleQoderRequest(body, folded, modelKey, userType, { randomUUIDImpl, sessionId })
}

/* ── 积分接口（openapi，Bearer + Cosy-* 头，无 md5 签名）──────────── */

/** 该域实测有连接抖动，重试只针对连接层失败。 */
async function openapiCall(path, token, { fetchImpl = fetch, method = 'GET', retries = 2, timeoutMs = 20000, cfg = QODER } = {}) {
  let lastErr
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 300 * attempt))
    let res
    try {
      res = await fetchImpl(`${cfg.openapi}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          'user-agent': 'Qoder',
          'cosy-clienttype': '10',
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: '{}' } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      lastErr = error
      continue
    }
    const text = await res.text().catch(() => '')
    let parsed = null
    try { parsed = text ? JSON.parse(text) : null } catch { throw new Error(`${path} 返回非 JSON（HTTP ${res.status}）`) }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw new Error(`鉴权失败（HTTP ${res.status}），请重新登录 Qoder`)
      if (res.status >= 500 && attempt < retries) { lastErr = new Error(`HTTP ${res.status}`); continue }
      throw new Error(`${path} HTTP ${res.status}：${String(parsed?.errorMessage ?? parsed?.error ?? '').slice(0, 120)}`)
    }
    return parsed
  }
  throw new Error(`连不上 qoder openapi（${lastErr?.message ?? '未知错误'}），请重试`)
}

const num = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}

function pickQuota(v) {
  if (!v || typeof v !== 'object') return null
  return { total: num(v.total), used: num(v.used), remaining: num(v.remaining), unit: typeof v.unit === 'string' && v.unit ? v.unit : null }
}

/** 真实余额：v2/me/usage（套餐内 + 资源包），与桌面端「我的用量」一致。 */
export async function quotaUsage(token, opts = {}) {
  const b = await openapiCall('/sash/api/v2/me/usage', token, opts)
  const u = b?.qoderUsage && typeof b.qoderUsage === 'object' ? b.qoderUsage : {}
  return {
    userType: typeof u.userType === 'string' && u.userType ? u.userType : null,
    plan: pickQuota(u.userQuota),
    addOn: pickQuota(u.addOnQuota),
    orgResourcePackage: pickQuota(u.orgResourcePackage),
    isQuotaExceeded: typeof u.isQuotaExceeded === 'boolean' ? u.isQuotaExceeded : null,
  }
}

/** 累计消耗（近一年 credits 总量，不是余额）。 */
export async function creditsSummary(token, opts = {}) {
  const b = await openapiCall('/sash/api/v1/ai-conversations/credits-summary', token, opts)
  return { total: num(b?.totalCredits), peak: num(b?.peakCredits), peakDate: typeof b?.peakDate === 'string' ? b.peakDate : null, unit: typeof b?.unit === 'string' ? b.unit : 'credits' }
}

/** 连续活跃天数。 */
export async function seatActivity(token, opts = {}) {
  const b = await openapiCall('/sash/api/v1/ai-conversations/seat-activity', token, opts)
  return {
    currentConsecutiveDays: num(b?.currentConsecutiveDays),
    maxConsecutiveDays: num(b?.maxConsecutiveDays),
    cumulativeActiveDays: num(b?.cumulativeActiveDays),
    lastActiveDate: typeof b?.lastActiveDate === 'string' ? b.lastActiveDate : null,
  }
}

/** 可领取签到活动（claimStatus === 'CLAIMABLE'）。 */
export async function claimableCampaigns(token, opts = {}) {
  const b = await openapiCall('/sash/api/v1/me/campaigns', token, opts)
  const raw = Array.isArray(b?.campaigns) ? b.campaigns : []
  return raw.filter((c) => c && typeof c === 'object' && c.actionType === 'CLAIM_BENEFIT' && c.claimStatus === 'CLAIMABLE')
    .map((c) => ({ campaignId: c.campaignId, campaignKey: c.campaignKey ?? '', amount: num(c.benefit?.amount) }))
    .filter((c) => c.campaignId)
}

/** 签到（上游幂等，重复领返回 replayed）。 */
export async function claimCampaign(token, campaignId, opts = {}) {
  return openapiCall(`/sash/api/v1/me/campaigns/${encodeURIComponent(campaignId)}/claim`, token, { ...opts, method: 'POST' })
}
