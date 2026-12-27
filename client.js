/**
 * dsh-workbuddy — 浏览器端设置页（手写 ModuleLoader bundle，无构建步骤）。
 *
 * 主界面是「订阅账号」：扫描本机官方 CLI 的登录态，一键导入，
 * 用 ChatGPT / Claude / Gemini 订阅额度让 dsh 对话。
 * WorkBuddy 桌面端登录态只显示检测状态；API Key 一律交给 dsh 原生「模型」页。
 */
window.__ModuleLoader__.load({
  id: 'dsh-workbuddy-lite',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, useState, useEffect, useCallback } = React

    const NS = 'settings.agentModels'
    const inject = ['slots', 'locale']
    // 固定绝对路径；浏览器地址栏在 /settings/... 时不能用相对 URL 反推。
    const API = '/api/dsh-workbuddy'

    const DICT = {
      zh: {
        nav: 'Agent 模型',
        title: '用订阅账号接入 Agent 模型',
        intro: '把你自己的 ChatGPT / Claude / Antigravity（反重力）订阅接进 dsh，模型清单按账号真实权限拉取。先在本机登录对应官方 CLI，或直接用下面的「一键登录」，不需要 API Key。WorkBuddy 国内/国际版默认已启用，桌面版登录态也会在这里显示。Gemini CLI 已停服，Google 账号请走 Antigravity。',
        step1: '1 · 本机已登录的订阅',
        discover: '重新扫描',
        noCandidates: '没发现可导入的 CLI 订阅。请先登录：Codex 用 `codex login`，Claude 用 `claude login`（或直接用上面的一键登录）。',
        import: '导入',
        imported: '已导入',
        notLoggedIn: '未登录',
        invalid: '凭据异常',
        builtin: '已启用',
        detected: '仅检测',
        step2: '2 · 已接入的订阅',
        emptySubs: '还没导入订阅账号。上面扫到后点「导入」即可。',
        models: '模型：{n} 个',
        remove: '移除',
        planTag: '套餐',
        planUnknown: '未识别',
        usableCount: '可用 {a} / {b}',
        refreshModels: '刷新模型',
        refreshingModels: '探测中…',
        modelLocked: '需 {t}',
        modelUsable: '可用',
        modelsEmpty: '还没探测到模型，点「刷新模型」重试。',
        probedAt: '更新于 {t}',
        planLockedHint: '灰掉的型号当前套餐不含：Opus 需 Pro，Fable 需 Max。升级后点「刷新模型」即可解锁。',
        upgradePlan: '升级套餐',
        loading: '读取中…',
        error: '加载失败：{e}',
        staleBackend: '后端还是旧版本：请完全退出 dsh 再重新启动。只刷新设置页不会重载插件后端。',
        okImported: '已导入 {name}',
        okRemoved: '已移除',
        usageInlineTitle: '用量（已用百分比，越低越充裕）',
        usageRefresh: '刷新',
        usageError: '查询失败',
        usageReset: '重置：{t}',
        ledgerTitle: '用量总览',
        ledgerHint: '所有供应商的真实 token 消耗汇总（WorkBuddy / TRAE / Qoder / DeepSeek 官方 / 自定义供应商，输入 / 输出 / 缓存命中）。各平台额度单位不同，统一按 token 口径统计，按每日、每月查看；数据来自本机 DSH 会话记录，随新回合自动累积。',
        ledgerDaily: '每日',
        ledgerMonthly: '每月',
        ledgerRefresh: '刷新',
        ledgerUpdated: '更新于 {t}',
        ledgerLoading: '正在统计历史会话，首次可能需要几秒…',
        ledgerToday: '今日消耗',
        ledgerThisMonth: '本月消耗',
        ledgerAll: '累计消耗',
        ledgerCacheHit: '缓存命中率',
        ledgerRequests: '请求数',
        ledgerReqUnit: '次请求',
        ledgerByProvider: '按 Agent 分布',
        ledgerByModel: '按模型分布',
        ledgerScopePeriod: '本时段',
        ledgerScopeAll: '累计',
        ledgerNoData: '该时段暂无用量记录',
        ledgerDay: '日期',
        ledgerMonth: '月份',
        ledgerInput: '输入',
        ledgerOutput: '输出',
        ledgerTotal: '合计',
        ledgerEmpty: '还没有用量记录。用已导入的 Agent 聊几轮后，这里就会出现每日 / 每月的汇总清单。',
        oauthLoginBtn: '一键登录',
        oauthLoginOpen: '打开授权页',
        oauthLoginStarted: '已生成授权链接：点链接在浏览器完成登录，成功后这里自动导入（不需要安装官方 CLI）。',
        oauthLoginWaiting: '等待浏览器授权中…（5 分钟内有效）',
        oauthLoginManual: '本机回调端口被占用，已切到粘贴模式：在浏览器登录并同意后，页面会显示一串授权码（形如 xxx#yyy），复制后粘贴到下面提交。',
        oauthLoginPastePh: '粘贴授权码（xxx#yyy 或完整回调链接）',
        oauthLoginSubmit: '提交授权码',
        oauthLoginDone: '{name} 登录成功，已自动导入订阅',
        wbLoginBtn: '登录',
        wbLoginOpen: '打开登录页',
        wbLoginStarted: '已生成登录链接：点链接在浏览器完成 WorkBuddy 授权，成功后这里自动完成。',
        wbLoginWaiting: '等待浏览器授权中…（5 分钟内有效）',
        wbLoginDone: '{name} 登录成功',
        note: '提示',
        reload: '若模型选择器没刷新，重开当前会话即可。',
        apiKeyHint: 'API Key 配置请用 dsh 原生「模型」页，这里不再重复提供。',
        cardAccounts: '账号',
        cardModels: '模型',
        cardCredits: '剩余积分',
        ideLoginBtn: '登录',
        ideRefreshBtn: '刷新模型',
        ideRefreshUsage: '刷新额度',
        ideUsageFail: '额度读取失败',
        ideDetails: '详情',
        ideAddAccount: '添加账号',
        ideAddDesktop: '到桌面端登录',
        ideAccount: '账号',
        ideUid: 'UID',
        ideExhausted: '额度已用完',
        ideCurrent: '当前',
        ideSwitch: '切换过来',
        ideRetry: '重试',
        ideActionFail: '操作失败',
        ideSwitched: '已切换账号',
        ideRetried: '已重置额度状态',
        ideRemoved: '账号已移除',
        ideDesktopReadonly: 'TRAE 登录态来自桌面端，请在桌面端退出登录',
        ideFromDesktop: '登录态来自本机桌面端',
        ideLoginOk: '已登录：{n}',
        ideLoginExpired: '登录已过期，请重新发起',
        ideLoginOpen: '打开授权页面',
        ideLoginWaiting: '等待浏览器中完成登录…',
        ideTraeHint: 'TRAE 两个版本共用同一套 SOLO 协议。国内版读桌面端登录态；国际版受账号档位影响，部分账号只能走 Auto，模型列表可能只有一个测试项。模型选择器里的 provider 名是 trae-cn / trae-global。',
        ideQoderHint: 'Qoder 走官方设备授权，token 只存在本机 dsh 目录（0600）。这里按账号体系 / openapi 网关区分，不按 GitHub、Google、邮箱等登录方式贴「国内版 / 国际版」标签；两套账号不通用。模型选择器里的 provider 名是 qoder-cn / qoder-global。',
        addAccount: '添加账号',
        upgrade: '续费',
        renew: '续期',
        renewToken: '刷新令牌',
        refreshBalance: '刷新余额',
        claimAll: '一键领取',
        connected: '已接入',
        notConnected: '未接入',
        foldAccounts: '账号',
        foldModels: '模型',
        logout: '登出',
        signedInAs: '启用：{t}',
        expires: '到期：{t}',
        claimClaimed: '已领取 +{n}',
        claimDone: '今日已领 {n}',
        claimInactive: '暂无可参加的签到活动',
        claimIneligible: '不符合领取条件：{m}',
        claimFailed: '领取失败：{m}',
        renewOk: '续期成功，令牌已更新',
        renewFail: '续期失败：{m}',
        creditHint: '国内版走 CodeBuddy 同一端点（DeepSeek · Kimi · GLM 免费线，每日积分）；国际版独立账号与积分体系。登录后点「刷新余额」查询，「一键领取」领当日积分，「续期」刷新登录令牌。',
        hintCn: 'CodeBuddy 同一端点：DeepSeek · Kimi · GLM 免费线，每日积分',
        hintGl: '国际版端点：独立账号与积分体系',
        modelsLoadFail: '模型列表加载失败：{m}',
        noModels: '还没有可用模型（可能未登录或目录加载失败）',
        wbRefreshBtn: '刷新模型',
        wbRefreshing: '刷新中…',
        catPublic: '正式可用（已公开发布）',
        catLegacy: '历史旧版 / 兼容型号',
        catAlias: '路由 / 模式别名',
        catHintPublic: '市面上已经公开发布、当前通道可以直接用的型号。',
        catHintLegacy: '早已发布、被新版本取代的老型号，部分账号仍可见。',
        catHintAlias: '不是具体模型，而是让服务端自动挑模型的模式入口。',
        multiplierFree: '免费',
        multiplierFreeNow: '限免',
        promoFallback: '超出每日免费额度后按 {m} 计费',
        modelsFallback: '上游目录暂时不可用，下面是兜底目录。',
        tcQuota: '额度',
        tcRemain: '余 {v}',
        tcHit: '命中 {p}%',
        tcTitle: '本回合上游额度与用量',
        tcNote: '额度取「相邻两次余额快照的差」；上游只给当前余额，没有流水，所以连续快问快答时这一项可能留空。',
        tcUnavailable: '该平台上没有可查的额度接口',
        qpSub: '订阅',
        qpTitle: '当前模型供应商与剩余额度',
      },
      en: {
        nav: 'Agent models',
        title: 'Connect Agent models with subscriptions',
        intro: 'Bring your own ChatGPT / Claude / Antigravity subscriptions into dsh — the model list is fetched from what your account can actually use. Sign in to the official CLI on this machine or use one-click sign-in below; no API key needed. WorkBuddy CN/Global are on by default and desktop sign-ins are shown here too. Gemini CLI was discontinued; use Antigravity for Google accounts.',
        step1: '1 · Subscriptions on this machine',
        discover: 'Rescan',
        noCandidates: 'No importable CLI subscriptions found. Sign in first: `codex login`, `claude login` — or use the one-click sign-in buttons above.',
        import: 'Import',
        imported: 'Imported',
        notLoggedIn: 'Not signed in',
        invalid: 'Invalid credentials',
        builtin: 'Enabled',
        detected: 'Detected',
        step2: '2 · Connected subscriptions',
        emptySubs: 'No subscriptions imported yet. Import one above.',
        models: '{n} models',
        remove: 'Remove',
        planTag: 'Plan',
        planUnknown: 'Unknown',
        usableCount: '{a} of {b} usable',
        refreshModels: 'Refresh models',
        refreshingModels: 'Probing…',
        modelLocked: 'Needs {t}',
        modelUsable: 'Usable',
        modelsEmpty: 'No models detected yet — hit “Refresh models”.',
        probedAt: 'Updated {t}',
        planLockedHint: 'Greyed-out models are not in your plan: Opus needs Pro, Fable needs Max. Hit “Refresh models” after upgrading to unlock them.',
        upgradePlan: 'Upgrade plan',
        loading: 'Loading…',
        error: 'Failed to load: {e}',
        staleBackend: 'Backend is still the old version: fully quit dsh and start it again. Refreshing the page does not reload the plugin backend.',
        okImported: 'Imported {name}',
        okRemoved: 'Removed',
        usageInlineTitle: 'Usage (percent used — lower is better)',
        usageRefresh: 'Refresh',
        usageError: 'Query failed',
        usageReset: 'Resets: {t}',
        ledgerTitle: 'Usage overview',
        ledgerHint: 'Real token usage across every provider (WorkBuddy / TRAE / Qoder / DeepSeek official / custom providers — input, output, cache hits). Quota units differ per platform, so everything is counted in tokens — by day or by month, from local DSH session logs, updated as new turns arrive.',
        ledgerDaily: 'Daily',
        ledgerMonthly: 'Monthly',
        ledgerRefresh: 'Refresh',
        ledgerUpdated: 'Updated {t}',
        ledgerLoading: 'Scanning session logs — the first run may take a few seconds…',
        ledgerToday: 'Today',
        ledgerThisMonth: 'This month',
        ledgerAll: 'All time',
        ledgerCacheHit: 'Cache hit rate',
        ledgerRequests: 'Requests',
        ledgerReqUnit: 'requests',
        ledgerByProvider: 'By agent',
        ledgerByModel: 'By model',
        ledgerScopePeriod: 'Selected',
        ledgerScopeAll: 'All time',
        ledgerNoData: 'No usage in this period',
        ledgerDay: 'Date',
        ledgerMonth: 'Month',
        ledgerInput: 'Input',
        ledgerOutput: 'Output',
        ledgerTotal: 'Total',
        ledgerEmpty: 'No usage yet. Chat with an imported agent and daily/monthly totals will appear here.',
        oauthLoginBtn: 'One-click sign in',
        oauthLoginOpen: 'Open authorization page',
        oauthLoginStarted: 'Authorization link is ready: open it and sign in in the browser — the subscription is imported automatically when done (no CLI install needed).',
        oauthLoginWaiting: 'Waiting for browser authorization… (valid for 5 minutes)',
        oauthLoginManual: 'The local callback port is busy, so this fell back to the paste flow: sign in and approve in the browser, then copy the code (like xxx#yyy) shown on the page and paste it below.',
        oauthLoginPastePh: 'Paste the authorization code (xxx#yyy or the full callback URL)',
        oauthLoginSubmit: 'Submit code',
        oauthLoginDone: '{name} signed in and imported',
        wbLoginBtn: 'Sign in',
        wbLoginOpen: 'Open sign-in page',
        wbLoginStarted: 'Sign-in link is ready: open it and authorize WorkBuddy in the browser.',
        wbLoginWaiting: 'Waiting for browser authorization… (valid for 5 minutes)',
        wbLoginDone: '{name} signed in',
        note: 'Note',
        reload: 'If the picker does not refresh, reopen the current session.',
        apiKeyHint: 'Use dsh’s native “Models” page for API keys; this page no longer duplicates it.',
        cardAccounts: 'Accounts',
        cardModels: 'Models',
        cardCredits: 'Credits left',
        ideLoginBtn: 'Sign in',
        ideRefreshBtn: 'Refresh models',
        ideRefreshUsage: 'Refresh credits',
        ideUsageFail: 'Could not read credits',
        ideDetails: 'Details',
        ideAddAccount: 'Add account',
        ideAddDesktop: 'Sign in on desktop',
        ideAccount: 'Account',
        ideUid: 'UID',
        ideExhausted: 'Quota exhausted',
        ideCurrent: 'Current',
        ideSwitch: 'Switch to this',
        ideRetry: 'Retry',
        ideActionFail: 'Action failed',
        ideSwitched: 'Account switched',
        ideRetried: 'Quota status reset',
        ideRemoved: 'Account removed',
        ideDesktopReadonly: 'TRAE sign-in comes from the desktop app; sign out there',
        ideFromDesktop: 'Signed in via desktop app',
        ideLoginOk: 'Signed in: {n}',
        ideLoginExpired: 'Sign-in expired, please retry',
        ideLoginOpen: 'Open authorization page',
        ideLoginWaiting: 'Waiting for browser sign-in…',
        ideTraeHint: 'Both TRAE editions share the SOLO protocol. CN reuses the desktop sign-in; the global edition may expose only an Auto test model on some plans. Providers: trae-cn / trae-global.',
        ideQoderHint: 'Qoder uses official device authorization; tokens stay in your local dsh home (0600). Accounts are grouped by account system / openapi gateway, not by GitHub, Google or email sign-in. Providers: qoder-cn / qoder-global.',
        addAccount: 'Add account',
        upgrade: 'Upgrade',
        renew: 'Renew',
        renewToken: 'Renew token',
        refreshBalance: 'Refresh balance',
        claimAll: 'Claim credits',
        connected: 'Connected',
        notConnected: 'Not connected',
        foldAccounts: 'Accounts',
        foldModels: 'Models',
        logout: 'Sign out',
        signedInAs: 'Signed in: {t}',
        expires: 'Expires: {t}',
        claimClaimed: 'Claimed +{n}',
        claimDone: 'Claimed {n} today',
        claimInactive: 'No active check-in campaign',
        claimIneligible: 'Not eligible: {m}',
        claimFailed: 'Claim failed: {m}',
        renewOk: 'Renewed — token updated',
        renewFail: 'Renew failed: {m}',
        creditHint: 'CN shares CodeBuddy’s endpoint (DeepSeek · Kimi · GLM free lane, daily credits); Global has its own account and credit system. After signing in, use Refresh balance, Claim credits for the daily grant, and Renew to refresh the token.',
        hintCn: 'Shares CodeBuddy’s endpoint: DeepSeek · Kimi · GLM free lane, daily credits',
        hintGl: 'Global endpoint: separate accounts and credit system',
        modelsLoadFail: 'Failed to load models: {m}',
        noModels: 'No models yet (not signed in, or catalog failed to load)',
        wbRefreshBtn: 'Refresh models',
        wbRefreshing: 'Refreshing…',
        catPublic: 'Publicly available',
        catLegacy: 'Legacy / compatibility',
        catAlias: 'Routing / mode aliases',
        catHintPublic: 'Already publicly released and usable on this channel.',
        catHintLegacy: 'Old versions superseded by newer ones, still visible on some accounts.',
        catHintAlias: 'Not a concrete model — a mode entry that lets the server pick one.',
        multiplierFree: 'Free',
        multiplierFreeNow: 'Free now',
        promoFallback: 'After the daily free allowance: {m}',
        modelsFallback: 'Upstream catalog is unavailable; showing the fallback list.',
        tcQuota: 'Quota',
        tcRemain: '{v} left',
        tcHit: 'cache {p}%',
        tcTitle: 'Upstream quota and usage for this turn',
        tcNote: 'Quota is the difference between two balance snapshots. Upstreams only expose the current balance, so back-to-back turns may leave this blank.',
        tcUnavailable: 'No quota endpoint on this platform',
        qpSub: 'Subscription',
        qpTitle: 'Current provider and remaining quota',
      },
    }

    /* 颜色一律走 dsh 官方 alias token（--dsw-alias-*），不要自造 --dsw-text-* / --dsw-border
       之类的名字：那些在 dsh 里并不存在，整条 var() 链失效后浏览器会丢弃声明，边框/状态色/
       层级对比会全部消失。官方 token 挂在 body[data-ds-dark-theme] 上，暗色模式自动跟随，
       不需要我们写 media query。取值配对（例如按钮填充 + 前景文字）必须成对取，否则会出现
       white-on-white。 */
    const css = `
      .wb-root { display:flex; flex-direction:column; gap:16px; padding:4px 0 24px; max-width:780px; }
      .wb-card { background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); border:1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4)); border-radius:var(--dsw-radius-md, 12px); padding:16px; }
      .wb-title { font-size:15px; font-weight:500; color:var(--dsw-alias-label-primary); margin:0 0 4px; }
      .wb-h3 { font-size:13px; font-weight:500; color:var(--dsw-alias-label-primary); margin:0 0 10px; }
      .wb-desc { font-size:12px; line-height:1.6; color:var(--dsw-alias-label-secondary); margin:0; }
      .wb-label { display:block; font-size:12px; color:var(--dsw-alias-label-secondary); margin:0 0 5px; }
      .wb-input, .wb-textarea { width:100%; box-sizing:border-box; font:inherit; font-size:13px; padding:7px 10px; border-radius:var(--dsw-radius-sm, 8px); border:1px solid var(--dsw-alias-border-l3); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); outline:none; transition:border-color var(--ds-transition-duration-fast, 0.1s); }
      .wb-input:focus, .wb-textarea:focus { border-color:var(--dsw-alias-border-selected); }
      /* 代码字体必须用 --ds-font-family-code：官方栈刻意不带裸 monospace 尾巴，
         否则 Windows 上中文会掉到宋体。 */
      .wb-textarea { min-height:64px; resize:vertical; font-family:var(--ds-font-family-code, ui-monospace, Consolas, monospace); }
      .wb-field { margin-bottom:12px; }
      .wb-grid { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
      .wb-row { display:flex; align-items:center; gap:10px; padding:10px 0; border-bottom:1px solid var(--dsw-alias-border-l2); }
      .wb-row-actions { display:flex; align-items:center; gap:8px; }
      .wb-row:last-child { border-bottom:none; }
      .wb-row-main { flex:1; min-width:0; }
      .wb-row-name { font-size:13px; font-weight:500; color:var(--dsw-alias-label-primary); }
      .wb-row-sub { font-size:11px; color:var(--dsw-alias-label-tertiary); margin-top:2px; }
      .wb-row-quota { margin-top:8px; padding-top:8px; border-top:1px dashed var(--dsw-alias-border-l2); display:flex; flex-direction:column; gap:6px; }
      .wb-row-quota-head { display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:11px; color:var(--dsw-alias-label-tertiary); }
      .wb-link-btn { font:inherit; font-size:11px; padding:0; border:none; background:none; color:var(--dsw-alias-label-secondary); cursor:pointer; text-decoration:underline; }
      .wb-link-btn:disabled { opacity:0.5; cursor:default; }
      .wb-quota-line { display:flex; align-items:center; gap:8px; font-size:12px; color:var(--dsw-alias-label-secondary); }
      .wb-quota-label { min-width:72px; }
      .wb-quota-val { font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); font-weight:500; min-width:42px; }
      .wb-quota-bar { flex:1; max-width:180px; margin-top:0; }
      .wb-quota-err { font-size:11px; color:var(--dsw-alias-state-error-primary); }
      .wb-ledger-head { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; margin-bottom:12px; }
      .wb-ledger-head-actions { display:flex; align-items:center; gap:8px; flex:none; }
      .wb-ledger-updated { font-size:10px; color:var(--dsw-alias-label-tertiary); white-space:nowrap; font-variant-numeric:tabular-nums; }
      .wb-ledger-sub { font-size:11px; line-height:1.5; color:var(--dsw-alias-label-tertiary); margin:3px 0 0; }
      .wb-ledger-tiles { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); gap:10px; }
      .wb-ledger-tile { border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm, 8px); padding:10px 12px; background:var(--dsw-alias-bg-layer-2); min-width:0; }
      .wb-ledger-tile-label { font-size:11px; color:var(--dsw-alias-label-tertiary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .wb-ledger-tile-value { font-size:18px; font-weight:600; line-height:1.25; color:var(--dsw-alias-label-primary); font-variant-numeric:tabular-nums; margin-top:3px; }
      .wb-ledger-tile-sub { font-size:10px; color:var(--dsw-alias-label-tertiary); margin-top:2px; }
      .wb-ledger-tabs { display:inline-flex; padding:2px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l2); }
      .wb-ledger-tab { font:inherit; font-size:11px; padding:4px 12px; border:none; background:transparent; color:var(--dsw-alias-label-secondary); border-radius:999px; cursor:pointer; }
      .wb-ledger-tab.is-active { background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-label-primary-foreground); }
      .wb-ledger-chart { display:flex; align-items:flex-end; gap:4px; padding:10px 2px 0; border-bottom:1px solid var(--dsw-alias-border-l2); margin-top:14px; }
      .wb-ledger-col { flex:1; min-width:0; display:flex; flex-direction:column; align-items:center; gap:4px; cursor:pointer; }
      .wb-ledger-barwrap { height:96px; width:100%; display:flex; align-items:flex-end; justify-content:center; }
      .wb-ledger-bar { width:70%; max-width:22px; min-height:2px; border-radius:3px 3px 0 0; background:var(--dsw-alias-brand-primary); opacity:.45; transition:opacity .12s ease; }
      .wb-ledger-col:hover .wb-ledger-bar { opacity:.75; }
      .wb-ledger-col.is-active .wb-ledger-bar { opacity:1; }
      .wb-ledger-bar.is-empty { opacity:.12; }
      .wb-ledger-x { font-size:9px; color:var(--dsw-alias-label-tertiary); white-space:nowrap; }
      .wb-ledger-col.is-active .wb-ledger-x { color:var(--dsw-alias-label-primary); font-weight:500; }
      .wb-ledger-detail-wrap { margin-top:14px; }
      .wb-ledger-dist-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
      .wb-ledger-tabs-sm { padding:1px; }
      .wb-ledger-tabs-sm .wb-ledger-tab { font-size:10px; padding:2px 9px; }
      .wb-ledger-detail { display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-top:10px; }
      .wb-ledger-panel-title { font-size:11px; color:var(--dsw-alias-label-tertiary); margin-bottom:6px; }
      .wb-ledger-prow { display:flex; align-items:center; gap:6px; font-size:12px; color:var(--dsw-alias-label-secondary); padding:3px 0; }
      .wb-ledger-prow.is-zero { opacity:.55; }
      .wb-ledger-pzero { font-size:10px; color:var(--dsw-alias-label-tertiary); white-space:nowrap; font-variant-numeric:tabular-nums; }
      .wb-ledger-plist, .wb-ledger-mlist { max-height:232px; overflow:auto; padding-right:4px; }
      .wb-ledger-dot { width:8px; height:8px; border-radius:50%; flex:none; }
      .wb-ledger-dot.p0 { background:var(--dsw-alias-brand-primary); }
      .wb-ledger-dot.p1 { background:var(--dsw-alias-state-success-primary); }
      .wb-ledger-dot.p2 { background:var(--dsw-alias-state-warn-primary); }
      .wb-ledger-dot.p3 { background:var(--dsw-alias-state-error-primary); }
      .wb-ledger-dot.p4 { background:var(--dsw-alias-state-success-secondary); }
      .wb-ledger-dot.p5 { background:var(--dsw-alias-state-warn-secondary); }
      .wb-ledger-dot.p6 { background:var(--dsw-alias-label-tertiary); }
      .wb-ledger-dot.p7 { background:var(--dsw-alias-state-business-primary); }
      .wb-ledger-dot.p8 { background:var(--dsw-alias-state-done-primary); }
      .wb-ledger-dot.p9 { background:var(--dsw-alias-state-idle-primary); }
      .wb-ledger-pname { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--dsw-alias-label-primary); }
      .wb-ledger-pval { font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); font-weight:500; }
      .wb-ledger-pshare { font-size:10px; color:var(--dsw-alias-label-tertiary); width:40px; text-align:right; font-variant-numeric:tabular-nums; }
      .wb-ledger-mrow { display:flex; align-items:baseline; justify-content:space-between; gap:8px; font-size:11px; padding:3px 0; }
      .wb-ledger-mname { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--dsw-alias-label-secondary); }
      .wb-ledger-mprov { color:var(--dsw-alias-label-tertiary); }
      .wb-ledger-scroll { max-height:240px; overflow:auto; margin-top:14px; border-top:1px solid var(--dsw-alias-border-l2); }
      .wb-ledger-table { width:100%; border-collapse:collapse; font-size:11px; }
      .wb-ledger-table th { text-align:right; font-weight:500; color:var(--dsw-alias-label-tertiary); padding:6px; border-bottom:1px solid var(--dsw-alias-border-l2); white-space:nowrap; }
      .wb-ledger-table td { text-align:right; padding:6px; color:var(--dsw-alias-label-secondary); border-bottom:1px solid var(--dsw-alias-border-l2); font-variant-numeric:tabular-nums; white-space:nowrap; }
      .wb-ledger-table th:first-child, .wb-ledger-table td:first-child { text-align:left; }
      .wb-ledger-table tbody tr { cursor:pointer; }
      .wb-ledger-table tbody tr:hover td { background:var(--dsw-alias-interactive-bg-hover); }
      .wb-ledger-table tbody tr.is-active td { color:var(--dsw-alias-label-primary); font-weight:500; }
      .wb-btn { font:inherit; font-size:12px; padding:6px 12px; border-radius:var(--dsw-radius-sm, 8px); border:1px solid var(--dsw-alias-border-l3); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); cursor:pointer; text-decoration:none; display:inline-block; line-height:1.4; transition:background-color var(--ds-transition-duration-fast, 0.1s), border-color var(--ds-transition-duration-fast, 0.1s); }
      .wb-btn:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); border-color:var(--dsw-alias-border-l4); }
      .wb-btn:disabled { opacity:0.5; cursor:default; }
      /* 填充与前景必须成对取：brand-primary 在暗色下是浅色，配 #fff 会 white-on-white。 */
      .wb-btn-primary { background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-label-primary-foreground); border-color:transparent; }
      .wb-btn-primary:hover:not(:disabled) { background:var(--dsw-alias-button-primary-fill); border-color:transparent; filter:brightness(1.12); }
      .wb-btn-danger { color:var(--dsw-alias-state-error-primary); }
      .wb-btn-danger:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover-danger); border-color:var(--dsw-alias-state-error-primary); }
      .wb-actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:6px; }
      .wb-msg { font-size:12px; margin-top:8px; line-height:1.5; }
      .wb-ok { color:var(--dsw-alias-state-success-primary); }
      .wb-err { color:var(--dsw-alias-state-error-primary); }
      .wb-tag { font-size:11px; padding:2px 7px; border-radius:999px; border:1px solid var(--dsw-alias-border-l3); color:var(--dsw-alias-label-secondary); margin-left:8px; }
      .wb-details { margin-top:2px; }
      .wb-summary { font-size:13px; font-weight:500; color:var(--dsw-alias-label-secondary); cursor:pointer; }
      .wb-bar { height:5px; border-radius:3px; background:var(--dsw-alias-border-l3); margin-top:4px; overflow:hidden; }
      .wb-bar-fill { height:100%; border-radius:3px; background:var(--dsw-alias-brand-primary); }
      .wb-st { font-size:10px; padding:1px 6px; border-radius:999px; border:1px solid var(--dsw-alias-border-l3); color:var(--dsw-alias-label-secondary); }
      .wb-st-ok { color:var(--dsw-alias-state-success-primary); border-color:var(--dsw-alias-state-success-primary); }
      .wb-st-off { color:var(--dsw-alias-label-tertiary); }
      .wb-pcard { position:relative; background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); border:1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4)); border-radius:var(--dsw-radius-md, 12px); padding:16px; }
      .wb-pcard-on { border-top:2px solid var(--dsw-alias-state-success-primary); }
      .wb-pcard-off { border-top:2px solid var(--dsw-alias-border-l3); }
      .wb-phead { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; }
      .wb-pname { font-size:15px; font-weight:600; color:var(--dsw-alias-label-primary); }
      .wb-psub { font-size:12px; color:var(--dsw-alias-label-secondary); margin-top:3px; }
      .wb-pstats { display:flex; gap:18px; margin-top:12px; font-size:12px; color:var(--dsw-alias-label-secondary); flex-wrap:wrap; }
      .wb-pstats b { font-weight:600; color:var(--dsw-alias-label-primary); font-variant-numeric:tabular-nums; }
      .wb-pcredits { color:var(--dsw-alias-state-success-primary); font-weight:600; }
      .wb-pactions { display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; }
      .wb-fold { margin-top:4px; }
      .wb-fold-toggle { display:inline-flex; align-items:center; gap:4px; font-size:12px; color:var(--dsw-alias-label-secondary); background:none; border:none; cursor:pointer; padding:6px 4px 2px; border-radius:var(--dsw-radius-xs, 4px); transition:color var(--ds-transition-duration-fast, 0.1s), background-color var(--ds-transition-duration-fast, 0.1s); }
      .wb-fold-toggle:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-interactive-bg-hover); }
      .wb-acct-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:10px; margin-top:6px; border:1px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-sm, 8px); background:var(--dsw-alias-bg-layer-1); }
      .wb-acct-name { font-size:13px; font-weight:500; color:var(--dsw-alias-label-primary); }
      /* 徽标底色用官方 state-*-tertiary（亮色是 100 档浅底，暗色是 900 档深底），
         不再用写死的 rgba 透明度 —— 那样在暗色下会发灰。 */
      .wb-badge-today { font-size:11px; padding:2px 8px; border-radius:999px; background:var(--dsw-alias-state-warn-tertiary); color:var(--dsw-alias-state-warn-primary); border:1px solid transparent; }
      .wb-badge-credit { font-size:11px; padding:2px 8px; border-radius:999px; background:var(--dsw-alias-state-success-tertiary); color:var(--dsw-alias-state-success-primary); border:1px solid transparent; }
      .wb-model-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(175px,1fr)); gap:6px; padding:8px 0 2px; }
      .wb-model-chip { display:flex; align-items:center; justify-content:space-between; gap:6px; font-size:11px; padding:5px 8px; border-radius:var(--dsw-radius-sm, 8px); border:1px solid var(--dsw-alias-border-l3); color:var(--dsw-alias-label-secondary); overflow:hidden; }
      .wb-model-chip-id { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
      .wb-model-chip-mult { flex:none; font-size:10px; color:var(--dsw-alias-label-tertiary); font-variant-numeric:tabular-nums; }
      .wb-model-chip-mult.is-free { color:var(--dsw-alias-state-success-primary); }
      .wb-model-chip.is-legacy { color:var(--dsw-alias-label-tertiary); border-style:dashed; }
      .wb-model-chip.is-alias { color:var(--dsw-alias-label-tertiary); }
      .wb-model-group { margin-top:10px; }
      .wb-model-group-head { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; padding-top:8px; border-top:1px solid var(--dsw-alias-border-l2); }
      .wb-model-group:first-child .wb-model-group-head { border-top:none; padding-top:2px; }
      .wb-model-group-title { font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary); }
      .wb-model-group-count { font-size:11px; color:var(--dsw-alias-label-tertiary); font-variant-numeric:tabular-nums; }
      .wb-model-group-hint { font-size:11px; color:var(--dsw-alias-label-tertiary); width:100%; }
      /* 订阅账号卡：与 WorkBuddy 平台卡同一套视觉（顶部状态线 + 名称 + 统计行 + 操作行） */
      .wb-sub-card { position:relative; border:1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4)); border-radius:var(--dsw-radius-md, 12px); padding:16px; background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); }
      .wb-sub-on { border-top:2px solid var(--dsw-alias-state-success-primary); }
      .wb-sub-off { border-top:2px solid var(--dsw-alias-border-l3); opacity:0.75; }
      .wb-sub-title { font-size:13px; font-weight:500; color:var(--dsw-alias-label-primary); margin:4px 0 -6px; }
      .wb-sub-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      .wb-sub-name { font-size:13px; font-weight:600; color:var(--dsw-alias-label-primary); }
      .wb-sub-id { font-size:10px; font-family:var(--ds-font-family-code, ui-monospace, Consolas, monospace); color:var(--dsw-alias-label-tertiary); }
      .wb-plan { font-size:11px; padding:2px 8px; border-radius:999px; border:1px solid var(--dsw-alias-border-l3); color:var(--dsw-alias-label-secondary); }
      .wb-plan-free { border-color:var(--dsw-alias-border-l3); }
      .wb-plan-paid { color:var(--dsw-alias-state-success-primary); border-color:var(--dsw-alias-state-success-primary); }
      .wb-sub-stats { display:flex; gap:16px; flex-wrap:wrap; margin-top:8px; font-size:11px; color:var(--dsw-alias-label-secondary); }
      .wb-sub-stats b { font-weight:600; color:var(--dsw-alias-label-primary); font-variant-numeric:tabular-nums; }
      .wb-sub-actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; }
      .wb-model-list { margin-top:10px; border-top:1px solid var(--dsw-alias-border-l2); }
      .wb-model-row { display:flex; align-items:center; gap:10px; padding:7px 0; border-bottom:1px solid var(--dsw-alias-border-l2); }
      .wb-model-row:last-child { border-bottom:none; }
      .wb-model-main { flex:1; min-width:0; display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; }
      .wb-model-name { font-size:12px; font-weight:500; color:var(--dsw-alias-label-primary); }
      .wb-model-desc { font-size:11px; color:var(--dsw-alias-label-tertiary); }
      .wb-model-state { font-size:10px; padding:1px 7px; border-radius:999px; border:1px solid var(--dsw-alias-border-l3); color:var(--dsw-alias-label-secondary); white-space:nowrap; }
      .wb-model-badges { display:flex; align-items:center; gap:6px; flex-shrink:0; }
      .wb-model-ok { color:var(--dsw-alias-state-success-primary); border-color:var(--dsw-alias-state-success-primary); }
      .wb-model-lock { color:var(--dsw-alias-state-warn-primary); border-color:var(--dsw-alias-state-warn-primary); }
      .wb-model-row.is-locked .wb-model-name, .wb-model-row.is-locked .wb-model-desc { color:var(--dsw-alias-label-tertiary); }
      .wb-sub-note { font-size:11px; line-height:1.6; color:var(--dsw-alias-label-tertiary); margin-top:8px; }
      @media (max-width:560px) { .wb-grid { grid-template-columns:1fr; } }
      @media (max-width:640px) { .wb-ledger-tiles { grid-template-columns:repeat(2, minmax(0, 1fr)); } .wb-ledger-detail { grid-template-columns:1fr; } .wb-ledger-head { flex-wrap:wrap; } }
      @media (prefers-reduced-motion:reduce) { .wb-btn, .wb-input, .wb-textarea, .wb-fold-toggle { transition:none; } }
      /* 回合结尾的额度/用量行：尺寸对齐原生 footer 的图标按钮行，不抢视线。 */
      .wb-tc { display:inline-flex; align-items:center; gap:6px; max-width:100%; height:24px; padding:0 8px; border-radius:999px;
        font-size:12px; line-height:1; color:var(--dsw-alias-label-tertiary); white-space:nowrap; overflow:hidden;
        font-variant-numeric:tabular-nums; transition:background .12s ease; }
      .wb-tc:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-secondary); }
      .wb-tc-sep { flex:none; opacity:.45; }
      .wb-tc-quota { color:var(--dsw-alias-label-secondary); }
      .wb-tc-quota.is-spend { color:var(--dsw-alias-state-warn-primary); }
      .wb-tc-model { min-width:0; overflow:hidden; text-overflow:ellipsis; }
      .wb-tc-ellipsis { overflow:hidden; text-overflow:ellipsis; }
      /* 输入栏左侧的「供应商 + 剩余额度」胶囊：对齐桌面端那种常驻额度条。 */
      .wb-qpill { display:inline-flex; align-items:center; gap:6px; max-width:100%; height:24px; padding:0 8px;
        border-radius:999px; font-size:12px; line-height:1; color:var(--dsw-alias-label-secondary); white-space:nowrap;
        overflow:hidden; font-variant-numeric:tabular-nums; }
      .wb-qpill-dot { flex:none; width:6px; height:6px; border-radius:50%; background:var(--dsw-alias-state-success-primary); }
      .wb-qpill-sep { flex:none; opacity:.45; }
      .wb-qpill-quota { color:var(--dsw-alias-label-tertiary); }
      .wb-qpill-quota.is-low { color:var(--dsw-alias-state-warn-primary); }
    `
    if (typeof document !== 'undefined' && !document.querySelector('style[data-plugin-css="dsh-workbuddy"]')) {
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-workbuddy'
      tag.textContent = css
      document.head.appendChild(tag)
    }

    async function api(path, options) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), options?.timeout ?? 10000)
      try {
        const { timeout, ...rest } = options ?? {}
        const response = await fetch(`${API}${path}`, { ...rest, signal: ctrl.signal })
        const text = await response.text()
        let payload
        try { payload = text ? JSON.parse(text) : {} } catch { payload = { error: text.slice(0, 200) } }
        if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
        return payload
      } finally { clearTimeout(timer) }
    }
    const post = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })

    function Page({ ctx }) {
      const t = useCallback((key) => {
        try {
          const bound = ctx?.locale?.bind?.(NS)
          const value = bound?.(key)
          if (value && value !== key) return value
        } catch { /* locale 未就绪 */ }
        return DICT.zh[key] ?? key
      }, [ctx])

      const [subs, setSubs] = useState([])
      const [candidates, setCandidates] = useState([])
      const [usage, setUsage] = useState(null)
      const [loading, setLoading] = useState(true)
      const [usageLoading, setUsageLoading] = useState(false)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState(null)
      // WorkBuddy 平台卡片：余额查询 / 一键领取 / 续期 / 模型列表
      const [wbCards, setWbCards] = useState({})   // { [realm]: { loggedIn, account, balance, error } }
      const [wbClaims, setWbClaims] = useState({}) // { [realm]: { outcome, credit, at } }
      const [wbModels, setWbModels] = useState({}) // { [realm]: { models, items, error } }
      // 用量总览（会话日志汇总账本）
      const [ledger, setLedger] = useState(null)
      const [ledgerLoading, setLedgerLoading] = useState(false)
      const [ledgerError, setLedgerError] = useState('')
      const [ledgerView, setLedgerView] = useState('day')
      const [ledgerSelDay, setLedgerSelDay] = useState('')
      const [ledgerSelMonth, setLedgerSelMonth] = useState('')
      const [ledgerDistScope, setLedgerDistScope] = useState('period')

      const countByCategory = (items) => {
        const counts = { public: 0, legacy: 0, alias: 0 }
        for (const m of Array.isArray(items) ? items : []) {
          const c = m?.category
          counts[Object.hasOwn(counts, c) ? c : 'public'] += 1
        }
        return counts
      }
      const normalizeWbModels = (data) => {
        const rawItems = Array.isArray(data?.items) ? data.items : null
        const items = (rawItems ?? (data?.models ?? []).map((id) => ({ id, name: id })))
          .map((m) => ({ ...m, category: m?.category ?? 'public' }))
        return {
          models: data?.models ?? items.map((m) => m.id),
          items,
          counts: data?.counts ?? countByCategory(items),
          fromFallback: Boolean(data?.fromFallback),
          error: data?.error ?? null,
        }
      }
      const loadCredits = useCallback(async (realm) => {
        try {
          const data = await api(`/workbuddy/credits?realm=${realm}`)
          setWbCards((prev) => ({ ...prev, [realm]: data }))
        } catch { /* 网络抖动：保留旧数据 */ }
      }, [])
      const loadModels = useCallback(async (realm, force = false) => {
        try {
          const data = await api(`/workbuddy/models?realm=${realm}${force ? '&force=1' : ''}`)
          setWbModels((prev) => ({ ...prev, [realm]: normalizeWbModels(data) }))
        } catch (e) {
          setWbModels((prev) => ({ ...prev, [realm]: { models: [], items: [], counts: countByCategory([]), error: String(e.message ?? e) } }))
        }
      }, [])
      const [wbRefreshing, setWbRefreshing] = useState(null)
      const refreshWbModels = async (realm) => {
        setWbRefreshing(realm); setMsg(null)
        try {
          await post('/workbuddy/refresh', { realm })
          await loadModels(realm, true)
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setWbRefreshing(null) }
      }

      const load = useCallback(async () => {
        setLoading(true); setError('')
        try {
          // 先探版本：前端重新加载了，但 dsh 进程可能是改动前启动的。
          const meta = await api('/meta')
          if (!meta.version || meta.version < 2) {
            setError(t('staleBackend'))
            return
          }
          const [s, d, u, cCn, cGl] = await Promise.all([
            api('/subscriptions'), api('/subscriptions/discover'),
            api('/usage').catch(() => null),
            api('/workbuddy/credits?realm=cn').catch(() => null),
            api('/workbuddy/credits?realm=global').catch(() => null),
          ])
          setSubs(s.accounts ?? [])
          setCandidates((d.candidates ?? []).filter((c) => !c.provider.startsWith('workbuddy')))
          setUsage(u)
          if (cCn) {
            setWbCards((prev) => ({ ...prev, cn: cCn }))
            if (cCn.loggedIn) void loadModels('cn')
          }
          if (cGl) {
            setWbCards((prev) => ({ ...prev, global: cGl }))
            if (cGl.loggedIn) void loadModels('global')
          }
        } catch (e) { setError(String(e.message ?? e)) }
        finally { setLoading(false) }
      }, [t, loadModels])

      useEffect(() => { void load() }, [load])

      const importSub = async (provider) => {
        setBusy(true); setMsg(null)
        try {
          const result = await post('/subscriptions/import', { provider })
          setMsg({ ok: true, text: (t('okImported')).replace('{name}', result.account?.label ?? provider) })
          await load()
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }

      const removeSub = async (account) => {
        setBusy(true); setMsg(null)
        try {
          await api(`/subscriptions/${encodeURIComponent(account.id)}`, { method: 'DELETE' })
          setMsg({ ok: true, text: t('okRemoved') })
          await load()
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }

      // 重新探测套餐与可用模型：升级后解锁高档位型号。
      const [refreshing, setRefreshing] = useState(null)
      const refreshSub = async (account) => {
        setRefreshing(account.id); setMsg(null)
        try {
          const out = await post(`/subscriptions/${encodeURIComponent(account.id)}/refresh`, {})
          if (!out.ok) setMsg({ ok: false, text: out.error ?? t('error') })
          await load()
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setRefreshing(null) }
      }

      // 三家订阅（Codex / Claude / Gemini）一键 OAuth 登录：登录即导入，不用装官方 CLI。
      // Codex / Gemini 是回调模式（点链接等浏览器回来）；Claude 是粘贴模式（授权页显示授权码）。
      const [subLogin, setSubLogin] = useState(null) // { provider, mode, manual, loginUrl }
      const [pasteCode, setPasteCode] = useState('')
      const startSubLogin = async (provider) => {
        setBusy(true); setMsg(null); setPasteCode('')
        try {
          const out = await post('/subscriptions/login', { provider })
          if (!out.ok) { setMsg({ ok: false, text: out.error ?? t('error') }); return }
          setSubLogin({ provider, mode: out.mode, manual: Boolean(out.manual), loginUrl: out.loginUrl })
          setMsg({ ok: true, text: out.manual ? t('oauthLoginManual') : t('oauthLoginStarted') })
          // 直接拉起浏览器，省掉再点一次「打开授权页」；被拦截时下面还有链接可点。
          if (out.loginUrl) {
            try { window.open(out.loginUrl, '_blank', 'noopener,noreferrer') } catch { /* 忽略：留给手动链接 */ }
          }
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }
      const submitPasteCode = async () => {
        if (!subLogin?.provider) return
        setBusy(true); setMsg(null)
        try {
          const out = await post('/subscriptions/login/submit', { provider: subLogin.provider, code: pasteCode })
          if (!out.ok) { setMsg({ ok: false, text: out.error ?? t('error') }); return }
          setSubLogin(null); setPasteCode('')
          setMsg({ ok: true, text: (t('oauthLoginDone')).replace('{name}', out.result?.label ?? subLogin.provider) })
          await load()
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }
      useEffect(() => {
        if (!subLogin || subLogin.manual) return
        const provider = subLogin.provider
        const timer = setInterval(async () => {
          try {
            const st = await api(`/subscriptions/login?provider=${encodeURIComponent(provider)}`)
            if (st.result?.ok) {
              clearInterval(timer); setSubLogin(null)
              setMsg({ ok: true, text: (t('oauthLoginDone')).replace('{name}', st.result.label ?? provider) })
              await load()
            } else if (st.result && !st.result.ok) {
              clearInterval(timer); setSubLogin(null)
              setMsg({ ok: false, text: st.result.error })
              await load()
            }
          } catch { /* 轮询失败忽略，下轮重试 */ }
        }, 2000)
        return () => clearInterval(timer)
      }, [subLogin, t, load])

      // WorkBuddy 国内版 / 国际版：设置页内设备授权登录（复用官方插件同一条流程）
      const [wbLogin, setWbLogin] = useState(null) // { realm, loginUrl }
      const startWbLogin = async (realm) => {
        setBusy(true); setMsg(null)
        try {
          const out = await post('/workbuddy/login', { realm })
          if (!out.ok) { setMsg({ ok: false, text: out.error ?? t('error') }); return }
          setWbLogin({ realm, loginUrl: out.loginUrl })
          setMsg({ ok: true, text: t('wbLoginStarted') })
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }
      useEffect(() => {
        if (!wbLogin) return
        const realm = wbLogin.realm
        const timer = setInterval(async () => {
          try {
            const st = await api(`/workbuddy/login?realm=${encodeURIComponent(realm)}`)
            if (st.result?.ok) {
              clearInterval(timer); setWbLogin(null)
              setMsg({ ok: true, text: (t('wbLoginDone')).replace('{name}', st.result.account?.nickname ?? realm) })
              await load()
            } else if (st.result && !st.result.ok) {
              clearInterval(timer); setWbLogin(null)
              setMsg({ ok: false, text: st.result.error })
              await load()
            }
          } catch { /* 轮询失败忽略，下轮重试 */ }
        }, 2000)
        return () => clearInterval(timer)
      }, [wbLogin, t, load])

      // WorkBuddy 平台卡片：一键领取 / 续期操作
      const claimCredits = async (realm) => {
        setBusy(true); setMsg(null)
        try {
          const out = await post('/workbuddy/claim', { realm })
          if (!out.ok) { setMsg({ ok: false, text: (t('claimFailed')).replace('{m}', out.message ?? '') }); return }
          setWbClaims((prev) => ({ ...prev, [realm]: { outcome: out.outcome, credit: out.credit ?? null, at: Date.now() } }))
          const texts = {
            claimed: out.credit ? (t('claimClaimed')).replace('{n}', out.credit) : t('claimAll'),
            done: out.credit ? (t('claimDone')).replace('{n}', out.credit) : t('claimDone').replace('{n}', '0'),
            inactive: t('claimInactive'),
            ineligible: (t('claimIneligible')).replace('{m}', out.message ?? ''),
          }
          setMsg({ ok: out.outcome === 'claimed' || out.outcome === 'done', text: texts[out.outcome] ?? out.message ?? '' })
          await loadCredits(realm)
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }
      const renewRealm = async (realm) => {
        setBusy(true); setMsg(null)
        try {
          const out = await post('/workbuddy/renew', { realm })
          setMsg(out.ok
            ? { ok: true, text: t('renewOk') }
            : { ok: false, text: (t('renewFail')).replace('{m}', out.message ?? '') })
          if (out.ok) await loadCredits(realm)
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }

      const refreshUsage = async () => {
        setUsageLoading(true)
        try { setUsage(await api('/usage')) }
        catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setUsageLoading(false) }
      }

      const loadLedger = useCallback(async (force = false) => {
        setLedgerLoading(true); setLedgerError('')
        try {
          const out = await api(`/usage/ledger${force ? '?refresh=1' : ''}`, { timeout: 60000 })
          if (out?.ok === false) throw new Error(out.error ?? 'ledger failed')
          setLedger(out)
        } catch (e) {
          setLedgerError(String(e.message ?? e))
        } finally { setLedgerLoading(false) }
      }, [])
      // 会话日志扫描较慢（首次几秒），单独加载，不阻塞设置页其余部分。
      useEffect(() => { void loadLedger(false) }, [loadLedger])

      const [wbFold, setWbFold] = useState({}) // { [realm]: 'accounts' | 'models' | null }
      const toggleFold = (realm, which) => {
        const opening = wbFold[realm] !== which
        setWbFold((prev) => ({ ...prev, [realm]: opening ? which : null }))
        if (opening && which === 'models' && !wbModels[realm]) void loadModels(realm)
      }

      // TRAE / Qoder 平台卡：与上面 WorkBuddy 卡同一套视觉，排在它下面。
      const [idePlatforms, setIdePlatforms] = useState([])
      const [ideLogin, setIdeLogin] = useState(null) // { id, token, loginUrl }
      const [ideFold, setIdeFold] = useState({}) // { [platformId]: 'accounts' | 'models' | null }
      const [ideModels, setIdeModels] = useState({}) // { [platformId]: { models, error } }
      const [ideUsage, setIdeUsage] = useState({})   // { [platformId]: { usage, at, error } }
      const loadIdePlatforms = useCallback(async () => {
        try {
          const data = await api('/ide/platforms')
          setIdePlatforms(data.platforms ?? [])
        } catch { /* 网络抖动：保留旧数据 */ }
      }, [])
      useEffect(() => { void loadIdePlatforms() }, [loadIdePlatforms])

      useEffect(() => {
        if (!ideLogin?.token) return undefined
        let stopped = false
        const poll = async () => {
          try {
            const out = await api(`/ide/login?id=${encodeURIComponent(ideLogin.id)}&token=${encodeURIComponent(ideLogin.token)}`)
            if (stopped) return
            if (out.kind === 'ok') {
              setIdeLogin(null)
              setMsg({ ok: true, text: (t('ideLoginOk')).replace('{n}', out.name ?? out.uid ?? '') })
              await loadIdePlatforms()
              return
            }
            if (out.kind === 'expired') {
              setIdeLogin(null)
              setMsg({ ok: false, text: out.message ?? t('ideLoginExpired') })
            }
          } catch { /* 继续轮询 */ }
        }
        const timer = setInterval(() => { void poll() }, 2500)
        return () => { stopped = true; clearInterval(timer) }
      }, [ideLogin?.token, ideLogin?.id, loadIdePlatforms])

      const startIdeLogin = async (id) => {
        setBusy(true); setMsg(null)
        try {
          const out = await post('/ide/login', { id })
          if (!out.ok) throw new Error(out.error ?? 'unknown')
          setIdeLogin({ id, token: out.token, loginUrl: out.authUrl })
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }
      const loadIdeModels = useCallback(async (id, force = false) => {
        try {
          const data = await api(`/ide/models?id=${encodeURIComponent(id)}${force ? '&force=1' : ''}`)
          const list = (data.models ?? []).map((m) => ({ ...m, category: m?.category ?? 'public' }))
          const counts = data.counts ?? countByCategory(list)
          setIdeModels((prev) => ({ ...prev, [id]: { models: list, counts, error: data.error ?? null } }))
          setIdePlatforms((prev) => prev.map((p) => p.id === id
            ? { ...p, modelCount: list.length || p.modelCount, categoryCounts: counts }
            : p))
        } catch (e) {
          setIdeModels((prev) => ({ ...prev, [id]: { models: [], counts: countByCategory([]), error: String(e.message ?? e) } }))
        }
      }, [])

      const refreshIde = async (id) => {
        setBusy(true); setMsg(null)
        try {
          await post('/ide/refresh', { id })
          setIdeModels((prev) => ({ ...prev, [id]: undefined }))
          await loadIdePlatforms()
          if (ideFold[id] === 'models') void loadIdeModels(id, true)
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }

      const refreshIdeUsage = async (id) => {
        setBusy(true); setMsg(null)
        try {
          const out = await api(`/ide/usage?id=${encodeURIComponent(id)}`)
          if (!out.ok) throw new Error(out.error ?? t('ideUsageFail'))
          setIdeUsage((prev) => ({ ...prev, [id]: { usage: out.usage, at: out.at, error: null } }))
          setIdePlatforms((prev) => prev.map((p) => p.id === id ? { ...p, usage: out.usage } : p))
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }

      const toggleIdeFold = (id, which) => {
        const opening = ideFold[id] !== which
        setIdeFold((prev) => ({ ...prev, [id]: opening ? which : null }))
        if (opening && which === 'models' && !ideModels[id]) {
          void loadIdeModels(id)
        }
      }

      const ideAccountAction = async (id, accountId, action) => {
        setBusy(true); setMsg(null)
        try {
          const out = await post('/ide/accounts', { id, accountId, action })
          if (!out.ok) throw new Error(out.error ?? t('ideActionFail'))
          setMsg({ ok: true, text: t(action === 'activate' ? 'ideSwitched' : action === 'retry' ? 'ideRetried' : 'ideRemoved') })
          setIdeModels((prev) => ({ ...prev, [id]: undefined }))
          await loadIdePlatforms()
        } catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
        finally { setBusy(false) }
      }

      const modelChip = (m) => {
        const item = typeof m === 'string' ? { id: m, name: m, category: 'public' } : m
        const category = item?.category ?? 'public'
        const multiplier = typeof item?.multiplier === 'number' ? item.multiplier : undefined
        const promo = item?.promotion && typeof item.promotion === 'object' ? item.promotion : null
        // 0 倍率有两种：真免费 / 限时免费活动（每日送额度，超出按付费倍率扣）。
        const multText = multiplier === undefined ? ''
          : multiplier === 0 ? t(promo ? 'multiplierFreeNow' : 'multiplierFree')
            : fmtMultiplier(multiplier)
        const titleParts = [item.id, item.name && item.name !== item.id ? item.name : '', multText].filter(Boolean)
        if (promo?.note) titleParts.push(promo.note)
        if (promo?.fallbackMultiplier) titleParts.push(t('promoFallback').replace('{m}', `${fmtMultiplier(promo.fallbackMultiplier)}x`))
        const cls = category === 'legacy' ? ' is-legacy' : category === 'alias' ? ' is-alias' : ''
        const freeCls = multiplier === 0 ? ' is-free' : ''
        return h('span', {
          key: item.id,
          className: `wb-model-chip${cls}`,
          title: titleParts.join(' · '),
        },
          h('span', { className: 'wb-model-chip-id' }, item.id),
          multText && h('span', { className: `wb-model-chip-mult${freeCls}` }, multText))
      }

      // 模型按三分类分组渲染：正式 / 旧版 / 别名，避免把老版本和路由入口混在可用列表里。
      const CATEGORY_ORDER = ['public', 'legacy', 'alias']
      const modelGroups = (items) => {
        const list = Array.isArray(items) ? items : []
        const groups = CATEGORY_ORDER.map((category) => ({
          category,
          title: t({ public: 'catPublic', legacy: 'catLegacy', alias: 'catAlias' }[category]),
          hint: t({ public: 'catHintPublic', legacy: 'catHintLegacy', alias: 'catHintAlias' }[category]),
          models: list.filter((m) => (m?.category ?? 'public') === category),
        })).filter((g) => g.models.length > 0)
        return h('div', {}, groups.map((g) => h('div', { key: g.category, className: 'wb-model-group' },
          h('div', { className: 'wb-model-group-head' },
            h('span', { className: 'wb-model-group-title' }, g.title),
            h('span', { className: 'wb-model-group-count' }, `${g.models.length}`),
            h('span', { className: 'wb-model-group-hint' }, g.hint)),
          h('div', { className: 'wb-model-grid' }, g.models.map(modelChip)))))
      }

      const ideCard = (p) => {
        const on = Boolean(p.connected)
        const waiting = ideLogin?.id === p.id
        const accounts = p.accounts ?? []
        const models = ideModels[p.id]
        const credit = ideUsage[p.id] ? ideUsage[p.id].usage : p.usage
        const payUrl = p.id === 'trae-cn' ? 'https://www.trae.cn/account/subscription'
          : p.id === 'trae-global' ? 'https://www.trae.ai/account/subscription'
            : p.id === 'qoder-cn' ? 'https://qoder.com.cn/pricing' : 'https://qoder.com/pricing'
        return h('div', { key: p.id, className: `wb-pcard ${on ? 'wb-pcard-on' : 'wb-pcard-off'}` },
          h('div', { className: 'wb-phead' },
            h('div', {},
              h('div', { className: 'wb-pname' }, p.label),
              h('div', { className: 'wb-psub' }, `${p.kind === 'trae' ? '字节跳动' : '阿里云'} · ${p.realm}`),
              h('div', { className: 'wb-psub' }, p.hint)),
            h('span', { className: on ? 'wb-st wb-st-ok' : 'wb-st wb-st-off' }, on ? t('connected') : t('notConnected'))),
          h('div', { className: 'wb-pstats' },
            h('span', {}, `${t('cardAccounts')} `, h('b', {}, `${accounts.length ? 1 : 0}/${accounts.length || 1}`)),
            h('span', {}, `${t('cardModels')} `, h('b', {}, on ? String(p.modelCount ?? '—') : '—')),
            credit && h('span', {}, `${credit.label} `, h('b', { className: 'wb-pcredits' }, credit.value))),
          h('div', { className: 'wb-pactions' },
            h('button', {
              className: 'wb-btn wb-btn-primary', disabled: busy || waiting || p.kind !== 'qoder',
              onClick: () => startIdeLogin(p.id),
            }, p.kind === 'trae' ? t('ideAddDesktop') : t('ideAddAccount')),
            on && h('button', { className: 'wb-btn', disabled: busy, onClick: () => refreshIde(p.id) }, t('ideRefreshBtn')),
            on && h('button', { className: 'wb-btn', disabled: busy, onClick: () => refreshIdeUsage(p.id) }, t('ideRefreshUsage')),
            h('a', { className: 'wb-btn', href: payUrl, target: '_blank', rel: 'noreferrer' }, t('upgrade')),
            h('button', { className: 'wb-fold-toggle', onClick: () => toggleIdeFold(p.id, 'accounts') },
              ideFold[p.id] === 'accounts' ? '▾ ' : '▸ ', t('foldAccounts'), ` (${accounts.length})`),
            h('button', { className: 'wb-fold-toggle', onClick: () => toggleIdeFold(p.id, 'models') },
              ideFold[p.id] === 'models' ? '▾ ' : '▸ ', t('foldModels'), on ? ` (${p.modelCount ?? '—'})` : '')),
          waiting && ideLogin?.loginUrl && h('div', { className: 'wb-psub' },
            h('a', { href: ideLogin.loginUrl, target: '_blank', rel: 'noreferrer' }, t('ideLoginOpen')),
            ` · ${t('ideLoginWaiting')}`),
          p.error && h('div', { className: 'wb-psub' }, p.error),
          p.modelError && h('div', { className: 'wb-psub wb-err' }, (t('modelsLoadFail')).replace('{m}', p.modelError)),

          ideFold[p.id] === 'accounts' && (accounts.length === 0
            ? h('div', { className: 'wb-acct-row' }, h('span', { className: 'wb-psub' }, t('noCandidates')))
            : accounts.map((a) => h('div', { key: a.id, className: 'wb-acct-row' },
                h('span', { className: 'wb-acct-name' }, a.name ?? a.uid ?? t('ideAccount')),
                a.uid && h('span', { className: 'wb-psub' }, `${t('ideUid')} ${a.uid}`),
                a.status === 'exhausted' && h('span', { className: 'wb-badge-credit' }, t('ideExhausted')),
                a.active && h('span', { className: 'wb-badge-today' }, t('ideCurrent')),
                h('div', { className: 'wb-row-actions', style: { marginLeft: 'auto' } },
                  !a.active && a.status === 'ok' && h('button', {
                    className: 'wb-btn wb-btn-primary', disabled: busy,
                    onClick: () => ideAccountAction(p.id, a.id, 'activate'),
                  }, t('ideSwitch')),
                  a.status === 'exhausted' && h('button', {
                    className: 'wb-btn', disabled: busy,
                    onClick: () => ideAccountAction(p.id, a.id, 'retry'),
                  }, t('ideRetry')),
                  h('button', {
                    className: 'wb-btn wb-btn-danger', disabled: busy || p.kind === 'trae',
                    title: p.kind === 'trae' ? t('ideDesktopReadonly') : '',
                    onClick: () => ideAccountAction(p.id, a.id, 'remove'),
                  }, t('remove')),
                ),
              ))),

          ideFold[p.id] === 'models' && (
            models && models.models.length > 0
              ? modelGroups(models.models)
              : h('div', { className: 'wb-psub', style: { padding: '6px 0' } },
                  models?.error ? (t('modelsLoadFail')).replace('{m}', models.error) : t('noModels')))
        )
      }

      const wbCard = (realm, meta) => {
        const info = wbCards[realm] ?? {}
        const loggedIn = Boolean(info.loggedIn)
        const balance = info.balance
        const claim = wbClaims[realm]
        const models = wbModels[realm]
        const items = models?.items ?? (models?.models ?? []).map((id) => ({ id, name: id }))
        const isLoggingIn = wbLogin?.realm === realm
        const todayBadge = claim && (claim.outcome === 'claimed' || claim.outcome === 'done') && claim.credit
          ? h('span', { className: 'wb-badge-today' }, (t('claimDone')).replace('{n}', claim.credit))
          : null
        return h('div', { key: realm, className: `wb-pcard ${loggedIn ? 'wb-pcard-on' : 'wb-pcard-off'}` },
          h('div', { className: 'wb-phead' },
            h('div', {},
              h('div', { className: 'wb-pname' }, meta.name),
              h('div', { className: 'wb-psub' }, meta.sub),
              h('div', { className: 'wb-psub' }, meta.hint)),
            h('span', { className: loggedIn ? 'wb-st wb-st-ok' : 'wb-st wb-st-off' }, loggedIn ? t('connected') : t('notConnected'))),
          h('div', { className: 'wb-pstats' },
            h('span', {}, `${t('cardAccounts')} `, h('b', {}, `${loggedIn ? 1 : 0}/1`)),
            h('span', {}, `${t('cardModels')} `, h('b', {}, models ? `${items.length}/${items.length}` : '—')),
            h('span', {}, `${t('cardCredits')} `,
              h('b', { className: 'wb-pcredits' }, balance ? balance.display : '—'))),
          h('div', { className: 'wb-pactions' },
            h('button', { className: 'wb-btn wb-btn-primary', disabled: busy || isLoggingIn, onClick: () => startWbLogin(realm) }, t('addAccount')),
            // 续费 = 打开官方定价 / 支付页
            h('a', { className: 'wb-btn', href: meta.paymentUrl, target: '_blank', rel: 'noreferrer' }, t('upgrade')),
            h('button', { className: 'wb-btn', disabled: busy || !loggedIn, onClick: () => loadCredits(realm) }, t('refreshBalance')),
            h('button', { className: 'wb-btn', disabled: busy || !loggedIn, onClick: () => claimCredits(realm) }, t('claimAll')),
            h('button', {
              className: 'wb-btn', disabled: busy || !loggedIn || wbRefreshing === realm,
              onClick: () => refreshWbModels(realm),
            }, wbRefreshing === realm ? t('wbRefreshing') : t('wbRefreshBtn')),
            h('button', { className: 'wb-fold-toggle', onClick: () => toggleFold(realm, 'accounts') }, wbFold[realm] === 'accounts' ? '▾' : '▸ ', t('foldAccounts'), ` (${loggedIn ? 1 : 0})`),
            h('button', { className: 'wb-fold-toggle', onClick: () => toggleFold(realm, 'models') }, wbFold[realm] === 'models' ? '▾ ' : '▸ ', t('foldModels'), models ? ` (${items.length})` : '')),
          isLoggingIn && wbLogin?.loginUrl && h('div', { className: 'wb-psub' },
            h('a', { href: wbLogin.loginUrl, target: '_blank', rel: 'noreferrer' }, t('wbLoginOpen')),
            ` · ${t('wbLoginWaiting')}`),
          wbFold[realm] === 'accounts' && (loggedIn
            ? h('div', { className: 'wb-acct-row' },
                h('span', { className: 'wb-acct-name' }, info.account?.nickname ?? realm),
                info.account?.loggedInAt && h('span', { className: 'wb-psub' }, (t('signedInAs')).replace('{t}', new Date(info.account.loggedInAt).toLocaleString())),
                info.account?.expiresAt && h('span', { className: 'wb-psub' }, (t('expires')).replace('{t}', new Date(info.account.expiresAt).toLocaleString())),
                todayBadge,
                balance && h('span', { className: 'wb-badge-credit' }, `${t('cardCredits')} ${balance.display}`),
                h('div', { className: 'wb-row-actions', style: { marginLeft: 'auto' } },
                  h('button', { className: 'wb-btn', disabled: busy, onClick: () => renewRealm(realm) }, t('renewToken')),
                  h('a', { className: 'wb-btn', href: meta.paymentUrl, target: '_blank', rel: 'noreferrer' }, t('upgrade')),
                  h('button', { className: 'wb-btn wb-btn-danger', disabled: busy, onClick: async () => {
                    setBusy(true)
                    try { await post('/workbuddy/logout', { realm }); await loadCredits(realm); setMsg({ ok: true, text: t('okRemoved') }) }
                    catch (e) { setMsg({ ok: false, text: String(e.message ?? e) }) }
                    finally { setBusy(false) }
                  } }, t('logout'))))
            : h('div', { className: 'wb-acct-row' }, h('span', { className: 'wb-psub' }, t('noCandidates')))),
          wbFold[realm] === 'models' && (
            models && items.length > 0
              ? h('div', {},
                  models.fromFallback && h('div', { className: 'wb-psub', style: { marginTop: '6px' } }, t('modelsFallback')),
                  modelGroups(items))
              : h('div', { className: 'wb-psub', style: { padding: '6px 0' } },
                  models?.error ? (t('modelsLoadFail')).replace('{m}', models.error) : t('noModels'))),
        )
      }

      // 订阅账号卡：与上面 WorkBuddy 平台卡同一套布局（状态线 / 名称+套餐 / 统计 / 操作 / 模型清单）。
      const subCard = (account) => {
        const list = Array.isArray(account.modelList) ? account.modelList : []
        const usable = list.filter((m) => !m.locked)
        const locked = list.filter((m) => m.locked)
        const planLabel = account.planLabel || t('planUnknown')
        const paidPlan = account.plan && account.plan !== 'free'
        const isRefreshing = refreshing === account.id
        const upgradeUrl = account.provider === 'claude' ? 'https://claude.ai/upgrade'
          : account.provider === 'codex' ? 'https://chatgpt.com/pricing' : null
        return h('div', { key: account.id, className: `wb-sub-card ${account.enabled === false ? 'wb-sub-off' : 'wb-sub-on'}` },
          h('div', { className: 'wb-sub-head' },
            h('span', { className: 'wb-sub-name' }, account.label),
            h('span', { className: `wb-plan ${paidPlan ? 'wb-plan-paid' : 'wb-plan-free'}` }, `${t('planTag')} ${planLabel}`),
            h('span', { className: 'wb-sub-id' }, `sub:${account.id.slice(0, 8)}`)),
          h('div', { className: 'wb-sub-stats' },
            h('span', {}, (t('usableCount')).replace('{a}', String(usable.length)).replace('{b}', String(list.length))),
            account.expiresAt && h('span', {}, (t('expires')).replace('{t}', new Date(account.expiresAt).toLocaleString())),
            account.probedAt && h('span', {}, (t('probedAt')).replace('{t}', new Date(account.probedAt).toLocaleString()))),
          h('div', { className: 'wb-sub-actions' },
            h('button', {
              className: 'wb-btn', disabled: busy || isRefreshing,
              onClick: () => refreshSub(account),
            }, isRefreshing ? t('refreshingModels') : t('refreshModels')),
            upgradeUrl && locked.length > 0 && h('a', { className: 'wb-btn', href: upgradeUrl, target: '_blank', rel: 'noreferrer' }, t('upgradePlan')),
            h('button', { className: 'wb-btn wb-btn-danger', disabled: busy, onClick: () => removeSub(account) }, t('remove'))),
          list.length === 0
            ? h('div', { className: 'wb-sub-note' }, t('modelsEmpty'))
            : h('div', { className: 'wb-model-list' }, [...usable, ...locked].map((m) => h('div', {
                key: m.id,
                className: `wb-model-row${m.locked ? ' is-locked' : ''}`,
              },
                h('div', { className: 'wb-model-main' },
                  h('span', { className: 'wb-model-name' }, m.name || m.id),
                  m.description && h('span', { className: 'wb-model-desc' }, m.description)),
                h('div', { className: 'wb-model-badges' },
                  h('span', {
                    className: `wb-model-state ${m.locked ? 'wb-model-lock' : 'wb-model-ok'}`,
                  }, m.locked ? (t('modelLocked')).replace('{t}', m.tier === 'max' ? 'Max' : 'Pro') : t('modelUsable')))))),
          account.provider === 'claude' && locked.length > 0 &&
            h('div', { className: 'wb-sub-note' }, t('planLockedHint')),
        )
      }

      /* ── 用量总览卡片：已导入 Agent 的每日 / 每月 token 汇总清单 ── */
      const renderLedger = () => {
        const rows = Array.isArray(ledger?.rows) ? ledger.rows : []
        const buckets = ledgerBuckets(rows)
        const totals = buckets.totals
        const todayKey = ledgerDateKey(new Date())
        const monthKey = todayKey.slice(0, 7)
        const todayBucket = buckets.daily.find((b) => b.key === todayKey)
        const monthBucket = buckets.monthly.find((b) => b.key === monthKey)
        const list = ledgerView === 'month' ? buckets.monthly : buckets.daily
        const series = ledgerSeries(buckets, ledgerView)
        const latestKey = list[list.length - 1]?.key ?? ''
        const preferredKey = ledgerView === 'month' ? monthKey : todayKey
        const fallbackKey = list.some((b) => b.key === preferredKey) ? preferredKey : latestKey
        const pickedKey = ledgerView === 'month' ? ledgerSelMonth : ledgerSelDay
        const activeKey = pickedKey && list.some((b) => b.key === pickedKey) ? pickedKey : fallbackKey
        const active = list.find((b) => b.key === activeKey) ?? null
        const maxTokens = series.reduce((max, item) => Math.max(max, item.totalTokens), 0)
        const hitRate = (bucket) => ledgerHitRate(bucket)
        // 订阅账号在日志里是 sub:<accountId>，用设置页已加载的订阅列表映射回账号名
        // （Claude Pro / Max、Antigravity（反重力）、ChatGPT / Codex），比统一显示「订阅」清楚。
        const subLabels = new Map((Array.isArray(subs) ? subs : []).map((a) => [`sub:${a.id}`, a.label || `sub:${String(a.id).slice(0, 8)}`]))
        const tile = (label, value, sub) => h('div', { key: label, className: 'wb-ledger-tile' },
          h('div', { className: 'wb-ledger-tile-label' }, label),
          h('div', { className: 'wb-ledger-tile-value' }, value),
          sub && h('div', { className: 'wb-ledger-tile-sub' }, sub))

        const body = () => {
          if (ledgerError && !ledger) return h('p', { className: 'wb-desc wb-err' }, ledgerError)
          if (!ledger) return h('p', { className: 'wb-desc' }, ledgerLoading ? t('ledgerLoading') : t('loading'))
          if (rows.length === 0) return h('p', { className: 'wb-desc' }, t('ledgerEmpty'))
          return [
            h('div', { key: 'tiles', className: 'wb-ledger-tiles' },
              tile(t('ledgerToday'), fmtBigTokens(todayBucket?.totalTokens ?? 0), `${todayBucket?.requests ?? 0} ${t('ledgerReqUnit')}`),
              tile(t('ledgerThisMonth'), fmtBigTokens(monthBucket?.totalTokens ?? 0), `${monthBucket?.requests ?? 0} ${t('ledgerReqUnit')}`),
              tile(t('ledgerAll'), fmtBigTokens(totals.totalTokens), `${totals.requests} ${t('ledgerReqUnit')}`),
              tile(t('ledgerCacheHit'), hitRate(totals), `${fmtBigTokens(totals.cacheReadTokens)} / ${fmtBigTokens(totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens)}`)),
            h('div', { key: 'chart', className: 'wb-ledger-chart' }, series.map((item) => {
              const height = item.totalTokens > 0 && maxTokens > 0
                ? Math.max(2, Math.round((item.totalTokens / maxTokens) * 96)) : 0
              const label = ledgerView === 'month' ? `${Number(item.key.slice(5))}月` : item.key.slice(5)
              const select = () => {
                if (ledgerView === 'month') setLedgerSelMonth(item.key)
                else setLedgerSelDay(item.key)
              }
              return h('div', {
                key: item.key,
                className: `wb-ledger-col${item.key === activeKey ? ' is-active' : ''}`,
                title: `${item.key} · ${item.totalTokens.toLocaleString()} tokens`,
                onClick: select,
              },
                h('div', { className: 'wb-ledger-barwrap' },
                  h('div', {
                    className: `wb-ledger-bar${item.totalTokens === 0 ? ' is-empty' : ''}`,
                    style: { height: `${height}px` },
                  })),
                h('div', { className: 'wb-ledger-x' }, label))
            })),
            active
              ? (() => {
                  const distScope = ledgerDistScope === 'cumulative' ? 'cumulative' : 'period'
                  const cumulative = distScope === 'cumulative'
                  const distProviders = ledgerDistProviders(totals, active, distScope)
                  const distModels = ledgerDistModels(totals, active, distScope)
                  return h('div', { key: 'detail', className: 'wb-ledger-detail-wrap' },
                    h('div', { className: 'wb-ledger-dist-head' },
                      h('span', { className: 'wb-ledger-panel-title', style: { marginBottom: 0 } }, cumulative ? t('ledgerScopeAll') : active.key),
                      h('div', { className: 'wb-ledger-tabs wb-ledger-tabs-sm' },
                        h('button', {
                          className: `wb-ledger-tab${distScope === 'period' ? ' is-active' : ''}`,
                          onClick: () => setLedgerDistScope('period'),
                        }, t('ledgerScopePeriod')),
                        h('button', {
                          className: `wb-ledger-tab${distScope === 'cumulative' ? ' is-active' : ''}`,
                          onClick: () => setLedgerDistScope('cumulative'),
                        }, t('ledgerScopeAll')))),
                    h('div', { className: 'wb-ledger-detail' },
                      h('div', {},
                        h('div', { className: 'wb-ledger-panel-title' }, `${t('ledgerByProvider')} · ${distProviders.length}`),
                        h('div', { className: 'wb-ledger-plist' }, distProviders.map(({ provider, bucket, cum, total, zero }) => {
                          const share = total > 0 ? Math.round((bucket.totalTokens / total) * 100) : 0
                          return h('div', {
                            key: provider,
                            className: `wb-ledger-prow${zero ? ' is-zero' : ''}`,
                            title: `${bucket.requests} ${t('ledgerReqUnit')} · ${t('ledgerInput')} ${bucket.inputTokens.toLocaleString()} · ${t('ledgerOutput')} ${bucket.outputTokens.toLocaleString()} · ${t('ledgerCacheHit')} ${hitRate(bucket)}`,
                          },
                            h('span', { className: `wb-ledger-dot ${ledgerProviderClass(provider)}` }),
                            h('span', { className: 'wb-ledger-pname' }, ledgerProviderLabel(provider, t, subLabels)),
                            h('span', { className: 'wb-ledger-pval' }, fmtBigTokens(bucket.totalTokens)),
                            zero && h('span', { className: 'wb-ledger-pzero' }, `${t('ledgerScopeAll')} ${fmtBigTokens(cum.totalTokens)}`),
                            !zero && h('span', { className: 'wb-ledger-pshare' }, `${share}%`))
                        }))),
                      h('div', {},
                        h('div', { className: 'wb-ledger-panel-title' }, `${t('ledgerByModel')} · ${distModels.length}`),
                        h('div', { className: 'wb-ledger-mlist' }, distModels.map((item) => h('div', { key: `${item.provider}\u0000${item.model}`, className: 'wb-ledger-mrow' },
                          h('span', { className: 'wb-ledger-mname' },
                            item.model,
                            h('span', { className: 'wb-ledger-mprov' }, ` · ${ledgerProviderLabel(item.provider, t, subLabels)}`)),
                          h('span', { className: 'wb-ledger-pval', title: `${item.totalTokens.toLocaleString()} tokens` }, fmtBigTokens(item.totalTokens))))))))
                })()
              : h('p', { key: 'nodata', className: 'wb-desc', style: { marginTop: '10px' } }, t('ledgerNoData')),
            h('div', { key: 'table', className: 'wb-ledger-scroll' },
              h('table', { className: 'wb-ledger-table' },
                h('thead', {}, h('tr', {},
                  h('th', {}, ledgerView === 'month' ? t('ledgerMonth') : t('ledgerDay')),
                  h('th', {}, t('ledgerRequests')),
                  h('th', {}, t('ledgerInput')),
                  h('th', {}, t('ledgerOutput')),
                  h('th', {}, t('ledgerCacheHit')),
                  h('th', {}, t('ledgerTotal')))),
                h('tbody', {}, [...list].reverse().map((bucket) => {
                  const select = () => {
                    if (ledgerView === 'month') setLedgerSelMonth(bucket.key)
                    else setLedgerSelDay(bucket.key)
                  }
                  return h('tr', {
                    key: bucket.key,
                    className: bucket.key === activeKey ? 'is-active' : '',
                    onClick: select,
                  },
                    h('td', {}, bucket.key),
                    h('td', {}, String(bucket.requests)),
                    h('td', {}, fmtBigTokens(bucket.inputTokens)),
                    h('td', {}, fmtBigTokens(bucket.outputTokens)),
                    h('td', {}, hitRate(bucket)),
                    h('td', { title: `${bucket.totalTokens.toLocaleString()} tokens` }, fmtBigTokens(bucket.totalTokens)))
                })))),
          ]
        }

        return h('div', { className: 'wb-card wb-ledger' },
          h('div', { className: 'wb-ledger-head' },
            h('div', {},
              h('h2', { className: 'wb-title', style: { marginBottom: 0 } }, t('ledgerTitle')),
              h('p', { className: 'wb-ledger-sub' }, t('ledgerHint'))),
            h('div', { className: 'wb-ledger-head-actions' },
              ledger.generatedAt && h('span', { className: 'wb-ledger-updated' }, (t('ledgerUpdated')).replace('{t}', new Date(ledger.generatedAt).toLocaleTimeString())),
              h('div', { className: 'wb-ledger-tabs' },
                h('button', {
                  className: `wb-ledger-tab${ledgerView === 'day' ? ' is-active' : ''}`,
                  onClick: () => setLedgerView('day'),
                }, t('ledgerDaily')),
                h('button', {
                  className: `wb-ledger-tab${ledgerView === 'month' ? ' is-active' : ''}`,
                  onClick: () => setLedgerView('month'),
                }, t('ledgerMonthly'))),
              h('button', { className: 'wb-btn', disabled: ledgerLoading, onClick: () => loadLedger(true) }, ledgerLoading ? '…' : t('ledgerRefresh')))),
          ledgerError && ledger && h('p', { className: 'wb-desc wb-err' }, ledgerError),
          body())
      }

      if (loading) return h('div', { className: 'wb-root' }, h('div', { className: 'wb-desc' }, t('loading')))

      return h('div', { className: 'wb-root' },
        h('div', { className: 'wb-card' },
          h('h2', { className: 'wb-title' }, t('title')),
          h('p', { className: 'wb-desc' }, t('intro')),
        ),
        renderLedger(),
        error && h('div', { className: 'wb-card' }, h('div', { className: 'wb-msg wb-err' }, (t('error')).replace('{e}', error))),

        wbCard('cn', { name: 'WorkBuddy 国内版', sub: '腾讯 · copilot.tencent.com', hint: t('hintCn'), paymentUrl: 'https://www.workbuddy.cn/pricing' }),
        wbCard('global', { name: 'WorkBuddy 国际版', sub: '腾讯 · workbuddy.ai', hint: t('hintGl'), paymentUrl: 'https://www.workbuddy.ai/pricing' }),
        idePlatforms.map(ideCard),
        h('div', { className: 'wb-card' }, h('p', { className: 'wb-desc' }, t('creditHint'))),

        h('div', { className: 'wb-card' },
          h('h3', { className: 'wb-h3' }, t('step1'),
            h('button', { className: 'wb-btn', style: { marginLeft: '12px' }, disabled: busy, onClick: load }, t('discover'))),
          candidates.length === 0
            ? h('p', { className: 'wb-desc' }, t('noCandidates'))
            : candidates.map(c => {
                const badge = c.imported ? t('imported')
                  : c.status === 'missing' ? t('notLoggedIn')
                  : c.status === 'invalid' ? t('invalid')
                  : c.kind === 'builtin' ? t('builtin')
                  : t('detected')
                const oauthProvider = ['codex', 'claude', 'gemini'].includes(c.provider)
                const wbRealm = c.provider === 'workbuddy-cn' ? 'cn' : c.provider === 'workbuddy-global' ? 'global' : null
                const isLoggingIn = (subLogin?.provider === c.provider) || (wbLogin?.realm === wbRealm)
                // Claude 的订阅额度直接并入这一行，不再单独占一节「用量与额度」。
                const claudeQuota = c.provider === 'claude'
                  ? (usage?.providers ?? []).find((p) => p.id === 'claude')
                  : null
                return h('div', { key: c.provider, className: 'wb-row' },
                  h('div', { className: 'wb-row-main' },
                    h('div', { className: 'wb-row-name' }, c.label,
                      subLogin?.provider === c.provider && h('span', { className: 'wb-tag' }, t('oauthLoginWaiting'))),
                    h('div', { className: 'wb-row-sub' },
                      [c.account, c.note, c.expiresAt ? `valid until ${new Date(c.expiresAt).toLocaleDateString()}` : '']
                        .filter(Boolean).join(' · ')),
                    claudeQuota?.status === 'ok' && h('div', { className: 'wb-row-quota' },
                      h('div', { className: 'wb-row-quota-head' },
                        h('span', {}, t('usageInlineTitle')),
                        h('button', { className: 'wb-link-btn', disabled: usageLoading, onClick: refreshUsage }, usageLoading ? '…' : t('usageRefresh'))),
                      (claudeQuota.items ?? []).map((it) => {
                        const pct = it.kind === 'used' && typeof it.value === 'number'
                          ? Math.max(0, Math.min(100, it.value)) : null
                        const display = typeof it.value === 'number'
                          ? `${Number.isInteger(it.value) ? it.value : it.value.toFixed(2)} ${it.unit ?? ''}`.trim()
                          : '—'
                        const reset = it.resetsAt ? t('usageReset').replace('{t}', new Date(it.resetsAt).toLocaleString()) : ''
                        return h('div', { key: it.label, className: 'wb-quota-line', title: reset || undefined },
                          h('span', { className: 'wb-quota-label' }, it.label),
                          h('span', { className: 'wb-quota-val' }, display),
                          pct !== null && h('div', { className: 'wb-bar wb-quota-bar' },
                            h('div', { className: 'wb-bar-fill', style: { width: `${pct}%` } })))
                      })),
                    claudeQuota?.status === 'error' && h('div', { className: 'wb-row-quota' },
                      h('div', { className: 'wb-row-quota-head' },
                        h('span', { className: 'wb-quota-err' }, `${t('usageError')}：${claudeQuota.reason ?? ''}`),
                        h('button', { className: 'wb-link-btn', disabled: usageLoading, onClick: refreshUsage }, usageLoading ? '…' : t('usageRefresh'))))),
                  h('div', { className: 'wb-row-actions' },
                    // OAuth 一键登录：未登录（或凭据异常）时给；已接入的不再重复给，
                    // 否则看起来像「登录没生效」。
                    oauthProvider && !c.imported && (c.status === 'missing' || c.status === 'invalid') && h('button', {
                      className: 'wb-btn wb-btn-primary', disabled: busy || isLoggingIn,
                      onClick: () => startSubLogin(c.provider),
                    }, t('oauthLoginBtn')),
                    // WorkBuddy 国内/国际版：设备授权登录（本机 CLI 登录态之外的第二条路）
                    wbRealm && h('button', {
                      className: 'wb-btn', disabled: busy || isLoggingIn,
                      onClick: () => startWbLogin(wbRealm),
                    }, t('wbLoginBtn')),
                    c.importable === false
                      ? h('button', { className: 'wb-btn', disabled: true }, badge)
                      : h('button', {
                          className: 'wb-btn wb-btn-primary', disabled: busy || c.imported,
                          onClick: () => importSub(c.provider),
                        }, c.imported ? t('imported') : t('import')),
                  ),
                )
              }),
          // 回调模式（三家默认）：给授权链接；粘贴模式（仅 Claude 端口被占时的兜底）：先给链接再给输入框
          subLogin && h('div', { className: 'wb-row-sub', style: { display: 'block', marginTop: '6px' } },
            subLogin.manual
              ? h('div', {},
                  h('div', { style: { marginBottom: '6px' } },
                    h('a', { href: subLogin.loginUrl, target: '_blank', rel: 'noreferrer' }, t('oauthLoginOpen')),
                    ` · ${t('oauthLoginManual')}`),
                  h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                    h('input', {
                      className: 'wb-input', style: { flex: '1', minWidth: '240px' },
                      placeholder: t('oauthLoginPastePh'), value: pasteCode,
                      onChange: (e) => setPasteCode(e.target.value),
                      onKeyDown: (e) => { if (e.key === 'Enter' && pasteCode.trim()) void submitPasteCode() },
                    }),
                    h('button', { className: 'wb-btn wb-btn-primary', disabled: busy || !pasteCode.trim(), onClick: submitPasteCode }, t('oauthLoginSubmit')),
                  ),
                )
              : h('span', {},
                  h('a', { href: subLogin.loginUrl, target: '_blank', rel: 'noreferrer' }, t('oauthLoginOpen')),
                  ` · ${t('oauthLoginWaiting')}`),
          ),
        ),

        h('h3', { className: 'wb-sub-title' }, t('step2')),
        subs.length === 0
          ? h('div', { className: 'wb-card' }, h('p', { className: 'wb-desc' }, t('emptySubs')))
          : subs.map(subCard),

        h('div', { className: 'wb-card' }, h('p', { className: 'wb-desc' }, t('apiKeyHint'))),

        msg && h('div', { className: `wb-msg ${msg.ok ? 'wb-ok' : 'wb-err'}` }, msg.text),
        h('div', { className: 'wb-card' }, h('p', { className: 'wb-desc' }, `${t('note')}: ${t('reload')}`)),
      )
    }

    /* ── 回合结尾的额度/用量行 ─────────────────────────────────────────
       挂在原生 `conversation.chat.turnTail` 上：这个 slot 渲染在一条回复的
       操作行（👍👎🔊）之前，和 dsh 自带的「共消耗」胶囊同一行，所以看起来
       就是会话结尾的一行小字。

       数据分两半：
         用量（模型 / token / 缓存命中）来自 dsh 自己的 turn 投影
         `turn.data.get('turn-tail').tokenUsage`，零额外请求、天然精确；
         额度来自 /turn-cost（余额快照差值），查不到就整段不显示，不编数字。
    ─────────────────────────────────────────────────────────────────── */

    // 我们接进来的 provider：WorkBuddy 国内/国际、TRAE、Qoder、订阅账号（sub:<id>）。
    // 首尾都锚定，免得 workbuddy-x 这种别人的路由被误认。
    const OUR_PROVIDER = /^(?:workbuddy(?:-global)?|trae-(?:cn|global)|qoder-(?:cn|global)|sub:.+)$/
    const isOurProvider = (provider) => typeof provider === 'string' && OUR_PROVIDER.test(provider)

    const fmtTokens = (n) => {
      if (!Number.isFinite(n) || n < 0) return ''
      if (n < 1000) return String(n)
      if (n < 10_000) return `${(n / 1000).toFixed(1)}K`
      if (n < 1_000_000) return `${Math.round(n / 1000)}K`
      return `${(n / 1_000_000).toFixed(1)}M`
    }

    const fmtAmount = (n) => {
      if (!Number.isFinite(n)) return ''
      if (Number.isInteger(n)) return String(n)
      return n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
    }

    /** 大数字缩写（用量总览用）：1.2K / 3.4M / 1.08B。 */
    function fmtBigTokens(n) {
      if (!Number.isFinite(n) || n < 0) return '—'
      if (n < 1000) return String(Math.round(n))
      const trim = (value) => value.toFixed(2).replace(/\.?0+$/, '')
      if (n < 1_000_000) return `${trim(n / 1000)}K`
      if (n < 1_000_000_000) return `${trim(n / 1_000_000)}M`
      return `${trim(n / 1_000_000_000)}B`
    }

    /** 上游倍率 → 展示文本（4.34 → '4.34x'，1 → '1x'）；0 由调用方显示「免费」。 */
    function fmtMultiplier(multiplier) {
      const n = Number(multiplier)
      if (!Number.isFinite(n) || n < 0) return ''
      return `${String(Number(n.toFixed(4)))}x`
    }

    /** 本地时区的 YYYY-MM-DD（与后端 usage-ledger 的切日口径一致）。 */
    function ledgerDateKey(date) {
      const d = date instanceof Date ? date : new Date(date)
      const y = d.getFullYear()
      const m = String(d.getMonth() + 1).padStart(2, '0')
      const day = String(d.getDate()).padStart(2, '0')
      return `${y}-${m}-${day}`
    }

    /**
     * 把后端账本的 rows 折成「每日 / 每月」桶，并附带按 provider、按模型的分组。
     * 纯函数，便于单测。
     */
    function ledgerBuckets(rows) {
      const dayMap = new Map()
      const monthMap = new Map()
      const blank = () => ({ requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 })
      const newBucket = (key) => ({ key, ...blank(), byProvider: {}, byModel: {} })
      const addInto = (target, row) => {
        target.requests += row.requests ?? 0
        target.inputTokens += row.inputTokens ?? 0
        target.outputTokens += row.outputTokens ?? 0
        target.cacheReadTokens += row.cacheReadTokens ?? 0
        target.cacheWriteTokens += row.cacheWriteTokens ?? 0
        target.totalTokens += row.totalTokens ?? 0
      }
      const addToBucket = (bucket, row) => {
        addInto(bucket, row)
        const provider = row.provider ?? 'unknown'
        if (!bucket.byProvider[provider]) bucket.byProvider[provider] = blank()
        addInto(bucket.byProvider[provider], row)
        const modelKey = `${provider}\u0000${row.model ?? ''}`
        if (!bucket.byModel[modelKey]) bucket.byModel[modelKey] = { provider, model: row.model ?? '(unknown)', ...blank() }
        addInto(bucket.byModel[modelKey], row)
      }
      const totals = newBucket('total')
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row.date !== 'string') continue
        let day = dayMap.get(row.date)
        if (!day) { day = newBucket(row.date); dayMap.set(row.date, day) }
        addToBucket(day, row)
        const monthKey = row.date.slice(0, 7)
        let month = monthMap.get(monthKey)
        if (!month) { month = newBucket(monthKey); monthMap.set(monthKey, month) }
        addToBucket(month, row)
        addToBucket(totals, row)
      }
      const byKey = (a, b) => a.key.localeCompare(b.key)
      return {
        daily: [...dayMap.values()].sort(byKey),
        monthly: [...monthMap.values()].sort(byKey),
        totals,
      }
    }

    /**
     * 分布列表（按 Agent）：始终覆盖账本里的全部供应商，不会因为所选时段没用到某个
     * 供应商就把它藏起来。period 模式下本时段为 0 的供应商仍保留（标记 zero，展示累计值）；
     * cumulative 模式下直接按累计用量排序。
     */
    function ledgerDistProviders(totals, active, scope) {
      const cumulative = scope === 'cumulative'
      const all = totals?.byProvider ?? {}
      const period = active?.byProvider ?? {}
      const zero = { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }
      return Object.keys(all)
        .map((provider) => ({
          provider,
          bucket: cumulative ? all[provider] : (period[provider] ?? zero),
          cum: all[provider],
          total: cumulative ? (totals?.totalTokens ?? 0) : (active?.totalTokens ?? 0),
          zero: !cumulative && !period[provider],
        }))
        .sort((a, b) => (b.bucket.totalTokens - a.bucket.totalTokens) || (b.cum.totalTokens - a.cum.totalTokens))
    }

    /** 分布列表（按模型）：不做 Top N 截断；period 模式列出本时段全部模型，cumulative 列出历史全部模型。 */
    function ledgerDistModels(totals, active, scope) {
      const source = scope === 'cumulative' ? totals?.byModel : active?.byModel
      return Object.values(source ?? {}).sort((a, b) => b.totalTokens - a.totalTokens)
    }

    /** 图表序列：日视图补全最近 14 天，月视图补全最近 12 个月（缺的记 0）。 */
    function ledgerSeries(buckets, view) {
      const list = view === 'month' ? buckets.monthly : buckets.daily
      if (list.length === 0) return []
      const map = new Map(list.map((b) => [b.key, b]))
      const series = []
      if (view === 'month') {
        const [year, month] = list[list.length - 1].key.split('-').map(Number)
        for (let i = 11; i >= 0; i -= 1) {
          const d = new Date(year, month - 1 - i, 1)
          const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
          series.push({ key, totalTokens: map.get(key)?.totalTokens ?? 0 })
        }
      } else {
        const [year, month, day] = list[list.length - 1].key.split('-').map(Number)
        for (let i = 13; i >= 0; i -= 1) {
          const d = new Date(year, month - 1, day - i)
          const key = ledgerDateKey(d)
          series.push({ key, totalTokens: map.get(key)?.totalTokens ?? 0 })
        }
      }
      return series
    }

    function ledgerProviderClass(provider) {
      if (typeof provider === 'string' && provider.startsWith('sub:')) return 'p6'
      switch (provider) {
        case 'workbuddy': return 'p0'
        case 'workbuddy-global': return 'p1'
        case 'trae-cn': return 'p2'
        case 'trae-global': return 'p3'
        case 'qoder-cn': return 'p4'
        case 'qoder-global': return 'p5'
        case 'deepseek-account': return 'p7'
        case 'ccr1': return 'p8'
        default: return 'p9'
      }
    }

    function ledgerProviderLabel(provider, t, subLabels) {
      if (typeof provider === 'string' && provider.startsWith('sub:')) {
        const label = subLabels?.get?.(provider)
        if (label) return label
      }
      return providerLabel(provider, t) || String(provider ?? 'unknown')
    }

    /**
     * 账本缓存命中率：分母是提示侧总量（未缓存输入 + 缓存读 + 缓存写）。
     * 不能直接拿 cacheReadTokens / inputTokens：不同上游的 inputTokens 口径不同，
     * DeepSeek 官方账号的 inputTokens 不含缓存命中，直接相除会算出几千 %。
     */
    function ledgerHitRate(bucket) {
      if (!bucket) return '—'
      const prompt = (bucket.inputTokens ?? 0) + (bucket.cacheReadTokens ?? 0) + (bucket.cacheWriteTokens ?? 0)
      const pct = fmtHitPercent(bucket.cacheReadTokens ?? 0, prompt)
      return pct === null ? '—' : `${pct}%`
    }

    /**
     * 命中率格式化：**只有恰好命中才允许出现 100**。
     *
     * 直接四舍五入是有害的：实测 2,822 个可显示轮次里 61.3% 落在
     * 99.5%–99.98%，`Math.round` 会把它们统统印成「命中 100%」，而真正
     * 恰好 100% 的轮次是 0 个 —— 等于每轮都在虚报「缓存全中」，把唯一
     * 值得看的那个数字抹平了。
     *
     * 所以照 dsh 原生胶囊的做法：逼近 100 时自动加小数位，直到能看出
     * 「没满」为止；并且一律向下取整，宁可少报也绝不虚报。
     *
     * @param {number} read 命中 token
     * @param {number} prompt 总 prompt token（= total - output）
     * @returns {string|null} 例如 `80` / `99.9` / `99.98` / `100`
     */
    function fmtHitPercent(read, prompt) {
      if (!Number.isFinite(read) || !Number.isFinite(prompt) || prompt <= 0) return null
      if (read >= prompt) return '100'
      const exact = (read / prompt) * 100
      // 从一位小数开始（与 dsh 原生胶囊一致），四舍五入；
      // 一旦它被舍成 100 就加一位，直到能看出「没满」。
      for (let places = 1; places <= 2; places += 1) {
        const scale = 10 ** places
        const rounded = Math.round(exact * scale) / scale
        if (rounded < 100) return String(rounded)
      }
      // 两位小数还满 100：缺口小于 0.005 个百分点，向下取一位，绝不虚报。
      return String(Math.floor(exact * 100) / 100)
    }

    /** 取这一轮 dsh 已经算好的 turn 投影（含 tokenUsage 与时间）；取不到返回 null。 */
    const turnTailOf = (turn) => {
      try {
        return turn?.data?.get?.('turn-tail') ?? null
      } catch { return null }
    }

    /**
     * 只有「刚刚结束」的回合才去查余额。
     *
     * 余额接口只给「此刻剩多少」，没有流水。往回翻历史时每条旧回合都会挂载一次，
     * 如果都去查，旧回合会显示成「余额 = 今天现在还剩多少」—— 那是假的。
     * 所以超出这个时间窗的回合只显示精确的用量（模型 / token / 命中），不显示额度。
     */
    const QUOTA_FRESH_MS = 5 * 60 * 1000

    /**
     * 把一回合的用量 + 额度折成展示片段。纯函数，不碰 React，便于单测。
     *
     * @returns {Array<{key: string, text: string, className?: string}>|null}
     *   null 表示「这一轮不是我们的模型」或证据不完整 —— 整行不画。
     */
    function costSegments(usage, quota, t) {
      const routes = Array.isArray(usage?.routes) ? usage.routes.filter((route) => isOurProvider(route?.provider)) : []
      // 一轮里可能换了模型（重试 / 子 agent），按出现顺序去重后一起显示。
      const models = []
      for (const route of routes) {
        const name = String(route.model ?? '')
        if (name && !models.includes(name)) models.push(name)
      }
      if (models.length === 0) return null

      const segments = []

      // 额度：有正差值就报「这一轮花了多少」，否则报「还剩多少」，都没有就整段不出现。
      // 差值为 0（余额没变 / 回升记 0）或小到格式化后为 0 时不报消耗——
      // 否则会显示成「额度 -0 积分」。
      if (quota) {
        const unit = quota.unit ? ` ${quota.unit}` : ''
        const spent = Number.isFinite(quota.delta) && quota.delta > 0 ? fmtAmount(quota.delta) : ''
        if (spent !== '' && spent !== '0') {
          segments.push({
            key: 'quota',
            text: `${t('tcQuota')} -${spent}${unit}`,
            className: 'wb-tc-quota is-spend',
          })
        } else if (Number.isFinite(quota.remaining)) {
          segments.push({ key: 'quota', text: `${t('tcQuota')} ${t('tcRemain', { v: fmtAmount(quota.remaining) })}`, className: 'wb-tc-quota' })
        }
      }

      segments.push({ key: 'model', text: models.join(' + '), className: 'wb-tc-model' })

      const total = Number.isFinite(usage.totalTokens) ? usage.totalTokens : null
      if (total !== null) segments.push({ key: 'tokens', text: `${fmtTokens(total)} tok` })

      // 命中率口径与 dsh 原生胶囊一致：cacheRead / (总 token - 输出)。
      // 格式化见 fmtHitPercent —— 不把 99.6% 说成 100%。
      const promptTokens = total !== null && Number.isFinite(usage.outputTokens) ? total - usage.outputTokens : null
      if (promptTokens !== null && promptTokens > 0 && Number.isFinite(usage.cacheReadTokens)) {
        const hit = fmtHitPercent(usage.cacheReadTokens, promptTokens)
        if (hit !== null) segments.push({ key: 'hit', text: t('tcHit', { p: hit }) })
      }

      return segments
    }

    function TurnCost({ turn, ctx }) {
      const t = useCallback((key, vars) => {
        let text
        try {
          const value = ctx?.locale?.bind?.(NS)?.(key)
          text = value && value !== key ? value : DICT.zh[key]
        } catch { text = DICT.zh[key] }
        text = text ?? key
        for (const [name, value] of Object.entries(vars ?? {})) {
          text = text.split(`{${name}}`).join(String(value))
        }
        return text
      }, [ctx])

      const tail = turnTailOf(turn)
      const usage = tail?.tokenUsage ?? null
      const provider = Array.isArray(usage?.routes)
        ? (usage.routes.find((route) => isOurProvider(route?.provider))?.provider ?? null)
        : null
      // 旧回合不查额度：余额是「此刻」的，往回翻历史时把它显示到旧回合上是假的。
      const fresh = Number.isFinite(tail?.time) && Date.now() - tail.time < QUOTA_FRESH_MS

      const [quota, setQuota] = useState(null)
      useEffect(() => {
        if (!provider || !fresh) {
          setQuota(null)
          return undefined
        }
        let stopped = false
        api(`/turn-cost?provider=${encodeURIComponent(provider)}`)
          .then((out) => { if (!stopped) setQuota(out?.ok ? out : null) })
          .catch(() => { /* 查不到就不显示额度，不影响这一行 */ })
        return () => { stopped = true }
      }, [provider, fresh])

      const segments = costSegments(usage, quota, t)
      if (segments === null) return null

      const nodes = []
      segments.forEach((segment, index) => {
        if (index > 0) nodes.push(h('span', { key: `sep${index}`, className: 'wb-tc-sep' }, '·'))
        nodes.push(h('span', { key: segment.key, className: segment.className }, segment.text))
      })

      return h('span', {
        className: 'wb-tc',
        title: `${t('tcTitle')} — ${t('tcNote')}`,
      }, nodes)
    }

    /* ── 输入栏左侧的「供应商 + 剩余额度」胶囊 ─────────────────────────
       挂在 `conversation.input.left`（session 级 list slot，输入栏左侧空位）。
       当前会话选中的 provider 来自宿主 modelDirectories 的 session store
       （current = { provider, model, reasoningEffort }）；余额复用 /turn-cost
       的同一套 probe，查不到就只显示供应商名，不编数字。
       只对我们接进来的 provider 显示，原生模型不占位。
    ─────────────────────────────────────────────────────────────────── */

    /** provider id → 展示名。订阅账号（sub:<id>）统一显示「订阅」。 */
    function providerLabel(provider, t) {
      switch (provider) {
        case 'workbuddy': return 'WorkBuddy (腾讯)'
        case 'workbuddy-global': return 'WorkBuddy (国际)'
        case 'trae-cn': return 'TRAE (国内)'
        case 'trae-global': return 'TRAE (国际)'
        case 'qoder-cn': return 'Qoder (国内)'
        case 'qoder-global': return 'Qoder (国际)'
        case 'deepseek-account': return 'DeepSeek 官方'
        default: return typeof provider === 'string' && provider.startsWith('sub:') ? t('qpSub') : ''
      }
    }

    /** 把 provider + 余额折成胶囊片段。不是我们的 provider 返回 null（整颗不画）。 */
    function quotaPillSegments(provider, quota, t) {
      if (!isOurProvider(provider)) return null
      const name = providerLabel(provider, t)
      if (!name) return null
      const segments = [{ key: 'provider', text: name }]
      if (quota && Number.isFinite(quota.remaining)) {
        const unit = typeof quota.unit === 'string' ? quota.unit : ''
        const text = unit === '%'
          ? `${fmtAmount(quota.remaining)}%`
          : unit
            ? `${fmtAmount(quota.remaining)} ${unit}`
            : fmtAmount(quota.remaining)
        segments.push({
          key: 'quota',
          text,
          className: `wb-qpill-quota${quota.remaining <= 0 ? ' is-low' : ''}`,
        })
      }
      return segments
    }

    function QuotaPill({ modelStore, ctx }) {
      const t = useCallback((key, vars) => {
        let text
        try {
          const value = ctx?.locale?.bind?.(NS)?.(key)
          text = value && value !== key ? value : DICT.zh[key]
        } catch { text = DICT.zh[key] }
        text = text ?? key
        for (const [name, value] of Object.entries(vars ?? {})) {
          text = text.split(`{${name}}`).join(String(value))
        }
        return text
      }, [ctx])

      const [provider, setProvider] = useState(null)
      const [quota, setQuota] = useState(null)

      // 订阅当前会话的模型选择：切换模型时 provider 立刻跟着变。
      useEffect(() => {
        if (!modelStore) return undefined
        const read = () => {
          try { setProvider(modelStore.getSnapshot?.()?.current?.provider ?? null) }
          catch { setProvider(null) }
        }
        read()
        try {
          const off = modelStore.subscribe?.(read)
          return typeof off === 'function' ? off : undefined
        } catch { return undefined }
      }, [modelStore])

      // provider 变化时查一次余额；之后每 60 秒刷新（余额随对话消耗变化）。
      useEffect(() => {
        if (!provider || !isOurProvider(provider)) {
          setQuota(null)
          return undefined
        }
        let stopped = false
        const load = () => {
          api(`/turn-cost?provider=${encodeURIComponent(provider)}`)
            .then((out) => { if (!stopped) setQuota(out?.ok ? out : null) })
            .catch(() => { if (!stopped) setQuota(null) })
        }
        load()
        const timer = setInterval(load, 60_000)
        const onFocus = () => load()
        if (typeof window !== 'undefined') window.addEventListener?.('focus', onFocus)
        return () => {
          stopped = true
          clearInterval(timer)
          if (typeof window !== 'undefined') window.removeEventListener?.('focus', onFocus)
        }
      }, [provider])

      const segments = quotaPillSegments(provider, quota, t)
      if (segments === null) return null

      const nodes = [h('span', { key: 'dot', className: 'wb-qpill-dot' })]
      segments.forEach((segment, index) => {
        if (index > 0) nodes.push(h('span', { key: `sep${index}`, className: 'wb-qpill-sep' }, '·'))
        nodes.push(h('span', { key: segment.key, className: segment.className }, segment.text))
      })
      return h('span', { className: 'wb-qpill', title: t('qpTitle') }, nodes)
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, DICT), 'workbuddy: locale')
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'agent-models',
        order: 35,
        label: () => {
          try { return ctx.locale.bind(NS)('nav') } catch { return DICT.zh.nav }
        },
        locale: NS,
      }, props => h(Page, { ...props, ctx })))

      // 每条回复结尾的「额度 / 模型 / 用量」行。
      // turnTail 是 list slot，靠 id 定址，order 决定和原生胶囊的先后。
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: 'workbuddy-turn-cost',
        order: 20,
      }, props => h(TurnCost, { ...props, ctx })))

      // 输入栏左侧的「供应商 + 剩余额度」胶囊（对齐桌面端的常驻额度条）。
      // 当前会话的 provider 要从宿主 modelDirectories 的 session store 拿，
      // 所以用可选注入：旧宿主没有该服务时回调不执行，胶囊不出现，不影响其余功能。
      if (typeof ctx.inject === 'function') {
        ctx.inject(['slots', 'modelDirectories'], (scope) => {
          scope.slots.inject('conversation.input.left', () => scope.slots.register({
            name: 'conversation.input.left',
            id: 'workbuddy-quota-pill',
            order: 10,
            inject: (sessionId) => {
              try {
                const store = scope.modelDirectories?.directoryFor?.(sessionId)?.store
                return store ? { modelStore: store } : {}
              } catch { return {} }
            },
          }, props => h(QuotaPill, { ...props, ctx })))
        })
      }
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'workbuddy'
    // 只给单测用：client 侧没法 import lib，纯逻辑只能从这里取出来验。
    exports.__test__ = { costSegments, turnTailOf, isOurProvider, fmtHitPercent, providerLabel, quotaPillSegments, fmtBigTokens, fmtMultiplier, ledgerDateKey, ledgerBuckets, ledgerSeries, ledgerProviderClass, ledgerProviderLabel, ledgerHitRate, ledgerDistProviders, ledgerDistModels }
    return module.exports
  },
})
