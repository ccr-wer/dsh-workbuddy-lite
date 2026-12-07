# dsh-workbuddy（精简版）

把腾讯 **WorkBuddy 账号**和你**自己的订阅**接进 **DeepSeek Harness（dsh）**，在你自己的客户端里用你自己的账号额度。

| 接入 | 来源 | 上游 |
| --- | --- | --- |
| WorkBuddy 国内版 / 国际版 | 你自己的 WorkBuddy 账号（默认接入） | WorkBuddy 官方 |
| ChatGPT / Codex | 订阅账号，设置页一键登录或导入 CLI 凭据 | `chatgpt.com/backend-api/codex` |
| Claude Pro / Max | 订阅账号，同上 | `api.anthropic.com/v1/messages` |
| Gemini Code Assist | 订阅账号，同上 | `cloudcode-pa.googleapis.com` |
| TRAE 国内版 / 国际版 | 复用桌面端已登录的账号（只读） | SOLO 网关 |
| Qoder 国内网关 / qoder.com 账号 | 设置页设备授权登录，或读桌面端登录态 | Qoder COSY 网关 |

不需要 API Key、不需要中转进程——插件直接实现 dsh 的 `LlmAdapter`，登录后模型直接出现在模型选择器里，导入即热更新。本项目只面向已有合法账号/订阅的用户，请遵守各服务条款。

安装：`dsh plugin add dsh-workbuddy-lite`（npm 包名）。

## 功能

**模型接入**
- WorkBuddy 国内版 / 国际版，多路由可共存（配置见下）
- 三家订阅：设置页一键 OAuth 登录（官方端点 + PKCE），或导入官方 CLI 凭据；登录即导入，不影响本机已装的官方 CLI
- 令牌过期自动刷新（含 Claude，access token 8 小时一换）；Codex 的 API-Key 模式凭据会被识别并标记（不算订阅）
- TRAE 国内 / 国际版：直接读桌面端登录态（tc 加密解密，只读不改文件），不用二次登录，也不占端口、不跑桥接进程
- Qoder 国内网关 / qoder.com 账号：优先读桌面端已登录的账号（Windows 走系统 DPAPI 只读解密）；没有则走官方设备授权登录（PKCE + 轮询）。按账号体系与 `authenticationContext` 里的 openapi host 选网关，GitHub / Google / 邮箱只是登录方式，不代表产品版本。token 存 dsh home 下独立文件（0600）；refresh token 轮换自动写回
- **多账号池**：每个平台可绑定多个账号，额度用完自动切到下一个可用账号；设置页「账号」折叠区可一键切换 / 重试 / 移除

**TRAE / Qoder**
- 四个平台各自一个 provider：`trae-cn` / `trae-global` / `qoder-cn` / `qoder-global`，模型目录 10 分钟缓存
- 主机别名是实测值：TRAE CN = `trae-api-cn.mchost.guru`，Global = `core-normal.traeapi.us`；Qoder 国内网关 = `gateway.qoder.com.cn`，qoder.com 账号 = `center.qoder.sh`
- 账号能用什么型号完全由上游目录决定；额度不足 / 订阅过期会在报错里直接说明，不会静默返回空内容
- Qoder Agent 工具：dsh 的扁平工具定义会统一包成 OpenAI `type: function` 形状；`tool_choice` 只保留 function 语义，避免上游 `only function tools are supported`
- TRAE Agent 工具：dsh block 消息、system 提示与扁平工具都会先归一；工具参数按 TRAE 要求字符串化，工具调用结束帧使用 dsh 的 `tool-calls`，流内错误使用 `reason.failure`
- TRAE 只接受 `text` block：`reasoning`、`image`、`tool-addition` / `tool-removal` 等 dsh 私有 block 一律不原样透传（任何一个都会让上游回 `4001 param invalid`）；图片降级成一行文本占位，思考过程直接丢弃
- TRAE 的 token 用量会归一成 dsh 的 `inputTokens` / `outputTokens`（上游是 `prompt_tokens` / `completion_tokens`）。原样透传会让 dsh 的 token 投影算出 `NaN`，整条会话变成「历史加载失败：received NaN」
- 所有 adapter 在注册处统一套了一层 usage 兜底（`lib/usage-guard.js`）：不管上游给驼峰还是蛇形字段、给 `NaN` / `Infinity` / 负数 / 字符串 / 空值，出门前一定被规整成非负整数，认不出来的整条丢弃。`stream()` 和 `prepareCall()` 两条路径都覆盖，以后新接上游不会重踩这个坑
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
- Claude 订阅真实额度（5 小时 / 7 天窗口已用百分比 + 重置时间）；Codex / Gemini 官方未开放查询，如实标注
- 配色全部走 dsh 官方 `--dsw-alias-*` 主题 token，**暗色模式自动跟随**，不需要额外配置；`test/client-css.test.js` 会静态校验样式里没有失效 token、没有硬编码颜色

**图片理解**
- 目录里支持视觉的模型（国内 24 个 / 国际 30 个）可直接拖图对话
- 订阅三家（Codex / Claude / Gemini）同样支持图片

**记忆只读**
- 注册 `workbuddy_memory_read` / `workbuddy_memory_search` 两个模型可见工具，Agent 可按需读取 WorkBuddy 记忆：云端用户档案、云端历史会话搜索、本地档案缓存（`~/.workbuddy-ai/memory/`）、项目记忆（`<工作区>/.workbuddy-ai/memory/` 的长期笔记与日期日志）
- **全部只读**：不含任何写路径，防止污染你的记忆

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
```

## 命令行

```bash
node scripts/login.js --realm cn      # 终端里登录 WorkBuddy 国内版（--realm global 为国际版）
node scripts/smoke.js                 # 端到端自检：模型目录 + 一次对话
node scripts/smoke.js --tool          # 顺带验一次工具调用
node scripts/smoke.js --models        # 只看模型目录，不发对话
node --test                           # 全部单测，不联网
```

## 已知问题

**WorkBuddy 国内版渠道校验（`400 code=11128`）**：上游会检查请求特征，判定「非官方认可渠道」即拦截。普通短对话通常没事，Agent 任务（带 system + 工具调用的长请求）可能触发。插件内维护了请求头指纹与消息形态的适配，但这是持续对抗——上游收紧后需要更新。遇到时先跑 `node scripts/smoke.js --system <系统提示词文件>` 复现定位。

## 致谢

- WorkBuddy 接入思路来自 [Sliverkiss/workbuddy2api](https://github.com/Sliverkiss/workbuddy2api)。
- 订阅账号的端点与凭据格式参考 [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model)（MIT），实现独立编写。想要更全的渠道（TRAE / Qoder / Cline 等）与完整看板，推荐直接装它。
- Claude OAuth 端点参考 [Wei-Shaw/claude-relay-service](https://github.com/Wei-Shaw/claude-relay-service)（含 platform.claude.com 迁移说明）。
- 积分面板的计费端点（余额 / 每日签到 / 续期）依据社区插件 [@magpie-community/opencode-workbuddy-auth](https://www.npmjs.com/package/@magpie-community/opencode-workbuddy-auth) 的实测记录（MIT），实现独立编写；截图式平台卡片 UI 借鉴其多账号看板。
- TRAE SOLO 协议常量取自 [jiunianyyds/traework2api-android](https://github.com/jiunianyyds/traework2api-android)（MIT）的实测记录，tc 加密格式参考 [qtfy2021/trae-local-api](https://github.com/qtfy2021/trae-local-api)（MIT），实现独立编写。
- Qoder 设备授权与 COSY 签名协议参考 [zhanghaojie513/waygate-qoder](https://github.com/zhanghaojie513/waygate-qoder)（MIT）及其引用的 [EchoPing07/Qoder-2API-Go](https://github.com/EchoPing07/Qoder-2API-Go)，实现独立编写。
