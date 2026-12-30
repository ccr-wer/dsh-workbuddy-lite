/**
 * dsh-workbuddy（精简版）：把 WorkBuddy 国内/国际版账号与三家订阅
 * （ChatGPT / Claude / Gemini）接进 DeepSeek Harness。
 *
 * TRAE / Qoder 国内国际四版原生接入（不占端口、不需要桥接进程），
 * 连同订阅导入一起热更新，不用重启 dsh。
 *
 * @module dsh-workbuddy
 */
import { WorkBuddyAdapter } from './adapter.js'
import { sharedWorkBuddyAuth } from './auth.js'
import { resolveRoutes } from './routes.js'
import { readSubscriptions, writeSubscriptions } from './subscription-store.js'
import { SubscriptionAdapter, subscriptionProvider } from './subscription-adapter.js'
import { createApiHandler, API_PATH, importSubscription } from './api.js'
import { createOAuthLogin } from './oauth-login.js'
import { createWorkBuddyLogin } from './workbuddy-login.js'
import { IdeAdapter, IDE_PROVIDERS as TRAE_PROVIDERS } from './ide-adapter.js'
import { QoderAdapter } from './qoder-adapter.js'
import { getIdeCredential, saveIdeCredential, onIdeExhausted, publicIdeAccounts, syncDesktopCredential } from './ide-platforms.js'
import { guardAdapter } from './usage-guard.js'
import { resolvePruneConfig, pruneMessages } from './tool-result-prune.js'
import { attachCompactionFallback } from './compaction-fallback.js'

export const name = 'workbuddy'
export const inject = ['llm']

const DEFAULTS = {
  provider: 'workbuddy',
  displayName: 'WorkBuddy',
  realm: 'cn',
  tokenFile: '',
}

export function apply(ctx, config) {
  const raw = config ?? {}
  const options = { ...DEFAULTS, ...raw }
  // 没给 routes 键（或给了空数组）都走单路由简写；显式给了非空数组才用它。
  if (!Array.isArray(raw.routes) || raw.routes.length === 0) delete options.routes
  const logger = ctx.logger

  // 路由只认静态配置（cordis.patch.yml / 插件配置），不再有设置页动态网关。
  const routes = resolveRoutes(options)
  const getRoutes = () => routes

  // 工具结果剪枝：默认开，默认预算比 dsh 自带的 pruner 宽松（16384 / 12288 / 4000
  // 对 8192 / 4096 / 1024）—— 只剪真正的异常值，正常偏大的文件读取不碰。
  // dsh 只在 compaction 触发时才剪，那一下会改写早期消息、把后面的前缀缓存打掉；
  // 这里改成每条工具结果一进来就按同一套算法剪，前缀从第一轮就稳定。
  // 配 toolResultPrune: false 可整体关掉。
  const pruneConfig = raw.toolResultPrune === false ? null : resolvePruneConfig(raw.toolResultPrune ?? {})
  const prepareMessages = pruneConfig === null ? undefined : (messages) => pruneMessages(messages, pruneConfig)
  /** 所有 adapter 的统一包装：出站消息准备 + 入站 usage 兜底。 */
  const guard = (adapter) => guardAdapter(adapter, { prepareMessages })

  const accounts = []
  const workbuddyEntries = []
  const workbuddyAdapters = {}

  /**
   * 通知宿主刷新主界面模型选择器。
   *
   * dsh 的 ModelDirectoryResolver 监听 `llm/models-updated` 事件（官方
   * `@deepseek-ai/dsh-llm-deepseek` 就是这么做的），登录 / 登出 / 换号 / 点「刷新模型」
   * 之后不 emit 的话，主界面选择器会一直停留在旧账号的目录上。
   */
  const notifyModelsUpdated = (provider) => {
    if (typeof ctx.emit !== 'function') return
    try { ctx.emit('llm/models-updated', provider) } catch (error) {
      logger?.warn?.(`workbuddy: emit llm/models-updated 失败：${error?.message ?? error}`)
    }
  }

  // 图片块的字节必须经附件服务 readImage 换出（@deepseek-ai/dsh-attachment，
  // cordis 服务名 "attachments"）。官方 adapter（dsh-llm-deepseek）的取法是
  // ctx.get("attachments") —— 属性访问在新版 cordis 上拿不到，以它为准。
  // 纯 CLI 形态没有这个服务，getAttachments 返回 undefined，adapter 会给人话报错。
  const getAttachments = () => {
    try {
      if (typeof ctx.get === 'function') {
        const store = ctx.get('attachments')
        if (store) return store
      }
      return ctx.attachments ?? undefined
    } catch { return undefined }
  }

  for (const route of routes) {
    // 共享单例：adapter / 设置页登录 / 积分面板共用同一实例，
    // 避免 refreshToken 轮换后旧实例拿着已作废的令牌。
    const auth = sharedWorkBuddyAuth({ realm: route.realm, tokenFile: route.tokenFile, logger })
    const adapter = new WorkBuddyAdapter({
      provider: route.provider,
      displayName: route.displayName,
      realm: route.realm,
      auth,
      getAttachments,
      onModelsChanged: notifyModelsUpdated,
      logger,
    })
    ctx.llm.registerAdapter([route.provider], guard(adapter))
    accounts.push(auth)
    workbuddyEntries.push(route)
    workbuddyAdapters[route.provider] = adapter

    if (auth.loggedIn) {
      const summary = auth.summary()
      logger?.info?.(`workbuddy: provider "${route.provider}" 已就绪（${route.realm}${summary.nickname ? `，${summary.nickname}` : ''}）`)
    } else {
      logger?.warn?.(`workbuddy: provider "${route.provider}" 已注册，但 ${route.realm} 还没登录 —— 设置页点「登录」或跑 \`node scripts/login.js --realm ${route.realm}\``)
    }
  }

  // 订阅账号：一个 adapter 服务所有 sub:<id> 路由。
  const getSubscriptions = () => readSubscriptions()
  const saveSubscriptions = (list) => writeSubscriptions(list)
  const subscriptionAdapter = new SubscriptionAdapter({ getAccounts: getSubscriptions, saveAccounts: saveSubscriptions, getAttachments, logger })
  let subscriptionHandle
  const applySubscriptions = (list) => {
    const providers = list.filter((a) => a.enabled !== false).map(subscriptionProvider)
    subscriptionAdapter.getAccounts = () => getSubscriptions()
    if (providers.length === 0) {
      subscriptionHandle?.()
      subscriptionHandle = undefined
      return
    }
    if (subscriptionHandle) subscriptionHandle.replace(providers)
    else subscriptionHandle = ctx.llm.registerAdapter(providers, guard(subscriptionAdapter))
  }
  applySubscriptions(getSubscriptions())
  for (const account of getSubscriptions()) {
    logger?.info?.(`workbuddy: 订阅账号 "${account.label}" -> ${subscriptionProvider(account)}`)
  }

  // TRAE / Qoder 四版原生 adapter：直接读本机登录态或设备授权 token，
  // 不占端口、不拉子进程。没登录的版本也注册 provider，设置页会提示怎么登录。
  const ideAdapter = new IdeAdapter({
    getCredential: getIdeCredential,
    syncCredential: (id) => syncDesktopCredential(id, { force: true }),
    listAccounts: publicIdeAccounts,
    onExhausted: onIdeExhausted,
    onModelsChanged: notifyModelsUpdated,
    getAttachments,
    logger,
  })
  const qoderAdapter = new QoderAdapter({
    getCredential: getIdeCredential,
    saveCredential: saveIdeCredential,
    listAccounts: publicIdeAccounts,
    onExhausted: onIdeExhausted,
    onModelsChanged: notifyModelsUpdated,
    getAttachments,
    logger,
  })
  const ideAdapters = { ideAdapter, qoderAdapter }
  ctx.llm.registerAdapter(TRAE_PROVIDERS, guard(ideAdapter))
  ctx.llm.registerAdapter(['qoder-cn', 'qoder-global'], guard(qoderAdapter))
  for (const id of [...TRAE_PROVIDERS, 'qoder-cn', 'qoder-global']) {
    const cred = getIdeCredential(id)
    logger?.info?.(`workbuddy: ${id} ${cred ? '已检测到登录态' : '未登录（设置页可登录或到桌面端登录）'}`)
  }

  // 压缩摘要守卫：① 深度净化摘要流所有 chunk；② 在 compaction/summary 写入前
  // 预检无损 JSON，脏字段自动洗净并记录精确字段路径；③ Flash 摘要失败（500 /
  // 空响应 / 无可见文本）自动降级到 Pro 重试一次，主动取消不降级。
  // dispose 交给 cordis fiber 生命周期管理。
  if (typeof ctx.on === 'function' && typeof ctx.llm?.stream === 'function') {
    const dispose = attachCompactionFallback(ctx, {
      provider: raw.compactionFallbackProvider ?? 'deepseek-account',
      fallbackModel: raw.compactionFallbackModel ?? 'deepseek-v4-pro',
    }, logger)
    if (typeof ctx.effect === 'function' && typeof dispose === 'function') {
      ctx.effect(() => () => dispose(), 'workbuddy: compaction fallback')
    }
  }

  // 三家订阅（Codex / Claude / Gemini）的设置页一键 OAuth 登录：
  // 登录成功直接写入插件订阅账号并热更新（登录即导入，不需要先装官方 CLI）。
  const oauthLogin = createOAuthLogin({
    logger,
    onImport: (provider, credentials) =>
      importSubscription(provider, credentials, { getSubscriptions, saveSubscriptions, applySubscriptions, logger }),
  })
  // WorkBuddy 国内版 / 国际版的设置页登录（复用官方设备码流程，不需要开终端）。
  // 这里与上面 workbuddyEntries 的 auth 是不同实例 —— 登录落盘后 adapter 的 auth
  // 在下次刷新时自动读到新令牌，热生效，不用重启 dsh。
  const workbuddyLogin = createWorkBuddyLogin({ logger, authFactory: ({ realm }) => sharedWorkBuddyAuth({ realm, logger }) })
  const mountLoginDispose = (effect) => {
    effect(() => () => { oauthLogin.dispose(); workbuddyLogin.dispose() }, 'workbuddy: login services')
  }
  if (typeof ctx.effect === 'function') {
    mountLoginDispose((fn, name) => ctx.effect(fn, name))
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scoped) => {
      mountLoginDispose((fn, name) => scoped.effect(fn, name))
    })
  }

  // 设置页 API：webServer 由 UI 侧发布，用 inject 等它出现。
  // 没有 webServer 的纯 CLI 形态下这段不会执行，不影响模型接入。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scoped) => {
      const server = scoped.webServer
      const handler = createApiHandler({
        getRoutes,
        getSubscriptions, saveSubscriptions, applySubscriptions,
        oauthLogin, workbuddyLogin, ideAdapters, workbuddyAdapters,
        notifyModelsUpdated,
        logger,
      })
      scoped.effect(
        () => server.register({ kind: 'prefix', path: API_PATH, auth: 'required', handler }),
        'workbuddy: settings api',
      )
      logger?.info?.(`workbuddy: 设置页 API 已挂载在 ${API_PATH}`)
    })
  }

  // 保持历史契约：返回账号态数组（cordis 会在 fiber 结束时 dispose 它们）。
  accounts.workbuddyEntries = workbuddyEntries
  accounts.getRoutes = getRoutes
  return accounts
}
