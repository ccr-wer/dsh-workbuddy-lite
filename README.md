# dsh-workbuddy（精简版）

把腾讯 **WorkBuddy 账号**和你**自己的订阅**接进 **DeepSeek Harness（dsh）**，在你自己的客户端里用你自己的账号额度。

| 接入 | 来源 | 上游 |
| --- | --- | --- |
| WorkBuddy 国内版 / 国际版 | 你自己的 WorkBuddy 账号（默认接入） | WorkBuddy 官方 |
| ChatGPT / Codex | 订阅账号，设置页一键登录或导入 CLI 凭据 | `chatgpt.com/backend-api/codex` |
| Claude Pro / Max | 订阅账号，同上 | `api.anthropic.com/v1/messages` |
| Antigravity（反重力） | Google 账号一键登录（Gemini CLI 停服后的继任者）；模型清单按账号真实权限拉取 | `daily-cloudcode-pa.googleapis.com/v1internal` |
| TRAE 国内版 / 国际版 | 复用桌面端已登录的账号（只读） | 国内版 agent-v3 `create_agent_task` / 国际版 SOLO 网关 |
| Qoder 国内网关 / qoder.com 账号 | 设置页设备授权登录，或读桌面端登录态 | Qoder COSY 网关 |

不需要 API Key、不需要中转进程——插件直接实现 dsh 的 `LlmAdapter`，登录后模型直接出现在模型选择器里，导入即热更新。本项目只面向已有合法账号/订阅的用户，请遵守各服务条款。

> **关于 Gemini / Antigravity**：Google 于 2026-06-18 停掉个人账号的 Gemini Code Assist 与 Gemini CLI 登录，统一迁到 Antigravity。本插件的 Google 通道已整体切到 Antigravity 网关：设置页一键登录用 Antigravity 自己的 OAuth client，导入时用 `loadCodeAssist` + `fetchAvailableModels` 拉账号真实模型清单（过滤内部 / disabled 型号），对话走 `daily-cloudcode-pa` 的内部 SSE 接口。若上游返回 `403 SUBSCRIPTION_REQUIRED / #3501`（账号无可用许可）或 `403 UNSUPPORTED_LOCATION / 1008`（账号或网络地区不受支持），属于账号/地区资格问题，插件会给出明确提示——这类错误改客户端配置无法绕过，请换用有 Google AI Pro/Ultra 订阅且地区受支持的账号。本项目只面向已有合法订阅的用户，请遵守各服务条款。

安装：`dsh plugin add dsh-workbuddy-lite`（npm 包名）。

## 功能

**模型接入**
- WorkBuddy 国内版 / 国际版，多路由可共存（配置见下）
- Codex / Claude 订阅：设置页一键 OAuth 登录（官方端点 + PKCE），或导入官方 CLI 凭据；登录即导入，不影响本机已装的官方 CLI
- 令牌过期自动刷新（含 Claude，access token 8 小时一换）；Codex 的 API-Key 模式凭据会被识别并标记（不算订阅）
- TRAE 国内 / 国际版：直接读桌面端登录态（tc 加密解密，只读不改文件），不用二次登录，也不占端口、不跑桥接进程
- Qoder 国内网关 / qoder.com 账号：优先读桌面端已登录的账号（Windows 走系统 DPAPI 只读解密）；没有则走官方设备授权登录（PKCE + 轮询）。按账号体系与 `authenticationContext` 里的 openapi host 选网关，GitHub / Google / 邮箱只是登录方式，不代表产品版本。token 存 dsh home 下独立文件（0600）；refresh token 轮换自动写回
- **多账号池**：每个平台可绑定多个账号，额度用完自动切到下一个可用账号；设置页「账号」折叠区可一键切换 / 重试 / 移除

**TRAE / Qoder**
- 四个平台各自一个 provider：`trae-cn` / `trae-global` / `qoder-cn` / `qoder-global`，模型目录 10 分钟缓存
- 主机别名是实测值：TRAE CN = `trae-api-cn.mchost.guru`，Global = `core-normal.traeapi.us`；Qoder 国内网关 = `gateway.qoder.com.cn`，qoder.com 账号 = `center.qoder.sh`
- 账号能用什么型号完全由上游目录决定；额度不足 / 订阅过期会在报错里直接说明，不会静默返回空内容
- Qoder Agent 工具：dsh 的扁平工具定义会统一包成 OpenAI `type: function` 形状；`tool_choice` 只保留 function 语义，避免上游 `only function tools are supported`
- **TRAE 国内版新通道（2026-12-26 起）**：旧端点 `/api/agent/v3/llm_utils_chat` 对普通 SOLO 请求恒返 `403 {"code":4011,"message":"access_rejected [U002]"}`，国内版已切到官方桌面端的 `/api/agent/v3/create_agent_task`：请求体 AES-256-GCM 加密（`X-Request-Pin` / `X-Requested-At`）、带 `X-Helios` / `X-Medusa` 准入头、客户端工具声明为 `client` MCP server 且 `available_tool_list` 不少于 16 项；流式解析 `thought` / `tool_call`（拆 `run_mcp` 包装）/ `token_usage` / `turn_completion`。国际版暂仍走旧协议
- TRAE Agent 工具：dsh block 消息、system 提示与扁平工具都会先归一；工具参数按 TRAE 要求字符串化，工具调用结束帧使用 dsh 的 `tool-calls`，流内错误使用 `reason.failure`
- TRAE agent-v3 把对话拍平成 JSON Lines prompt（system 单独作为 `custom_agent_prompt`），工具调用 / 工具结果保留 id 与参数；图片无法随该通道发送，降级为一行文本占位
- TRAE 只接受 `text` block：`reasoning`、`image`、`tool-addition` / `tool-removal` 等 dsh 私有 block 一律不原样透传（任何一个都会让上游回 `4001 param invalid`）；图片降级成一行文本占位，思考过程直接丢弃
- TRAE 的 token 用量会归一成 dsh 的 `inputTokens` / `outputTokens`（上游是 `prompt_tokens` / `completion_tokens`）。原样透传会让 dsh 的 token 投影算出 `NaN`，整条会话变成「历史加载失败：received NaN」
- 所有 adapter 在注册处统一套了一层 usage 兜底（`lib/usage-guard.js`）：不管上游给驼峰还是蛇形字段、给 `NaN` / `Infinity` / 负数 / 字符串 / 空值，出门前一定被规整成非负整数，认不出来的整条丢弃。`stream()` 和 `prepareCall()` 两条路径都覆盖，以后新接上游不会重踩这个坑
- **缓存用量归一**：WorkBuddy / TRAE / Qoder / 订阅三家统一上报 DSH 的 `inputTokens`（未命中）+ `cacheReadTokens` + `cacheWriteTokens`，主界面「缓存命中」直接可用；TRAE 上游不返回缓存时如实显示 0，不伪造命中率
- **会话粘性**：优先用 DSH 的 `options.sessionId` 派生稳定的 WorkBuddy `X-Conversation-ID` 和 Qoder `session_id`，同一会话多轮不再每轮换 ID，避免上游前缀缓存失效；请求 ID 仍按轮随机，不影响上游去重
- **每轮额度与用量行**：每条回复结尾（原生 `conversation.chat.turnTail`，和「共消耗」同一行）多一行 `额度 -2.5 积分 · DeepSeek-V3.2 · 20K tok · 命中 80%`。用量取 DSH 自己的 turn 投影（零额外请求）；额度是相邻两次余额快照的差（WorkBuddy 积分 / TRAE / Qoder / Claude 订阅），查不到的平台整段不显示，连续快问快答时留空而不是把两轮算到一轮上
  - 命中率**只有恰好全中才显示 100%**，逼近 100 时自动加小数位（`99.9%` / `99.96%`）。直接四舍五入会把实测 61% 的轮次印成「100%」，把唯一值得看的数字抹平
- **工具结果提前剪枝**：超长工具结果在**出站前**按头/尾预算挖掉中段（默认 16384 / 12288 / 4000，只剪真正的异常值）。dsh 只在 compaction 触发时才剪，那一下会让后面的前缀缓存整段失效；这里改成每条结果一进来就剪，纯函数、字节稳定，前缀从第一轮就是稳的。按本机 5,636 条工具结果的真实分布（中位数 445 字符、99 分位 14,502），默认档只动约 0.7% 的结果
- 限制：TRAE 国际版部分账号档位只暴露 Auto（模型目录可能只有一个测试项），这类账号需要官方客户端里升级后才能手动选模型

**Claude 套餐与模型**
- 模型清单不写死：导入后问一次 `GET /v1/models`，账号能用的型号才进选择器
- 套餐按上游实际返回的型号判定（有 Opus = Pro，有 Fable = Max），设置页显示套餐徽标
- 够不着的型号列出来但标「需 Pro / Max」，跟官方客户端一致；点「刷新模型」重新探测，升级后即刻解锁
- 万一上游仍然拒绝（套餐/额度），错误会说明是哪个型号、当前套餐、还能选什么，并把该型号就地锁掉，不会再让你反复撞墙

**设置页**（dsh 设置 → Agent 模型）
- WorkBuddy 平台卡片：接入状态、账号数、模型数、**剩余积分**（真实计费接口）
- TRAE / Qoder 平台卡片：与 WorkBuddy 卡同一套布局，紧接在下面 —— 接入状态、账号数、模型数、额度摘要、登录 / 刷新模型 / 续费直达
- 每张卡的「账号」折叠区列出所有账号（UID、当前标记、额度耗尽标记），支持一键切换；「模型」折叠区展开完整模型清单
- **额度动态读取**：点「刷新额度」实时拉上游余额 —— TRAE 国内版读积分余额，Qoder 读套餐剩余额度并标记是否耗尽；设置页打开时也会拉一次
- **一键领取**每日积分（国内版「Buddy 加油站」，已领过会如实显示）、刷新余额、续费直达定价页、令牌刷新
- 订阅账号卡（与平台卡同一套布局）：套餐徽标、可用/总模型数、到期时间、**刷新模型**、升级直达、模型清单（可用 / 需升级一目了然）
- Claude 订阅真实额度（5 小时 / 7 天窗口已用百分比 + 重置时间）直接并入「本机已登录的订阅」里的 Claude 行，不再单占一节；无公开查询接口的平台（Codex / Gemini）不显示占位卡
- **用量总览**：日志里出现的全部供应商（WorkBuddy / TRAE / Qoder / 订阅账号 / DeepSeek 官方账号 / 自定义供应商如 `ccr1`）的真实 token 消耗（输入 / 输出 / 缓存命中）统一按 token 口径汇总，支持**每日 / 每月**切换 —— 今日 / 本月 / 累计 / 缓存命中率卡片、最近 14 天 / 12 个月柱状图（可点选）、按 Agent 与模型分布、可点击的每日 / 每月明细清单；数据从 DSH 会话日志解析（`assistant/message` 的 usage，以及 `compaction/summary` 的压缩 / 摘要调用 —— 后者本机配置成 DeepSeek 官方账号，漏掉会让官方账号在某些天显示 0），不同上游的 input / total 口径在解析时统一归一（`total = 输入 + 缓存读 + 缓存写 + 输出`），文件级缓存 + 增量解析，首次打开扫描几秒，之后秒开；新回合写入日志后自动累积，点「刷新」立即重扫新增帧
- 配色全部走 dsh 官方 `--dsw-alias-*` 主题 token，**暗色模式自动跟随**，不需要额外配置；`test/client-css.test.js` 会静态校验样式里没有失效 token、没有硬编码颜色

**图片理解**
- 目录里支持视觉的模型（国内 24 个 / 国际 30 个）可直接拖图对话
- 订阅账号（Codex / Claude）同样支持图片

**界面增强**
- **输入栏左侧「供应商 + 剩余额度」胶囊**：直接显示当前通道与剩余额度（WorkBuddy 积分 / TRAE / Qoder / 订阅百分比），60 秒轮询 + 窗口聚焦刷新；查不到余额时只显示通道名，不编数字
- **模型选择器「思考强度」**：自动读取上游模型目录的思考档位并映射成 dsh 的推理等级（中文名 低 / 中 / 高 / 超高 / 极致），选中档位后自动带进请求：
  - WorkBuddy：`reasoning` 元数据（多档模型如 `low/high/max`；单档模型不暴露空菜单）
  - Qoder：`thinking_config.enabled.efforts`（含 `is_reasoning:false` 但带档位的模型）
  - TRAE：`reasoning_effort_config.support_thinking`（目前 MiniMax-M4 / M4-Highspeed / M3.1-Flash 三档，请求透传 `reasoning_effort`）
- **模型倍率（随上游目录同步）**：读取上游模型目录里的倍率字段，在模型选择器里以 dsh 原生 badge 显示在模型名旁，设置页模型清单右侧同样显示；免费模型标「免费」，限时免费活动标「限免」：
  - WorkBuddy：目录 `credits`（如 `x4.34`、`x0.29 credits`、`x0.00`）
  - Qoder：目录 `price_factor`（如 `0.3`、`1`、`2`），`is_free` 回退为 0
  - TRAE：目录 `display_contact_config.consumption_rate.data.rate`（如 `0.2`、`0.06`、`1.91`，活动折扣已计入）
  - 限时免费（WorkBuddy `modelPromotions` 里生效中的 `factor=0` 活动）：目录把倍率替换成 `0x`，但活动可能只是「每日赠送免费额度」（如 hy4.1-flash / hy4flash-free），用超后按同款付费通道的倍率扣积分。这类模型标「限免」而不是「免费」，设置页悬浮提示会显示活动说明与超额后的付费倍率
  - 倍率跟随模型目录缓存（10 分钟）与「刷新模型」一起更新，不额外发请求

**压缩摘要降级**
- 压缩 / 摘要请求固定走 `deepseek-account / deepseek-flash`（1M 窗口、独立额度）。插件在 `llm/stream` 上挂了一层 `global` 守卫：对摘要流每个 chunk（含 `block-end.block` / `usage` 等）做深度无损 JSON 净化（`NaN` / `Infinity` / `-0` / `undefined` 字段 / 非 plain 对象 / symbol 键 / 数组多余键 / 循环引用全部消除），保证 `compaction/summary` 事件能无损写入，不再报 `Compaction did not finish cleanly`；Flash 摘要一旦失败（上游 500 / 空响应 / 无可见文本），自动降级到 `deepseek-v4-pro` 重试一次，最多一次、不递归；此外在 `session.append` 写入 `compaction/summary` 前加了一道无损 JSON 预检兜底，万一非流字段带脏值也会洗净后再落盘，并把具体脏字段路径追加到系统临时目录 `dsh-workbuddy-compaction.log` 便于定位根因；同时自动把压缩请求里非法的 `maxTokens`（DSH `fittedOutputCap` 在部分输入下会算出 `NaN`，导致上游收到 `max_tokens: null` 而流异常空跑）修正为 65536
- 可通过 `compactionFallbackProvider` / `compactionFallbackModel` 配置项改降级目标（默认 `deepseek-account` / `deepseek-v4-pro`）

**错误提示**
- 额度、上下文、网络三类失败分开讲：`HTTP 429` 是额度窗口用完，`HTTP 400 + context length` 是上下文超限，`fetch failed` 一律是传输层没连上（代理 / DNS / 超时），不会混成一句看不懂的报错
- 传输层抖动（连接重置、各类超时、socket 断开）自动重试一次，重试发生在还没有产出任何 token 之前，不会重复输出
- Qoder 上游把业务错误伪装成 `HTTP 200` 的 SSE 帧（如额度不足 code=112、参数非法 code=400），插件会递归拆 `body` / `details` / `data:` 二次信封，显示最内层的 `invalid_parameter_error` 等真实原因；额度问题还会附定价页

## 配置

```yaml
# cordis.patch.yml —— 默认一条国内版路由，多路由写法：
workbuddy:
  routes:
    - provider: workbuddy
      realm: cn
    - provider: workbuddy-global
      realm: global
  # 工具结果剪枝（可选，默认就是下面这三个值）
  toolResultPrune:
    thresholdChars: 16384   # 超过这么多字符才剪
    headChars: 12288        # 留头
    tailChars: 4000         # 留尾
  # toolResultPrune: false  # 整体关掉
```

**关于工具结果剪枝**：dsh 自带 `dsh-compaction-tool-result-pruner`，但它只在 compaction
触发时（context pressure / overflow）才跑 —— 那一下要回头改写一条早期的工具结果，会让它
后面整段前缀缓存失效。插件在**出站前**用同一套算法（连省略标记都一样）提前剪：剪枝是纯函数，
同一段内容每轮算出来的字节完全一样，所以前缀从第一轮就稳定，也不会出现「压到临界才重写历史」
那一次全价重算。

默认预算比宿主宽松（16384 / 12288 / 4000 对 8192 / 4096 / 1024），是**刻意**的：本机
5,636 条工具结果里，中位数 445 字符、99 分位 14,502 —— 默认档只动约 0.7% 的异常值，
8K～16K 这一档（正常的大文件读取）一律不碰，剪完还保留 1.6 万字符。

两头的取舍：

| 想要 | 配置 |
|---|---|
| 更省（会剪到正常偏大的文件读取） | `8192 / 4096 / 1024`（= dsh 自带 pruner 的预算，剪完保留约 5 千字符） |
| 默认（只剪异常值） | `16384 / 12288 / 4000` |
| 更保守（只剪病态大的） | `32768 / 24576 / 8192` |

注意 `headChars + 标记 + tailChars` 必须 ≤ `thresholdChars`，否则插件启动时直接报错
（不会悄悄改成别的值）。

另一点：预算和宿主**不一致**时，宿主 compaction 再剪一遍会真的改变字节 —— 那一次会产生
一次前缀重读（一次性，不是每轮）。把预算调回 `8192 / 4096 / 1024` 可以让它变成零成本。

## 命令行

```bash
node scripts/login.js --realm cn      # 终端里登录 WorkBuddy 国内版（--realm global 为国际版）
node scripts/smoke.js                 # 端到端自检：模型目录 + 一次对话
node scripts/smoke.js --tool          # 顺带验一次工具调用
node scripts/smoke.js --models        # 只看模型目录，不发对话
node scripts/prefix-audit.js          # 前缀纪律审计：最近几个会话的前缀从第几个字符开始变
node scripts/prefix-audit.js --all    # 全部会话汇总
node --test                           # 全部单测，不联网
```

**前缀纪律审计**读的是 dsh 自己的会话日志（`~/.dsh/sessions/`），量三件事：系统提示词
改过几次、**首个差异字符在第几位**（0 = 整段重读）、工具声明改过几次、历史被原地改写几次。
换模型造成的差异会自动排除（缓存本来就按模型隔离，不算浪费）。

## 已知问题

**WorkBuddy 国内版渠道校验（`400 code=11128`）**：上游会检查请求特征，判定「非官方认可渠道」即拦截。普通短对话通常没事，Agent 任务（带 system + 工具调用的长请求）可能触发。插件内维护了请求头指纹与消息形态的适配，但这是持续对抗——上游收紧后需要更新。遇到时先跑 `node scripts/smoke.js --system <系统提示词文件>` 复现定位。

## 致谢

- WorkBuddy 接入思路来自 [Sliverkiss/workbuddy2api](https://github.com/Sliverkiss/workbuddy2api)。
- 订阅账号的端点与凭据格式参考 [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model)（MIT），实现独立编写。想要更全的渠道（TRAE / Qoder / Cline 等）与完整看板，推荐直接装它。
- Claude OAuth 端点参考 [Wei-Shaw/claude-relay-service](https://github.com/Wei-Shaw/claude-relay-service)（含 platform.claude.com 迁移说明）。
- 积分面板的计费端点（余额 / 每日签到 / 续期）依据社区插件 [@magpie-community/opencode-workbuddy-auth](https://www.npmjs.com/package/@magpie-community/opencode-workbuddy-auth) 的实测记录（MIT），实现独立编写；截图式平台卡片 UI 借鉴其多账号看板。
- TRAE SOLO 协议常量取自 [jiunianyyds/traework2api-android](https://github.com/jiunianyyds/traework2api-android)（MIT）的实测记录，tc 加密格式参考 [qtfy2021/trae-local-api](https://github.com/qtfy2021/trae-local-api)（MIT），实现独立编写。
- Qoder 设备授权与 COSY 签名协议参考 [zhanghaojie513/waygate-qoder](https://github.com/zhanghaojie513/waygate-qoder)（MIT）及其引用的 [EchoPing07/Qoder-2API-Go](https://github.com/EchoPing07/Qoder-2API-Go)，实现独立编写。
