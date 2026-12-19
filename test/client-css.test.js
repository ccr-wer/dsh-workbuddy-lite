/**
 * 设置页样式的静态守卫。
 *
 * 背景：client.js 里曾经自造了一整套 `--dsw-text-*` / `--dsw-border` /
 * `--dsw-surface-*` / `--dsw-success` 之类的变量名，而 dsh 里只定义了
 * `--dsw-alias-*`。整条 var() 链都失效时浏览器会直接丢弃声明 —— 边框消失、
 * 状态色退化成正文色、层级对比全丢，而且**不会报任何错**，只能靠肉眼看截图发现。
 *
 * 所以这里做机器校验：白名单里的 token 必须在真实 dsh 主题里存在。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8')
const css = clientSource.match(/const css = `([\s\S]*?)`\n/)[1]

/**
 * 已在 dsh 主题（`@deepseek-ai/dsh-client-ui-theme` 的 base.css / design-platform.css）
 * 中确认存在的 token。真实 app.asar 里逐个 grep 校验过出现次数 > 0。
 *
 * 新增 token 前请先确认 dsh 真的定义了它，否则宁可先用现有 token。
 */
const KNOWN_TOKENS = new Set([
  // 字体
  '--ds-font-family-code',
  '--dsw-font-family',
  // 动效
  '--ds-transition-duration-fast',
  // 圆角
  '--dsw-radius-xs',
  '--dsw-radius-sm',
  '--dsw-radius-md',
  '--dsw-radius-lg',
  // 文字层级
  '--dsw-alias-label-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-label-dimmed',
  // 描边
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-border-l3',
  '--dsw-alias-border-l4',
  '--dsw-alias-border-selected',
  // 背景
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-layer-3',
  '--dsw-alias-card-fill',
  '--dsw-alias-settings-card-fill',
  '--dsw-alias-settings-card-stroke',
  // 品牌 / 按钮
  '--dsw-alias-brand-primary',
  '--dsw-alias-button-primary-fill',
  // 交互态
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-interactive-bg-hover-danger',
  // 状态色（primary 用于文字/描边，tertiary 用于浅底）
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-success-secondary',
  '--dsw-alias-state-success-tertiary',
  '--dsw-alias-state-warn-primary',
  '--dsw-alias-state-warn-secondary',
  '--dsw-alias-state-warn-tertiary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-error-secondary',
  // 图表 / 供应商配色（design-platform.css 里真实定义，已逐条核对）
  '--dsw-alias-state-business-primary',
  '--dsw-alias-state-done-primary',
  '--dsw-alias-state-idle-primary',
])

/** 历史上踩过的坑：这些名字在 dsh 里根本不存在。 */
const FORBIDDEN_TOKENS = [
  '--dsw-text-primary',
  '--dsw-text-secondary',
  '--dsw-text-tertiary',
  '--dsw-border',
  '--dsw-surface-primary',
  '--dsw-surface-secondary',
  '--dsw-success',
  '--dsw-success-bg',
  '--dsw-warning',
  '--dsw-warning-bg',
  '--dsw-accent',
  '--dsw-accent-text',
  '--dsw-danger',
  // Chromium DevTools inspector 自己的 token，不会注入插件设置页
  '--color-text-primary',
  '--color-text-secondary',
  '--color-text-tertiary',
  '--color-text-success',
  '--color-text-danger',
  '--color-text-info',
  '--color-border-tertiary',
  '--color-border-info',
  '--color-background-primary',
  '--color-background-secondary',
  '--color-background-info',
  '--color-warning',
  // 裸 monospace 在 Windows 上会让中文掉到宋体
  '--font-mono',
]

function tokensIn(source) {
  return [...new Set([...source.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]))]
}

test('CSS：所有 var() token 必须在 dsh 主题里真实存在', () => {
  const unknown = tokensIn(css).filter((t) => !KNOWN_TOKENS.has(t))
  assert.deepEqual(
    unknown,
    [],
    `以下 token 在 dsh 主题里不存在，整条 var() 链会失效、声明被浏览器丢弃：\n${unknown.join('\n')}\n` +
      '请改用 --dsw-alias-* 系列，或先把 token 加进 KNOWN_TOKENS（前提是确认 dsh 真的定义了它）。',
  )
})

test('CSS：不许再用历史上失效的 token 名', () => {
  const hits = FORBIDDEN_TOKENS.filter((t) => new RegExp(`var\\(${t}\\b`).test(css))
  assert.deepEqual(hits, [], `样式里又出现了失效 token：${hits.join(', ')}`)
})

test('CSS：不许硬编码颜色（否则暗色模式会发灰/看不清）', () => {
  // 注释里的说明文字不算，只查声明值。
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const hardcoded = [...stripped.matchAll(/:\s*(#[0-9a-fA-F]{3,8}\b|rgba?\()/g)].map((m) => m[1])
  assert.deepEqual(hardcoded, [], `发现硬编码颜色：${hardcoded.join(', ')}`)
})

test('CSS：括号配平，且模板里没有未转义插值', () => {
  const open = (css.match(/\{/g) ?? []).length
  const close = (css.match(/\}/g) ?? []).length
  assert.equal(open, close, '花括号不配平')
  const po = (css.match(/\(/g) ?? []).length
  const pc = (css.match(/\)/g) ?? []).length
  assert.equal(po, pc, '圆括号不配平')
  // css 是模板字符串：里面出现 ${ 会把变量插进样式，必须显式禁止。
  assert.equal((css.match(/\$\{/g) ?? []).length, 0, 'CSS 模板里出现了 ${} 插值')
})

test('CSS：填充色与前景色必须成对取，避免 white-on-white', () => {
  // brand-primary 在暗色下是浅色，配死 #fff 会变成白底白字。
  assert.match(
    css,
    /\.wb-btn-primary\s*\{[^}]*--dsw-alias-button-primary-fill[^}]*--dsw-alias-label-primary-foreground/,
    '主按钮必须同时用 button-primary-fill 与 label-primary-foreground',
  )
})

test('CSS：代码字体用官方栈，不用裸 monospace', () => {
  // 官方栈刻意不带裸 monospace 尾巴：Windows 上中文会掉到宋体。
  // 允许 `var(--ds-font-family-code, ..., monospace)` 这种「官方栈优先、monospace 仅作兜底」，
  // 禁止把 monospace 直接当首选。
  const fontFamilies = [...css.matchAll(/font-family:([^;}]+)/g)].map((m) => m[1])
  assert.ok(fontFamilies.length > 0, '样式里应该有 font-family 声明')
  for (const value of fontFamilies) {
    const firstFamily = value.split(',')[0].trim()
    assert.notEqual(firstFamily, 'monospace', `font-family 首选不能是裸 monospace：${value}`)
  }
  assert.match(css, /--ds-font-family-code/, '代码字体应该用 --ds-font-family-code')
})
