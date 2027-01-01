/**
 * TRAE 国内版 agent-v3 通道（POST /api/agent/v3/create_agent_task）。
 *
 * 2026-12-26 起，旧的 SOLO 直连端点 `/api/agent/v3/llm_utils_chat` 对所有请求
 * 恒返 HTTP 403 `{"code":4011,"message":"access_rejected [U002]"}`；官方桌面端
 * 改走 create_agent_task，因此这里按桌面端格式复刻这条通道：
 *
 *   - 请求体 AES-256-GCM 加密：随机 8 字节 salt 与固定 base key 前 8 字节异或，
 *     随机 12 字节 nonce，`X-Requested-At`（秒）作为 AAD；body 是 nonce‖密文‖tag
 *     的 base64。salt 放 `X-Request-Pin`。
 *   - 准入校验：必须带 `X-Helios` / `X-Medusa`，且 `available_tool_list` 至少
 *     16 个非空条目（声明的工具名必须全部在里面，不足补占位名）。
 *   - 客户端工具声明成一个名为 `client` 的 MCP server；模型回包里的
 *     `run_mcp` 调用要拆回真实工具名与参数。
 *
 * 只处理 trae-cn；国际版仍是旧协议（core-normal.traeapi.us）。
 *
 * @module dsh-workbuddy/trae-agent-v3
 */
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { normalizeTraeTools, safeModel } from './ide-protocol.js'

export const TRAE_V3 = {
  origin: 'https://api5-normal.mchost.guru',
  path: '/api/agent/v3/create_agent_task',
  // 桌面端内置 key 的十六进制形式；前 8 字节参与每请求 salt 异或。
  baseKeyHex: '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955',
  clientVersion: '3.4.38',
  clientVersionCode: '20261124',
  appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  minAvailableTools: 16,
}

/** 目前只有国内版确认走 agent-v3；国际版保留旧端点。 */
export function supportsTraeAgentV3(provider) {
  return provider === 'trae-cn'
}

/** 稳定设备身份：同一 uid 每次一致，不同账号天然隔离。 */
export function deriveTraeV3Device(uid) {
  const seed = createHash('sha256').update(`trae-agent-v3:${String(uid ?? '')}`).digest('hex')
  const deviceId = String(10n ** 14n + (BigInt(`0x${seed.slice(0, 16)}`) % (9n * 10n ** 14n)))
  const machineId = createHash('sha256').update(`trae-agent-v3-machine:${String(uid ?? '')}`).digest('hex')
  return { deviceId, machineId }
}

/**
 * 加密请求体。返回 base64 body、pin（salt hex）与 requestedAt 秒字符串。
 * @param {Buffer|string} plaintext
 */
export function encryptTraeV3Body(plaintext) {
  const raw = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8')
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const requestedAt = String(Math.floor(Date.now() / 1000))
  const key = Buffer.from(TRAE_V3.baseKeyHex, 'hex')
  for (let i = 0; i < 8; i += 1) key[i] ^= salt[i]
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'ascii'))
  const sealed = Buffer.concat([cipher.update(raw), cipher.final(), cipher.getAuthTag()])
  return {
    sealed: Buffer.concat([nonce, sealed]).toString('base64'),
    pin: salt.toString('hex'),
    requestedAt,
  }
}

/** 请求头。token 只在内存里，绝不写日志。 */
export function buildTraeV3Headers(cred, { deviceId, machineId, pin, requestedAt, nowMs = Date.now() } = {}) {
  const token = String(cred?.token ?? '')
  const uid = String(cred?.uid ?? '')
  const trace = randomUUID().replace(/-/g, '')
  const span = randomUUID().replace(/-/g, '').slice(0, 16)
  return {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'User-Agent': 'TraeClient/TTNet',
    Authorization: `Cloud-IDE-JWT ${token}`,
    'X-Cloudide-Token': token,
    'X-Ide-Token': token,
    'X-Uid': uid,
    'X-App-Id': TRAE_V3.appId,
    'App-Version': TRAE_V3.clientVersion,
    'X-App-Version': TRAE_V3.clientVersion,
    'X-Ide-Version': TRAE_V3.clientVersion,
    'X-Ide-Version-Code': TRAE_V3.clientVersionCode,
    'X-App-Version-Code': TRAE_V3.clientVersionCode,
    'X-Ide-Version-Type': 'stable',
    'X-Plugin-Channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-Device-Id': String(deviceId ?? ''),
    'X-Machine-Id': String(machineId ?? ''),
    'X-Device-Type': 'windows',
    'X-Device-Cpu': 'Intel',
    'X-OS-Version': 'Windows 11 Pro',
    'X-Device-Brand': 'All Series',
    'Request-Traffic-Type': 'prod',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Custom-Trace-Id': trace,
    Traceparent: `00-${trace}-${span}-01`,
    'X-Flow-Traceparent': `04-${trace}-${span}-01`,
    'X-Request-Id': `req_${randomUUID()}`,
    'X-Trae-Request-Id': randomUUID(),
    'X-Helios': `1:${trace}:${span}`,
    'X-Medusa': `m${span}`,
    'X-Request-Pin': String(pin ?? ''),
    'X-Requested-At': String(requestedAt ?? ''),
    'X-Requested-At-Ms': String(nowMs),
  }
}

function imagePlaceholder(block) {
  const attachment = block?.attachment ?? {}
  const name = String(attachment.name ?? attachment.attachmentId ?? 'image').trim() || 'image'
  const media = String(attachment.mediaType ?? '').trim()
  return `[图片未随请求发送：${name}${media ? `（${media}）` : ''}]`
}

/** dsh content → 纯文本；已知私有 block 不原样透传。 */
function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') { if (block) parts.push(block); continue }
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      const text = String(block.text ?? block.content ?? '')
      if (text) parts.push(text)
    } else if (block.type === 'image') {
      parts.push(imagePlaceholder(block))
    }
    // tool-call 由 collectToolCalls 单独承载；reasoning / tool-addition /
    // tool-removal 等 dsh 私有 block 直接丢弃。
  }
  return parts.join('\n')
}

function collectToolCalls(message) {
  const out = []
  const push = (call) => {
    const fn = call?.function ?? call?.function_call ?? {}
    const name = String(call?.name ?? fn?.name ?? '').trim()
    if (!name) return
    let args = call?.arguments ?? fn?.arguments ?? ''
    if (typeof args !== 'string') {
      try { args = JSON.stringify(args ?? {}) } catch { args = '{}' }
    }
    out.push({ id: String(call?.id ?? '').trim(), name, arguments: args || '{}' })
  }
  for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) push(call)
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === 'tool-call') push(block)
  }
  return out
}

/** 把 dsh 的对话拍平成 agent-v3 的 JSON Lines prompt + system prompt。 */
export function flattenTraeV3Messages(options) {
  const systemParts = []
  if (typeof options?.system === 'string' && options.system.trim()) systemParts.push(options.system.trim())
  const records = []
  for (const message of Array.isArray(options?.messages) ? options.messages : []) {
    if (!message || typeof message !== 'object') continue
    const role = String(message.role ?? 'user').trim().toLowerCase() || 'user'
    const text = messageText(message.content)
    if (role === 'system' || role === 'developer') {
      if (text.trim()) systemParts.push(text.trim())
      continue
    }
    const record = { role }
    if (text) record.content = text
    if (role === 'assistant') {
      const calls = collectToolCalls(message)
      if (calls.length) record.tool_calls = calls
    }
    if (role === 'tool') {
      const id = String(message.tool_call_id ?? message.toolCallId ?? '').trim()
      if (id) record.tool_call_id = id
    }
    if (message.name) record.name = String(message.name)
    records.push(JSON.stringify(record))
  }
  return { prompt: records.join('\n'), systemPrompt: systemParts.join('\n\n') }
}

function toolDeclarations(options) {
  if (options?.toolChoice === 'none') return { mcpToolList: [], mcpToolName: {}, toolNames: [] }
  const normalized = normalizeTraeTools(options?.tools) ?? []
  const specs = []
  const names = []
  for (const tool of normalized) {
    const fn = tool?.function ?? {}
    const name = String(fn.name ?? '').trim()
    if (!name) continue
    const schema = typeof fn.parameters === 'string' ? fn.parameters : JSON.stringify(fn.parameters ?? { type: 'object', properties: {} })
    specs.push({
      name,
      full_label: name,
      description: String(fn.description ?? ''),
      input_schema: schema,
    })
    names.push(name)
  }
  if (names.length === 0) return { mcpToolList: [], mcpToolName: {}, toolNames: [] }
  return {
    mcpToolList: [{ server_name: 'client', defer_loading_server_name: 'client', tools: specs }],
    mcpToolName: { client: names },
    toolNames: names,
  }
}

/** 声明的工具名全部保留，不足 16 个用占位名补足（准入要求）。 */
export function availableToolsV3(toolNames) {
  const names = Array.isArray(toolNames) ? [...toolNames] : []
  const need = Math.max(0, TRAE_V3.minAvailableTools - names.length)
  for (let i = 0; i < need; i += 1) names.push(`__trae_client_tool_slot_${i}`)
  return names
}

/** dsh options → create_agent_task JSON body（未加密）。 */
export function buildTraeV3Body(options, { uid = '', deviceId = '' } = {}) {
  const model = safeModel(options?.model)
  const { prompt, systemPrompt } = flattenTraeV3Messages(options)
  const { mcpToolList, mcpToolName, toolNames } = toolDeclarations(options)
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const currentTime = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())} 00:00:00, ${now.toLocaleDateString('en-US', { weekday: 'long' })}`
  const variables = {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: model,
    date,
    current_time: currentTime,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: systemPrompt || null,
    system_type: 'Windows',
    locale: 'zh-cn',
    language_settings: 'zh-cn',
    environment_context: '',
    os_version: 'Windows 11 Pro',
    available_commands: null,
    actived_environments: '',
    supported_environments: '',
    init_env_enabled: 'true',
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>',
    terminal_shell_type: 'powershell7+',
    memory_info: null,
    project_chat_memory_folder: '',
    chat_memory_folder: '',
    project_id_for_chat_memory: '',
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: '',
    brand: 'Trae',
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: '',
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: '',
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: '',
    unique_user_id: deviceId || String(uid ?? ''),
    workspace_id: '',
    user_data_dir: '',
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: '',
    raw_input: '',
    input: prompt,
    doc_type: '',
    sandbox_mode_enabled: 'true',
    sandbox_filesystem_config: '',
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  }
  const body = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: randomUUID(),
    session_id: randomUUID().replace(/-/g, '').slice(0, 24),
    user_id: String(uid ?? ''),
    device_id: String(deviceId ?? ''),
    ide_version: TRAE_V3.clientVersion,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    query: '',
    user_input: { id: randomUUID().replace(/-/g, '').slice(0, 24), messages: [], query: '' },
    history_id_list: [],
    missing_history: null,
    available_tool_list: availableToolsV3(toolNames),
    mcp_tool_list: mcpToolList,
    mcp_tool_name: mcpToolName,
    render_context: { variables: JSON.stringify(variables), references: {} },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 5,
    raw_rules: [],
  }
  const maxTokens = Number(options?.maxTokens)
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = Math.min(Math.floor(maxTokens), 32768)
  return body
}

/** 组装一次完整的加密请求。 */
export function buildTraeV3Request(options, cred) {
  const model = safeModel(options?.model)
  const { deviceId, machineId } = deriveTraeV3Device(cred?.uid ?? '')
  const decoded = buildTraeV3Body({ ...options, model }, { uid: cred?.uid ?? '', deviceId })
  const raw = Buffer.from(JSON.stringify(decoded), 'utf8')
  const encrypted = encryptTraeV3Body(raw)
  const headers = buildTraeV3Headers(cred, {
    deviceId,
    machineId,
    pin: encrypted.pin,
    requestedAt: encrypted.requestedAt,
  })
  return {
    url: `${TRAE_V3.origin}${TRAE_V3.path}`,
    headers,
    body: encrypted.sealed,
    model,
    decoded,
  }
}

/** agent-v3 的 tool_call 事件 → OpenAI tool_calls；拆开 run_mcp 包装。 */
export function traeV3ToolCalls(data) {
  const name = String(data?.tool_name ?? data?.name ?? '').trim()
  if (!name) return null
  const rawArgs = data?.arguments ?? data?.args
  let parsed = {}
  if (typeof rawArgs === 'string') {
    try {
      const value = JSON.parse(rawArgs)
      parsed = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    } catch { parsed = {} }
  } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    parsed = rawArgs
  }
  let realName = name
  let realArgs = parsed
  if (name === 'run_mcp') {
    const inner = parsed.args && typeof parsed.args === 'object' && !Array.isArray(parsed.args) ? parsed.args : {}
    const real = String(parsed.tool_name ?? '').trim()
    if (real) { realName = real; realArgs = inner }
  }
  const id = String(data?.toolcall_id ?? data?.tool_call_id ?? data?.toolCallId ?? '').trim()
  const call = {
    index: 0,
    type: 'function',
    function: { name: realName, arguments: JSON.stringify(realArgs) },
  }
  if (id) call.id = id
  return [call]
}
