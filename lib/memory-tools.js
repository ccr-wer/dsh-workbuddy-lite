/**
 * 把 WorkBuddy 记忆暴露成 dsh 模型可见的只读工具。
 *
 * 为什么是「工具」而不是往 system prompt 里塞内容：记忆体量不可控，
 * 塞 prompt 会污染每个请求；工具让模型按需取用，也天然满足「只读」——
 * 这里没有任何写端点，update_profile / clear_profile / 本地写文件都不存在。
 *
 * 注册协议对齐 DSH 官方 cookbook（adding-a-tool）：ctx.tools.register
 * 接受裸定义对象，schema 会被自动喂进 system prompt 组装。
 *
 * @module dsh-workbuddy/memory-tools
 */
import {
  fetchCloudProfile, searchCloudMemory,
  listLocalProfiles, parseProfileMarkdown,
  readProjectMemory, listProjectMemoryLogs, readProjectMemoryLog,
} from './memory.js'

/** 工具描述里反复用到的一句话：只读边界。 */
const READ_ONLY_NOTE = '此工具只读。它会读取 WorkBuddy 的云端记忆与本地记忆文件，不会写入或修改任何记忆。'

/** 去掉值为 null/undefined 的字段：output 校验不接受 null 占位（数组/字符串会判失败）。 */
function clean(value) {
  const out = {}
  for (const [key, item] of Object.entries(value ?? {})) {
    if (item !== null && item !== undefined) out[key] = item
  }
  return out
}

/**
 * 渲染给模型看的文本：正文前加一行出处。之前只回正文，模型无法如实报出
 * path / 字符数（实测它会说「没有 path 字段」），加一行元信息便于自证与排错。
 */
function renderWithMeta(value) {
  const body = value?.text ?? JSON.stringify(value)
  const meta = [
    value?.source ? `source=${value.source}` : '',
    value?.path ? `path=${value.path}` : '',
    typeof value?.text === 'string' ? `chars=${value.text.length}` : '',
  ].filter(Boolean).join(' · ')
  return meta ? `[${meta}]\n\n${body}` : body
}

/**
 * @param {object} deps
 * @param {Function} deps.getAuths - () => Array<{ realm: string, auth: object }>（插件的路由账号）
 * @param {string} [deps.home] - 覆盖家目录（测试注入用）
 * @param {object} [deps.logger]
 */
export function createMemoryToolDefinitions({ getAuths, home, logger } = {}) {
  /** 第一个已登录的路由；云端操作都用它。 */
  async function firstLoggedIn() {
    for (const { realm, auth } of getAuths() ?? []) {
      try {
        if (auth?.loggedIn) return { realm, auth }
      } catch { /* 下一个 */ }
    }
    return null
  }

  /** scope=profile：云端优先，失败退本地缓存（本地缓存由桌面版同步，也算新鲜）。 */
  async function readProfile(signal) {
    const hit = await firstLoggedIn()
    if (hit) {
      try {
        const cloud = await fetchCloudProfile(hit.auth, hit.realm, { signal })
        return { scope: 'profile', source: 'cloud', path: null, items: null, updatedAt: cloud.updatedAt, text: cloud.memoryBlock }
      } catch (error) {
        logger?.warn?.(`workbuddy: 云端记忆档案读取失败，退本地缓存 —— ${error?.message ?? error}`)
      }
    }
    const locals = await listLocalProfiles(home)
    if (locals.length === 0) {
      return { scope: 'profile', source: 'none', path: null, items: null, updatedAt: null, text: '没有找到 WorkBuddy 记忆档案（未登录且本机无缓存）。' }
    }
    const items = locals.map((entry) => {
      const parsed = parseProfileMarkdown(entry.text)
      return { uid: entry.uid, path: entry.path, updatedAt: parsed.updatedAt, text: parsed.memoryBlock }
    })
    const merged = items.map((i) => `## 用户 ${i.uid.slice(0, 8)}…（更新于 ${i.updatedAt ?? '未知'}）\n${i.text}`).join('\n\n')
    return { scope: 'profile', source: 'local-cache', path: items[0]?.path ?? null, items, updatedAt: items[0]?.updatedAt ?? null, text: merged }
  }

  /** scope=project / log：项目记忆都在 <workspace>/.workbuddy-ai/memory/ 下。 */
  async function readProject(args, signal) {
    const projectPath = typeof args?.project_path === 'string' && args.project_path.trim() ? args.project_path.trim() : ''
    if (!projectPath) {
      throw new Error('缺少 project_path 参数：请给出项目工作区的绝对路径（记忆存放在 <工作区>/.workbuddy-ai/memory/ 下）。')
    }
    if (args?.date) {
      const log = await readProjectMemoryLog(projectPath, String(args.date))
      return {
        scope: 'log',
        source: 'local',
        path: log?.path ?? null,
        items: null,
        updatedAt: args.date,
        text: log?.text ?? `该项目没有 ${args.date} 的工作日志。`,
      }
    }
    const memory = await readProjectMemory(projectPath)
    if (!memory) {
      const logs = await listProjectMemoryLogs(projectPath)
      return {
        scope: 'project',
        source: 'local',
        path: null,
        items: logs.map((l) => ({ date: l.date, path: l.path })),
        updatedAt: null,
        text: logs.length === 0
          ? `该项目没有记忆目录（${projectPath} 下不存在 .workbuddy-ai/memory/）。`
          : `该项目没有长期记忆 MEMORY.md。工作日志 ${logs.length} 份（新到旧）：${logs.slice(0, 10).map((l) => l.date).join('、')}。可以用 date 参数读取某天的日志。`,
      }
    }
    return { scope: 'project', source: 'local', path: memory.path, items: null, updatedAt: null, text: memory.text }
  }

  const readTool = {
    name: 'workbuddy_memory_read',
    description: [
      'Read WorkBuddy memories (READ-ONLY): the user memory profile (cloud, falls back to the local cache)',
      'and per-project memory (MEMORY.md notes and dated work logs under <workspace>/.workbuddy-ai/memory/).',
      'Use when historical user context, past decisions, or project conventions could improve the answer.',
      READ_ONLY_NOTE,
      'For project scope, pass the workspace absolute path in project_path; pass date (YYYY-MM-DD) to read a specific log.',
    ].join(' '),
    // 裸定义走标准 JSON Schema（required 是数组）；DSL 的 required:true 会被
    // dsh-tools 的 assertSupportedJsonSchema 拒绝，导致 register 抛错、工具静默消失。
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['scope'],
      properties: {
        scope: {
          type: 'string',
          description: 'What to read: "profile" for the user memory profile, "project" for project memory, "log" is implied when date is given.',
        },
        project_path: {
          type: 'string',
          description: 'Absolute workspace path. Required for project scope / logs.',
        },
        date: {
          type: 'string',
          description: 'YYYY-MM-DD. When set, reads that day\'s work log instead of MEMORY.md.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['scope', 'source', 'text'],
        properties: {
          scope: { type: 'string' },
          source: { type: 'string', description: 'cloud | local-cache | local | none' },
          path: { type: 'string' },
          text: { type: 'string' },
          updatedAt: { type: 'string' },
          items: {
            type: 'array',
            description: '可选的明细（多档案或日志列表）。',
            items: { type: 'object', additionalProperties: true },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderWithMeta(value) }],
    },
    async execute(args, exec) {
      const scope = args?.scope === 'project' || args?.date ? 'project' : 'profile'
      const result = scope === 'profile' ? await readProfile(exec?.signal) : await readProject(args, exec?.signal)
      // 只回 schema 声明过的字段，且不塞 null（null 过不了数组/字符串校验）。
      return clean(result)
    },
  }

  const searchTool = {
    name: 'workbuddy_memory_search',
    description: [
      'Search past WorkBuddy conversations and memories (READ-ONLY, cloud, server-side ranking).',
      'Retrieve facts & prior decisions for cross-session context.',
      'The query MUST be self-contained: restate the current ask and what historical context is missing — this tool has zero access to the current conversation.',
      READ_ONLY_NOTE,
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description: 'A self-contained search query describing what historical context is needed.',
        },
        limit: { type: 'number', description: 'Maximum results (default 5, max 50).' },
        start_date: { type: 'string', description: 'ISO date, lower bound of the search window.' },
        end_date: { type: 'string', description: 'ISO date, upper bound of the search window.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['count', 'text'],
        properties: {
          count: { type: 'integer' },
          text: { type: 'string' },
          results: {
            type: 'array',
            description: '原始结果条目（字段由服务端决定，透传给调用方）。',
            items: { type: 'object', additionalProperties: true },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderWithMeta(value) }],
    },
    async execute(args, exec) {
      const hit = await firstLoggedIn()
      if (!hit) throw new Error('WorkBuddy 未登录：请在 dsh 设置页登录 WorkBuddy 后再搜索云端记忆。')
      const out = await searchCloudMemory(hit.auth, hit.realm, {
        query: args?.query,
        limit: args?.limit,
        startDate: args?.start_date,
        endDate: args?.end_date,
      }, { signal: exec?.signal })
      const text = out.count === 0
        ? '云端没有匹配的历史记忆。可能是检索窗口内没有相关内容，或记忆功能未开启。'
        : out.results.map((r, i) => {
            const title = r?.title ?? r?.summary ?? ''
            const body = r?.content ?? r?.text ?? JSON.stringify(r)
            const when = r?.date ?? r?.time ?? ''
            return `[${i + 1}] ${when} ${title}\n${String(body).slice(0, 800)}`
          }).join('\n\n')
      return clean({ count: out.count, results: out.results, text })
    },
  }

  return [readTool, searchTool]
}

/**
 * 把记忆工具注册进 dsh 的工具注册表（等 tools 服务出现，注册失败只告警不拖垮插件）。
 * @param {object} ctx - cordis 上下文（插件 apply 的入参）
 * @param {object} deps - 传给 createMemoryToolDefinitions 的依赖
 * @returns {boolean} 是否已发起注册
 */
export function mountMemoryTools(ctx, deps) {
  if (typeof ctx?.inject !== 'function') return false
  ctx.inject(['tools'], (scoped) => {
    const tools = scoped?.tools
    if (!tools || typeof tools.register !== 'function') {
      deps.logger?.warn?.('workbuddy: tools 服务不可用，记忆工具未注册（模型将无法读取 WorkBuddy 记忆）')
      return
    }
    for (const definition of createMemoryToolDefinitions(deps)) {
      try {
        const dispose = tools.register(definition)
        if (typeof scoped.effect === 'function') {
          scoped.effect(() => dispose, `workbuddy: ${definition.name}`)
        }
        deps.logger?.info?.(`workbuddy: 记忆工具已注册 — ${definition.name}（只读）`)
      } catch (error) {
        deps.logger?.warn?.(`workbuddy: 记忆工具 ${definition?.name} 注册失败 —— ${error?.message ?? error}`)
      }
    }
  })
  return true
}
