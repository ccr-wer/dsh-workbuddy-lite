/**
 * 路由解析：把插件配置折成一组「provider 路由 → 对应 adapter」。
 *
 * 精简版只支持一种 adapter：
 *   type: workbuddy（默认）—— WorkBuddy 账号 + 设备码登录
 * （旧配置里的 type: gateway 条目会被忽略；API Key 网关请用 dsh 原生「模型」页）
 *
 * 配置写法：
 *   routes:
 *     - provider: workbuddy
 *       realm: cn
 *     - provider: workbuddy-global
 *       realm: global
 *
 * @module dsh-workbuddy/routes
 */
import { defaultTokenFile } from './auth.js'

const DEFAULT_DISPLAY = { cn: 'WorkBuddy', global: 'WorkBuddy AI' }
const DEFAULT_PROVIDER = { cn: 'workbuddy', global: 'workbuddy-global' }

/**
 * @param {object} config - 插件配置
 * @returns {Array<object>} 路由描述，带 type 字段
 */
export function resolveRoutes(config = {}) {
  // 显式空数组表示「一条路由都没有」，不能落回单路由默认分支。
  const source =
    Array.isArray(config.routes)
      ? config.routes
      : [
          {
            provider: config.provider,
            realm: config.realm,
            displayName: config.displayName,
            tokenFile: config.tokenFile,
          },
        ]

  const seen = new Set()
  const routes = []
  source.forEach((entry, index) => {
    // 旧配置的 gateway 条目：精简版不再支持，静默跳过（API Key 交给 dsh 原生「模型」页）。
    if (entry?.type === 'gateway') return
    const realm = entry?.realm === 'global' ? 'global' : 'cn'
    const provider = String(entry?.provider ?? '').trim() || DEFAULT_PROVIDER[realm]
    if (seen.has(provider)) {
      throw new Error(`dsh-workbuddy: 第 ${index + 1} 条路由的 provider 名 "${provider}" 重复了，每条路由要不同名`)
    }
    seen.add(provider)
    routes.push({
      type: 'workbuddy',
      provider,
      realm,
      displayName: String(entry?.displayName ?? '').trim() || DEFAULT_DISPLAY[realm],
      tokenFile: entry?.tokenFile || defaultTokenFile(realm),
    })
  })
  return routes
}
