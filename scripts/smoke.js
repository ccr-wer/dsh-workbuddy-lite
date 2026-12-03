#!/usr/bin/env node
/**
 * 端到端自检：不走 dsh，直接把插件当库跑一遍。
 *
 *   node scripts/smoke.js               # 国内版 + 国际版，各拉一次模型目录 + 一次对话
 *   node scripts/smoke.js --realm cn    # 只测一个版本
 *   node scripts/smoke.js --models      # 只看模型目录，不发对话（不花额度）
 *   node scripts/smoke.js --tool        # 顺带验一次工具调用（模型自己决定调 glob）
 *
 * 为什么要有它：dsh 里出错只会显示一句「请求失败」，分不清是账号、网络、
 * 模型目录还是适配器。这里把每一段单独打出来，坏在哪一步一眼能看到。
 */
import { apply } from '../lib/index.js'

const argv = process.argv.slice(2)
const only = argv.includes('--realm') ? argv[argv.indexOf('--realm') + 1] : undefined
const modelsOnly = argv.includes('--models')
const withTool = argv.includes('--tool')
const systemFile = argv.includes('--system') ? argv[argv.indexOf('--system') + 1] : undefined

const ROUTES = [
  { provider: 'workbuddy', realm: 'cn', displayName: 'WorkBuddy' },
  { provider: 'workbuddy-global', realm: 'global', displayName: 'WorkBuddy AI' },
].filter((route) => !only || route.realm === only)

/** 收一个 adapter：拿掉 ctx.llm.registerAdapter，别的照旧。 */
function build(route) {
  const captured = []
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  apply({ llm: { registerAdapter: (_providers, adapter) => captured.push(adapter) }, logger: quiet }, { routes: [route] })
  return captured[0]
}

const TOOL = {
  name: 'glob',
  description: '按通配符列出文件路径',
  parameters: {
    type: 'object',
    properties: { pattern: { type: 'string', description: '例如 **/*.js' } },
    required: ['pattern'],
  },
}

/**
 * 默认用一句短提示词。要复现 dsh 里的 11128，就把 dsh 的系统提示词存成文件：
 *   node scripts/smoke.js --system prompt.txt
 * 渠道校验认的是「system 角色里有一长段别家 Agent 的提示词」——短提示词永远
 * 测不出来，只有真实那份才复现得了。
 */
const SYSTEM = systemFile ? (await import('node:fs')).readFileSync(systemFile, 'utf8') : '你是一个 AI agent，回答尽量短。'

async function run(route) {
  const title = `${route.displayName}（${route.provider} / ${route.realm}）`
  console.log(`\n=== ${title} ===`)
  const adapter = build(route)

  // 1. 模型目录
  let models
  try {
    models = await adapter.listModels(route.provider)
  } catch (error) {
    console.log(`  ✗ 模型目录失败：${error?.message ?? error}`)
    return false
  }
  console.log(`  ✓ 模型目录 ${models.length} 个：${models.slice(0, 6).map((m) => m.id).join(', ')}${models.length > 6 ? ' …' : ''}`)
  if (modelsOnly) return true

  // 挑一个便宜的对话模型：优先 flash，其次第一个
  const model = models.find((m) => /flash/i.test(m.id)) ?? models[0]
  if (!model) {
    console.log('  ✗ 没有可用的对话模型')
    return false
  }

  // 2. 纯文本对话
  const text = await converse(adapter, route.provider, model.id, {
    system: SYSTEM,
    messages: [{ role: 'user', content: [{ type: 'text', text: '只回两个字：通了' }] }],
  })
  if (!text.ok) {
    console.log(`  ✗ 对话失败（${model.id}）：${text.error}`)
    return false
  }
  console.log(`  ✓ 对话 ${model.id}：${JSON.stringify(text.content.slice(0, 40))}${text.reasoning ? `（思维链 ${text.reasoning.length} 字）` : ''}`)

  // 3. 工具调用
  if (withTool) {
    const call = await converse(adapter, route.provider, model.id, {
      system: SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: '用 glob 工具找一下 **/*.js' }] }],
      tools: [TOOL],
    })
    if (!call.ok) {
      console.log(`  ✗ 工具调用失败：${call.error}`)
      return false
    }
    const name = call.toolCalls.map((c) => c.name).join(', ') || '（没调工具）'
    console.log(`  ✓ 工具调用：${name}`)
  }

  return true
}

async function converse(adapter, provider, model, options) {
  const toolCalls = []
  let content = ''
  let reasoning = ''
  try {
    for await (const chunk of adapter.stream({
      provider,
      model,
      messages: options.messages,
      system: options.system,
      tools: options.tools,
      maxTokens: 256,
      signal: AbortSignal.timeout(60_000),
    })) {
      if (chunk.type === 'text-delta') content += chunk.text
      else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') toolCalls.push(chunk.block)
    }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  }
  return { ok: true, content, reasoning, toolCalls }
}

let failed = 0
for (const route of ROUTES) {
  if (!(await run(route))) failed++
}

console.log('')
if (failed === 0) console.log('全部通过。')
else console.log(`${failed} 个版本没通过，把上面的红字发我。`)
process.exit(failed === 0 ? 0 : 1)
