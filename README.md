# dsh-workbuddy（精简版）

把腾讯 **WorkBuddy 账号**和你**自己的订阅**接进 **DeepSeek Harness（dsh）**，在你自己的客户端里用你自己的账号额度。

| 接入 | 来源 | 上游 |
| --- | --- | --- |
| WorkBuddy 国内版 / 国际版 | 你自己的 WorkBuddy 账号（默认接入） | WorkBuddy 官方 |
| ChatGPT / Codex | 订阅账号，设置页一键登录或导入 CLI 凭据 | `chatgpt.com/backend-api/codex` |
| Claude Pro / Max | 订阅账号，同上 | `api.anthropic.com/v1/messages` |
| Gemini Code Assist | 订阅账号，同上 | `cloudcode-pa.googleapis.com` |

不需要 API Key、不需要中转进程——插件直接实现 dsh 的 `LlmAdapter`，登录后模型直接出现在模型选择器里，导入即热更新。本项目只面向已有合法账号/订阅的用户，请遵守各服务条款。

安装：`dsh plugin add dsh-workbuddy-lite`（npm 包名）。

## 功能

**模型接入**
- WorkBuddy 国内版 / 国际版，多路由可共存（配置见下）
- 三家订阅：设置页一键 OAuth 登录（官方端点 + PKCE），或导入官方 CLI 凭据；登录即导入，不影响本机已装的官方 CLI
- 令牌过期自动刷新（含 Claude，access token 8 小时一换）；Codex 的 API-Key 模式凭据会被识别并标记（不算订阅）

**Claude 套餐与模型**
- 模型清单不写死：导入后问一次 `GET /v1/models`，账号能用的型号才进选择器
- 套餐按上游实际返回的型号判定（有 Opus = Pro，有 Fable = Max），设置页显示套餐徽标
- 够不着的型号列出来但标「需 Pro / Max」，跟官方客户端一致；点「刷新模型」重新探测，升级后即刻解锁
- 万一上游仍然拒绝（套餐/额度），错误会说明是哪个型号、当前套餐、还能选什么，并把该型号就地锁掉，不会再让你反复撞墙

**设置页**（dsh 设置 → Agent 模型）
- WorkBuddy 平台卡片：接入状态、账号数、模型数、**剩余积分**（真实计费接口）
- **一键领取**每日积分（国内版「Buddy 加油站」，已领过会如实显示）、刷新余额、续费直达定价页、令牌刷新
- 订阅账号卡（与平台卡同一套布局）：套餐徽标、可用/总模型数、到期时间、**刷新模型**、升级直达、模型清单（可用 / 需升级一目了然）
- Claude 订阅真实额度（5 小时 / 7 天窗口已用百分比 + 重置时间）；Codex / Gemini 官方未开放查询，如实标注

**图片理解**
- 目录里支持视觉的模型（国内 24 个 / 国际 30 个）可直接拖图对话
- 订阅三家（Codex / Claude / Gemini）同样支持图片

**记忆只读**
- 注册 `workbuddy_memory_read` / `workbuddy_memory_search` 两个模型可见工具，Agent 可按需读取 WorkBuddy 记忆：云端用户档案、云端历史会话搜索、本地档案缓存（`~/.workbuddy-ai/memory/`）、项目记忆（`<工作区>/.workbuddy-ai/memory/` 的长期笔记与日期日志）
- **全部只读**：不含任何写路径，防止污染你的记忆

**错误提示**
- 额度、上下文、网络三类失败分开讲：`HTTP 429` 是额度窗口用完，`HTTP 400 + context length` 是上下文超限，`fetch failed` 一律是传输层没连上（代理 / DNS / 超时），不会混成一句看不懂的报错
- 传输层抖动（连接重置、各类超时、socket 断开）自动重试一次，重试发生在还没有产出任何 token 之前，不会重复输出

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
