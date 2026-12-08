#!/usr/bin/env node
/**
 * 前缀纪律审计：一个会话里，请求前缀到底从第几个字符开始变。
 *
 * 背景：缓存是按**前缀**命中的。请求的开头一旦变了，从变动点往后全部按全价重算。
 * 所以真正要量的不是「命中率」，而是三件事：
 *
 *   1. 系统提示词改过几次、**首个差异字符在第几位**（0 意味着整段重读）；
 *   2. 工具声明（tools）改过几次（它同样在 prompt 靠前的位置）；
 *   3. 历史被原地改写几次（compaction 的 prune / summary 会回头改一条早期消息，
 *      它后面的一切都要重读）。
 *
 * 数据源是 dsh 自己的会话日志 `~/.dsh/sessions/<cwd>/session-<id>/session.v4.jsonl.zstd`。
 * 文件是**多帧** zstd 拼接（每批追加一帧），node 的 zstdDecompressSync 只解第一帧，
 * 所以这里按帧魔数切开逐帧解。
 *
 * 用法：
 *   node scripts/prefix-audit.js                  # 审计最近的会话
 *   node scripts/prefix-audit.js --all            # 扫全部会话，只出汇总
 *   node scripts/prefix-audit.js --session <路径或 id>
 *   node scripts/prefix-audit.js --json
 *
 * @module dsh-workbuddy/scripts/prefix-audit
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** zstd 帧魔数：0x28 B5 2F FD。 */
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

/**
 * 解开多帧 zstd（每帧一段 JSONL）。
 * @param {Buffer} buffer - 整个文件
 * @returns {string} 拼起来的 JSONL 文本
 */
export function decompressFrames(buffer) {
  const starts = []
  for (let i = 0; i + 3 < buffer.length; i += 1) {
    if (buffer[i] === ZSTD_MAGIC[0] && buffer[i + 1] === ZSTD_MAGIC[1]
      && buffer[i + 2] === ZSTD_MAGIC[2] && buffer[i + 3] === ZSTD_MAGIC[3]) starts.push(i)
  }
  let text = ''
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k]
    const end = k + 1 < starts.length ? starts[k + 1] : buffer.length
    try {
      text += zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
    } catch {
      // 半截帧（写到一半）跳过，不影响其余部分
    }
  }
  return text
}

/** 读一个会话文件 → 事件数组。 */
export function readSessionEvents(file) {
  const text = decompressFrames(readFileSync(file))
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return events
}

/** 一条消息的纯文本（只看 text 块，别的块按类型占位）。 */
function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.map((block) => {
    if (block?.type === 'text') return String(block.text ?? '')
    if (block?.type === 'tool-call') return `[tool-call ${block.name ?? ''}]`
    if (block?.type === 'image') return '[image]'
    if (block?.type === 'file') return '[file]'
    return `[${block?.type ?? 'unknown'}]`
  }).join('\n')
}

/**
 * 两个字符串从第几个字符开始不一样。
 * @returns {number} 首个差异位置；完全相同返回较长的那个长度
 */
export function firstDiffIndex(a, b) {
  const max = Math.min(a.length, b.length)
  for (let i = 0; i < max; i += 1) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) return i
  }
  return max
}

/** 粗略 token 估算：中英混排按 3 字符 ≈ 1 token 起算，够用来排序、不适合当账单。 */
const approxTokens = (chars) => Math.round(chars / 3)

/** 系统提示词里那句「你是由 X 模型驱动的」—— 换模型时它必然变，但换模型本来就要换缓存。 */
const MODEL_SENTENCE = /powered by the [^\n]*? model/

/**
 * 把模型名抹平成固定串。
 *
 * 注意**不能**用空格补齐到原长度：不同模型名长度不同，补齐反而会造出
 * 「尾随空格数量不同」的假差异（第一版就踩了这个坑）。
 */
export function normalizeModelName(text) {
  return text.replace(MODEL_SENTENCE, 'powered by the <model> model')
}

/**
 * 判断两个版本是不是只差模型名。
 *
 * 换模型时上游缓存本来就按模型隔离，这一次「前缀失效」是必然成本，不该记到
 * 前缀纪律头上 —— 否则审计报告会被噪音淹没，真问题反而看不见。
 *
 * @returns {boolean} 只差模型名时为 true
 */
export function onlyModelNameChanged(a, b) {
  if (a === b) return false
  return normalizeModelName(a) === normalizeModelName(b)
}

/**
 * 审计一个会话的事件流。
 *
 * @param {Array<object>} events - 会话事件
 * @returns {object} 审计结果
 */
export function auditEvents(events) {
  const systems = []
  const toolVersions = []
  const rewrites = []
  let turns = 0
  let steps = 0

  for (const event of events) {
    if (event.type === 'turn/start') turns += 1
    else if (event.type === 'step/start') steps += 1
    else if (event.type === 'system/message') {
      systems.push({ seq: event.seq, turn: event.data?.turn ?? null, text: messageText(event.data?.message) })
    } else if (event.type === 'request/header') {
      const tools = event.data?.header?.tools
      if (Array.isArray(tools)) {
        toolVersions.push({ seq: event.seq, turn: event.data?.turn ?? null, key: JSON.stringify(tools) })
      }
    } else if (event.type === 'compaction/prune' || event.type === 'compaction/summary') {
      rewrites.push({
        seq: event.seq,
        kind: event.type === 'compaction/prune' ? 'prune' : 'summary',
        shadowed: Array.isArray(event.data?.shadowedSeqs) ? event.data.shadowedSeqs : [],
        shadowedTokens: Number(event.data?.shadowedTokenCount) || 0,
      })
    }
  }

  // 系统提示词：相邻两个版本的「首个差异位置」——这个数字就是「还能命中多少前缀」。
  const systemChanges = []
  for (let i = 1; i < systems.length; i += 1) {
    const prev = systems[i - 1]
    const next = systems[i]
    if (prev.text === next.text) continue
    // 空 ↔ 有内容：compaction 边界上系统提示词会被清掉再重发一次，不是内容变了
    if (prev.text.length === 0 || next.text.length === 0) {
      systemChanges.push({ turn: next.turn, diffAt: 0, prevChars: prev.text.length, nextChars: next.text.length, lostChars: 0, cause: 'boundary' })
      continue
    }
    // 差异点按「抹掉模型名之后」算：模型名变了不代表内容有别的变动
    const left = normalizeModelName(prev.text)
    const right = normalizeModelName(next.text)
    const diffAt = firstDiffIndex(left, right)
    systemChanges.push({
      turn: next.turn,
      diffAt,
      prevChars: prev.text.length,
      nextChars: next.text.length,
      // 变动点之后的部分这一轮全部按全价重算
      lostChars: Math.max(0, prev.text.length - diffAt),
      cause: left === right ? 'model-switch' : 'content',
    })
  }
  // 只有「内容真的变了」才算前缀纪律问题；换模型 / 首次下发不算。
  const realChanges = systemChanges.filter((c) => c.cause === 'content')

  const toolChanges = []
  for (let i = 1; i < toolVersions.length; i += 1) {
    if (toolVersions[i].key === toolVersions[i - 1].key) continue
    toolChanges.push({ turn: toolVersions[i].turn, prevChars: toolVersions[i - 1].key.length, nextChars: toolVersions[i].key.length })
  }

  const lostFromSystem = realChanges.reduce((sum, c) => sum + c.lostChars, 0)
  const shadowedTokens = rewrites.reduce((sum, r) => sum + r.shadowedTokens, 0)

  return {
    turns,
    steps,
    systemVersions: systems.length,
    systemChanges,
    modelSwitches: systemChanges.filter((c) => c.cause === 'model-switch').length,
    // 最靠前的那个变动点最有说服力：0 = 从第一个字符就变了，等于整段重读
    earliestSystemDiff: realChanges.length > 0 ? Math.min(...realChanges.map((c) => c.diffAt)) : null,
    toolVersions: toolVersions.length,
    toolChanges,
    rewrites,
    shadowedTokens,
    lostCharsFromSystem: lostFromSystem,
    lostTokensFromSystem: approxTokens(lostFromSystem),
  }
}

/** 找会话文件：默认取最近修改的那个。 */
function findSessions(root) {
  const found = []
  let dirs = []
  try { dirs = readdirSync(root) } catch { return found }
  for (const dir of dirs) {
    const sessionRoot = join(root, dir)
    let entries = []
    try { entries = readdirSync(sessionRoot) } catch { continue }
    for (const entry of entries) {
      const file = join(sessionRoot, entry, 'session.v4.jsonl.zstd')
      try { found.push({ file, dir, id: entry, mtime: statSync(file).mtimeMs }) } catch { /* 不是会话目录 */ }
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime)
}

/** 人话结论。 */
function verdict(report) {
  const lines = []
  const realChanges = report.systemChanges.filter((c) => c.cause === 'content')
  if (report.earliestSystemDiff !== null && report.earliestSystemDiff < 512) {
    lines.push(`⚠ 系统提示词有 ${realChanges.length} 次是内容真的变了，最靠前的一次只差 ${report.earliestSystemDiff} 个字符 —— 等于从开头整段重读。`)
    lines.push('  把每轮会变的内容（时间 / cwd / git 状态）挪到 system 末尾或追加成独立消息，前面那段就能一直命中。')
  } else if (realChanges.length === 0) {
    lines.push(`✓ 系统提示词内容整场没变过${report.modelSwitches > 0 ? `（${report.modelSwitches} 次差异只是换了模型，缓存本来就要换）` : ''}，头部前缀是稳的。`)
  } else {
    lines.push(`· 系统提示词内容变了 ${realChanges.length} 次，但变动点都在第 ${report.earliestSystemDiff} 字符之后 —— 前半段仍可命中。`)
  }
  if (report.toolChanges.length > 0) {
    lines.push(`· 工具声明改过 ${report.toolChanges.length} 次（工具增删会让 prompt 里那一整段重算）。`)
  }
  if (report.rewrites.length > 0) {
    lines.push(`· 历史被原地改写 ${report.rewrites.length} 次（prune/summary），共遮蔽约 ${report.shadowedTokens.toLocaleString()} token —— 每次改写点之后都要重读。`)
    lines.push('  装上本插件的工具结果提前剪枝后，这些改写会退化成「字节不变」，不再产生重读成本。')
  }
  return lines
}

/** 打印一个会话的审计结果。 */
function printSession(name, report) {
  console.log(`\n=== ${name} ===`)
  console.log(`  ${report.turns} 轮 / ${report.steps} 步`)
  console.log(`  系统提示词：${report.systemVersions} 个版本，内容变了 ${report.systemChanges.filter((c) => c.cause === 'content').length} 次${report.modelSwitches > 0 ? `（另有 ${report.modelSwitches} 次只是换模型）` : ''}`)
  if (report.earliestSystemDiff !== null) {
    console.log(`  首个差异位置：最靠前 ${report.earliestSystemDiff} 字符（越小越糟，0 = 整段重读）`)
    const worst = report.systemChanges
      .filter((c) => c.cause === 'content')
      .sort((a, b) => a.diffAt - b.diffAt)
      .slice(0, 3)
    for (const c of worst) console.log(`    · 第 ${c.turn ?? '?'} 轮：从第 ${c.diffAt} 字符开始不同（丢 ${c.lostChars} 字符前缀）`)
    console.log(`  因系统提示词变动而失效的前缀合计 ≈ ${report.lostTokensFromSystem.toLocaleString()} token（粗估）`)
  }
  console.log(`  工具声明：${report.toolVersions} 个版本，改过 ${report.toolChanges.length} 次`)
  console.log(`  历史改写：${report.rewrites.length} 次，遮蔽约 ${report.shadowedTokens.toLocaleString()} token`)
  for (const line of verdict(report)) console.log(`  ${line}`)
}

function main(argv) {
  const root = join(homedir(), '.dsh', 'sessions')
  const json = argv.includes('--json')
  const all = argv.includes('--all')
  const sessionArg = argv[argv.indexOf('--session') + 1]

  let targets
  if (sessionArg && argv.includes('--session')) {
    const file = sessionArg.endsWith('.zstd') ? sessionArg : join(sessionArg, 'session.v4.jsonl.zstd')
    targets = [{ file, dir: '', id: basename(sessionArg) }]
  } else {
    targets = findSessions(root)
  }
  if (targets.length === 0) {
    console.error(`没有找到会话日志：${root}`)
    process.exit(1)
  }

  const reports = targets.map((target) => {
    const events = readSessionEvents(target.file)
    return { name: `${target.dir}/${target.id}`, file: target.file, ...auditEvents(events) }
  })

  if (json) {
    console.log(JSON.stringify(reports, null, 2))
    return
  }

  if (all) {
    const total = reports.reduce((acc, r) => {
      acc.turns += r.turns
      acc.systemChanges += r.systemChanges.length
      acc.toolChanges += r.toolChanges.length
      acc.rewrites += r.rewrites.length
      acc.shadowedTokens += r.shadowedTokens
      acc.lostTokensFromSystem += r.lostTokensFromSystem
      if (r.earliestSystemDiff !== null) {
        acc.earliest = acc.earliest === null ? r.earliestSystemDiff : Math.min(acc.earliest, r.earliestSystemDiff)
      }
      return acc
    }, { turns: 0, systemChanges: 0, toolChanges: 0, rewrites: 0, shadowedTokens: 0, lostTokensFromSystem: 0, earliest: null })

    console.log(`\n=== 全部 ${reports.length} 个会话 ===`)
    console.log(`  共 ${total.turns} 轮`)
    console.log(`  系统提示词变动：${total.systemChanges} 次，最靠前差异位置 ${total.earliest ?? '—'} 字符`)
    console.log(`  工具声明变动：${total.toolChanges} 次`)
    console.log(`  历史改写：${total.rewrites} 次，遮蔽约 ${total.shadowedTokens.toLocaleString()} token`)
    console.log(`  因系统提示词变动失效的前缀 ≈ ${total.lostTokensFromSystem.toLocaleString()} token（粗估）`)
    for (const line of verdict({
      systemChanges: new Array(total.systemChanges).fill(null),
      earliestSystemDiff: total.earliest,
      toolChanges: new Array(total.toolChanges).fill(null),
      rewrites: new Array(total.rewrites).fill(null),
      shadowedTokens: total.shadowedTokens,
    })) console.log(`  ${line}`)
    return
  }

  // 默认只看最近 3 个，避免刷屏
  for (const report of reports.slice(0, 3)) printSession(report.name, report)
  if (reports.length > 3) console.log(`\n（还有 ${reports.length - 3} 个会话，用 --all 看汇总）`)
}

if (process.argv[1] && process.argv[1].endsWith('prefix-audit.js')) main(process.argv.slice(2))
