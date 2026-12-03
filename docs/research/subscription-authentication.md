# OpenResearch 订阅认证研究与 JHarness 集成方案

研究日期为 2026-12-03（北京时间）。OpenResearch 基线为 `1862d393509d79cf237b018634a805a6728aa9af`，JHarness 基线为 `a0409ac2cf756571962951281ac813b53587d4e6`。研究阶段采用本地源码检查和官方资料，未对任何真实账号发起授权或推理。

## 阶段 1 · OpenResearch 源码

本地检出的 `main` 为 `1862d393509d79cf237b018634a805a6728aa9af`，版本字段为 `0.2.30`，检查时工作区干净，远端 `refs/heads/main` 与本地提交一致。GitHub 仓库页面和 API 均显示 Public，API 的 `private` 为 `false`，许可证为 MIT。根许可证允许使用、修改和分发，并要求在副本或实质性部分保留版权和许可声明。仓库覆盖 OpenResearch 客户端，厂商代理与托管服务的权限、源码及服务条款各自独立。证据：[GitHub 仓库](https://github.com/alphaXiv/OpenResearch)、[GitHub 仓库 API](https://api.github.com/repos/alphaXiv/OpenResearch)、[LICENSE 1–13](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/LICENSE#L1-L13)、[Cargo.toml 1–9](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/Cargo.toml#L1-L9)。

### 架构和真实消息链路

`orx up` 是 Rust/Axum 本地后台，桌面和 React 前端与 CLI 共享项目状态、聊天和运行引擎。前端通过 HTTP、SSE 和终端 WebSocket 连接后台。聊天调度器在独立 Git worktree 中驱动所选代理，再把各原生协议的事件转换成统一聊天记录，持久化到 SQLite WAL。实验对应确定的提交快照，运行引擎协调本地、SSH/集群与云计算适配器，结果和产物回到原聊天。默认仅环回并检查请求 Host/Origin，另有显式受信私网模式。源代码、状态与对话由本机拥有，实际模型请求仍会把提示及厂商代理需要的上下文送往所选厂商或端点。证据：[AGENTS.md 3–21、45–52](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/AGENTS.md#L3-L52)、[arc/agents.md 3–34](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/arc/agents.md#L3-L34)、[arc/dashboard.md 5–60](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/arc/dashboard.md#L5-L60)、[arc/storage.md 23–25、94–116](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/arc/storage.md#L94-L116)、[arc/experiments.md 13–53](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/arc/experiments.md#L13-L53)。

| 路线 | 登录 / 连接 | 实际模型调用 |
| --- | --- | --- |
| ChatGPT 账号 → OpenAI Codex | UI 触发本机 `codex login`。登录路径是厂商 CLI 的本地浏览器回调，远端 / SSH 时请求 CLI 的 device flow。OpenResearch 从 PTY 输出展示厂商登录入口，由用户在厂商页面授权。登录检测检查厂商账号文件中的 API key 或 OAuth 登录凭据，并解码 ID token 作为邮箱和计划展示线索。JWT 解码结果仅供本地显示，真实调用权限由 Codex/服务端判定。 | 每个聊天持有 `codex app-server` 子进程，经 stdio JSON-RPC 使用 `thread/start` / `thread/resume` 和 `turn/start`，旧版有 `exec` 回退。模型目录来自厂商的 `model/list`。证据：[setup 19–27、255–280](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/commands/up/harness_setup.rs#L255-L280)、[sign_in 38–83](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/commands/up/harness_setup/sign_in.rs#L38-L83)、[codex 1–27、345–351、970–1004](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/codex.rs#L970-L1004)、[turn/start 3700](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/codex.rs#L3696-L3702)、[thread/start 4560](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/codex.rs#L4555-L4568)。 |
| Claude 账号 → Claude Code | UI 在 PTY 中启动 `claude auth login`，展示厂商登录链接并支持将用户返回的授权码交给 CLI。就绪探针是 `claude auth status --json`，区分 OAuth、API 凭据以及厂商/网关配置；环境凭据可覆盖已保存的订阅登录，冲突有独立状态与提示。 | 持久会话跑 Claude Code 的 `--print` 和双向 `stream-json`，目录使用一次性 CLI 控制会话的 `list_models`。证据：[harness_setup.rs 19–27](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/commands/up/harness_setup.rs#L19-L27)、[Claude auth 135–202、255–303](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/claude.rs#L255-L303)、[Claude catalog 414–447](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/claude.rs#L414-L447)、[Claude chat host 1–22、608–629](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/claude.rs#L1-L22)。 |
| Google AI plan → Google Antigravity | Gemini 卡片的 Google AI plan 方式启动 Google 自己的 `agy` 登录界面。项目检查 CLI 是否有可用模型列表，探测成功才视为就绪，明确提示登录时为 `NeedsLogin`，其他探测失败为 `Unknown`。 | 启动 `agy acp` 的 stdio 子进程，经 ACP 建立/恢复会话、用 `session/set_model` 选模型并发送 `session/prompt`。模型来自 `agy models`，随实际账号和厂商服务变化。证据：[Gemini tile 138–143](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/ui/src/components/AddAgentDialog.tsx#L138-L143)、[Antigravity detection 60–111](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/antigravity.rs#L60-L111)、[Antigravity model and ACP 315–369、400–519](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/antigravity.rs#L400-L519)、[ACP prompt 623–692](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/acp.rs#L623-L692)。 |
| Google AI Studio API key → OpenCode | Gemini 卡片的另一条路线为 Google AI Studio 的 API key，provider id 是 `google`。OpenResearch 存储自有 key 并生成运行配置。 | 本地 OpenCode 子进程接受 provider 配置并执行对话，厂商 API 权限、费用和速率取决于该 key 所属项目。OpenAI、Anthropic 等也另外作为 OpenCode provider 列出，具体开哪些登录选项由当前 OpenCode integrations 返回。证据：[AddAgentDialog 138–156、332–345](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/ui/src/components/AddAgentDialog.tsx#L138-L156)、[local_models.rs 606–622、672–700](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/local_models.rs#L606-L622)、[opencode harness 1–22](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/opencode.rs#L1-L22)。 |

### 凭据保存、更新与退出

- Claude Code、Codex 的已有账号优先沿用厂商 CLI 的原有登录，默认聊天将会话数据隔开，允许共享既有登录。可以创建额外账号 profile，其 home 对应 `CLAUDE_CONFIG_DIR` / `CLAUDE_SECURESTORAGE_CONFIG_DIR` 或 `CODEX_HOME`，各自的凭据文件保持独立。Unix 上 profile 目录施加 `0700`，对应私有文件检查及写入采用 `0600`。移除 profile 会先尽力调用厂商 logout，10 秒后继续清理本地 profile 与一次性辅助文件，所以单凭 UI 删除成功不能确认供应商已撤销所有会话。证据：[AddAgentDialog 421–463](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/ui/src/components/AddAgentDialog.tsx#L421-L463)、[profiles 317–352、393–419、465–575](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/agent_profiles.rs#L393-L419)、[profile 移除 9883–9916](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/commands/up.rs#L9883-L9916)。
- 登录刷新由厂商进程执行。OpenResearch 在停止空闲代理或 catalog 探针时给子进程留出保存刷新结果的时间。Codex 预算优先复用同一账号的活跃 app-server，以减轻多进程同时刷新同一凭据导致退出的风险。Antigravity 主路线同样交给原生 CLI，仓库中的探测依据是模型可用性。证据：[arc/agents.md 23–33](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/arc/agents.md#L23-L33)、[Codex 386–391、518–545](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/codex.rs#L518-L545)、[Claude 437–447](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/claude.rs#L437-L447)、[native_store.rs 742–810](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/native_store.rs#L742-L810)。
- OpenCode key 以 JSON 字符串保存在 OpenResearch 配置目录的 `opencode-providers.json`，原子写入，Unix 上指定 `0600`，Windows 代码沿用目录的默认 ACL。key 文本在文件中可读。列表仅返回末四位，替换或删除后刷新 OpenCode 目录，并将 key 配置只交给本地 OpenCode 子进程。已有 OAuth provider 的实际凭据由 OpenCode 的隔离实现管理，OpenResearch 的记录只保留 provider 元数据，移除时先调用 OpenCode sign-out；删除一个本地 key 记录不会到厂商控制台撤销 key。证据：[local_models.rs 51–87、127–149、247–336](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/local_models.rs#L247-L336)、[原子写入 511–538](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/git.rs#L511-L538)、[up.rs 9338–9455](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/commands/up.rs#L9338-L9455)、[openCode provider integrations/sign-out](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/opencode_signin.rs#L159-L186)。
- `orx login` 和桌面 OpenResearch/alphaXiv 账号入口属于 OpenResearch/alphaXiv 自身账号，用于项目服务或文献能力。上述聊天适配器各自走厂商 CLI/SDK；没有观察到 OpenResearch 自己代为兑换或刷新三个厂商主路线的令牌，也没有观察到以 ChatGPT、Claude.ai、Gemini 网页 cookie 直接请求消费端的链路。证据：[login.rs 16–105、144–177](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/commands/login.rs#L16-L105)、[arc/storage.md 94–105](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/arc/storage.md#L94-L105)。

### 模型、配额与证据界限

- 模型目录按当前代理、账号或已连接 provider 动态探测。服务显示支持某个模型、开放某个订阅入口与当前账号能完成推理是三层证据，最终以真实调用为准。OpenResearch 的 `model_routes.rs` 组合目录、规范化模型名、保留路由及免费/付费差异。另有 `openresearch.sh` 发布的 model feed，可配置独立的免费端点，不能由此推断官方订阅模型获得免费访问。证据：[model_routes.rs 686–770](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/model_routes.rs#L686-L770)、[model feed 210–243](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/commands/up/model_feed.rs#L210-L243)、[arc/storage.md 114–116](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/arc/storage.md#L114-L116)。
- Codex 的计划快照来自 `account/rateLimits/read`，支持主计划和模型独立窗口、剩余用量与重置时间，App Server 也可能推送限额更新。Claude Code 用实验性 `get_usage`，解析五小时、七天及适用的模型范围窗口，可读时呈现额外用量。计划快照与 OpenResearch 自己采集的使用/计费估计分开，厂商读数失败时可保留旧答案和失败原因。Antigravity 未进入这套订阅配额读取，其代码有模型目录和调用用量采集。无法从源码确定任何当前账号具体额度、可用模型、所需计划或厂商许可范围。证据：[Codex 505–585、689–745](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/codex.rs#L689-L745)、[Claude get_usage 536–555、613–663](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/claude.rs#L613-L663)、[usage 169–259](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/usage.rs#L169-L259)、[Antigravity 674–708](https://github.com/alphaXiv/OpenResearch/blob/1862d393509d79cf237b018634a805a6728aa9af/src/local/harness/antigravity.rs#L674-L708)。
- 本阶段只读检出并核对 GitHub 可见性，未登录、读取账号私有文件、发起实际推理或测量配额。

## 阶段 2 · 官方授权与调用边界

| 提供商 | A · 第三方可用路径 | B · 厂商工具拥有认证 | C · 排除的路径 | D · 独立计费选项 |
|---|---|---|---|---|
| ChatGPT | Sign in with ChatGPT 为符合条件的本地/开源应用提供计划使用权限，允许应用通过自己的 OAuth 注册调用公开 Responses API。 | Codex 原生 ChatGPT 登录由 Codex 管理，允许官方 App Server 客户端集成。单独使用 SIWC 时也可按官方文档接 App Server。 | 把 Codex 私有信任关系、凭证或聊天网页会话当作通用接口。 | OpenAI Platform API Key。 |
| Google Gemini | Antigravity 服务条款第 6 条允许以 ACP 包装未改动的官方 Agent，或作为工具/子 Agent 调用。 | Google 个人账号和 AI Pro/Ultra 额度属于官方 Antigravity 运行时。Gemini CLI 自 2026-06-18 停止服务个人/Pro/Ultra 相关方案。 | 将 Antigravity 变成 JHarness ReAct 的裸模型代理、移出 OAuth 凭证、轮换或共享账号。 | AI Studio Gemini API Key，或 Google Cloud Agent Platform 及其独立计费。 |
| Claude | 在商业条款及官方条件下，产品可运行原版 Claude Code，由用户自己在其中登录、直接接受 Anthropic 或第三方提供商的计费。 | Claude 订阅 OAuth 由原版 Claude Code 管理。 | 自建 Claude.ai 登录、收集/转移会话凭证、借 Claude 个人订阅代替产品的模型 API。 | 自有 Anthropic Console API Key、支持的云推理凭证。 |

**OpenAI。** SIWC 首次使用系统浏览器、Authorization Code、环回回调、PKCE S256、OIDC nonce 和逐账号的动态注册。用发布的 JWKS 验证 ID token，另查响应中的 `chatgpt.tokens.use.direct` 授权。公开模型目录与后续推理使用同一账号的 access token；请求使用 `store:false` 和 `stream:true`，客户端提供完整上下文，以 `response.completed` 验证成功。access token 文档寿命一小时，refresh token 轮换且寿命 30 天。退出撤销 refresh session。模型目录不能保证每次请求均获授权，计划、组织、应用预算和用户同意都会影响可用性。SDK 和 Codex 均为可选。开源/本地路径支持符合条件的 Plus/Pro 账号，账户资格以官方授权和模型目录为准。条款要求在处理个人数据前说明用途，禁止账号轮换规避限额、转售和一般性 API 代理；后台请求需取得明确同意。发布的仓库基线没有顶层许可证，当前接入按免费本地桌面使用设计，分发前应核实项目授权与隐私披露。 [公开授权概览](https://developers.openai.com/siwc/token-sharing-open-source) · [登录](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) · [账号与续期](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions) · [模型与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) · [预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) · [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Codex 凭证存储源码](https://github.com/openai/codex/blob/main/codex-rs/login/src/auth/storage.rs) · [SIWC 条款](https://openai.com/policies/sign-in-with-chatgpt-terms/)

**Google。** Antigravity CLI 浏览器登录使用 Google OAuth，远程终端可手动完成授权。CLI 自己加载已有凭证，临期续期逻辑留给运行时。JHarness 能通过公开 ACP 的认证能力、模型选项和 Agent 会话运行任务，前提是保留官方 Agent 编排与权限语义。Google AI Pro/Ultra 的配额和模型按计划决定，企业另受管理员和合约约束。可超过配额的 AI credits 另受用户设置控制。检索时 Google FAQ 存在文案不同的快照，本方案以官网现行补充条款第 6 条及其 ACP 接入文档为依据。 [Antigravity 条款](https://antigravity.google/terms) · [ACP 集成](https://antigravity.google/docs/ide/extensions/acp/) · [CLI 登录](https://antigravity.google/docs/cli-install) · [CLI 命令与设置](https://antigravity.google/docs/cli-reference) · [Gemini CLI 迁移公告](https://docs.cloud.google.com/gemini/docs/release-notes)

**Anthropic。** Claude Code 走订阅浏览器 OAuth。macOS 优先 Keychain（有文件回退），Linux 用限权文件，Windows 用用户目录 ACL；凭证、刷新、过期和注销均由 CLI 处理。订阅登录失效且无法续期时用户重新登录。个人订阅包含的用量和模型由计划、当时目录、组织配置以及 CLI实际凭证确定；API Key、网关、云凭证可能改变计费归属。Agent SDK 的第三方产品接法使用 Console Key 或支持的云凭证。单独封装原版 Claude Code 为条件性路线，交付该功能前由项目维护方确认商业条款适用与接受。 [认证与续期](https://code.claude.com/docs/en/authentication) · [产品运行 Claude Code 的条件](https://code.claude.com/docs/en/legal-and-compliance) · [Anthropic 商业条款](https://www.anthropic.com/legal/commercial-terms)

## 阶段 3 · JHarness 当前架构

- Windows Electron 主进程与 React/Vite 界面位于 `apps/desktop`、`apps/ui`，Node CLI 在 `apps/cli`。Java 17 目标的 Maven 多模块在 `apps/backend`、`libs/agent-core`、`libs/agent-harness`、`libs/model-openai`。
- 桌面模型配置支持 DeepSeek 与 OpenAI-compatible。同一用户可保存多个配置，有默认、辅助、预设和逐回合选择。Electron `safeStorage` 把 API Key 加密后保存在 `settings.json` 的模型条目中。CLI 走参数或 `JHARNESS_*` 环境变量，缺省凭证与 Electron 的配置选择各自独立。渲染端收到的是 `hasKey`。见 [主进程](../../apps/desktop/electron/main.cjs#L104)、[模型 IPC](../../apps/desktop/electron/ipc-settings.cjs#L122)、[设置存储](../../apps/shared/settings-store.cjs)、[CLI](../../apps/cli/jharness-cli.cjs)。
- Electron 通过私有子进程 stdio JSON Lines 传模型参数；Java 将模型配置交给 AgentScope 的 `ModelRegistry`，解析到 DeepSeek/OpenAI-compatible 工厂，使用 `/chat/completions`。 `Model.stream(messages, tools, options)` 已是独立的 Flux 边界，负责输出文本、工具调用及用量，Agent 不读取凭证。见 [Backend.model](../../apps/backend/src/main/java/local/jharness/Backend.java#L1046)、[Model](../../libs/agent-core/src/main/java/io/agentscope/core/model/Model.java#L25)、[OpenAIChatModel](../../libs/model-openai/src/main/java/io/agentscope/extensions/model/openai/OpenAIChatModel.java)。
- `ConversationRuntime` 接受注入的主/辅助 `Model`。JHarness 的 AgentScope loop 在本进程做工具执行、用户审批、上下文、会话日志和恢复。OpenResearch 则把这些能力的一部分交给各厂商 Agent，自身协调项目、事件与会话。现有配置存储、Java 模型 SPI 和 SessionLog 分离，尚无统一的 OAuth 账号生命周期模块。见 [ConversationRuntime.Request](../../apps/backend/src/main/java/local/jharness/agent/ConversationRuntime.java#L55)。

## 阶段 4 · 集成设计

```mermaid
flowchart LR
    Settings["模型设置与会话选择"] --> Desktop["Electron 主进程"]
    Desktop --> Keys["现有 API Key 配置"]
    Desktop --> Accounts["ChatGPT 账号与 DPAPI 加密凭证"]
    Keys --> Models["Java Model 工厂"]
    Accounts <-->|"私有 stdio 凭证请求"| Responses["Responses 流式 Model"]
    Models --> Loop["现有 AgentScope 循环与工具审批"]
    Responses --> Loop
    Settings -. "独立 Agent 会话" .-> External["官方 Agent 适配器"]
    External -. "ACP" .-> Google["Antigravity CLI"]
    External -. "商业条款边界内的原版进程" .-> Claude["Claude Code"]
```

1. 模型配置继续用已有的模型 ID。授权类型由配置显式决定，旧配置缺省仍使用既有 API Key。ChatGPT 模型配置关联账号 ID，允许同一注册有多个模型配置。公开状态只包含账号标识、显示名和连接状态。登录、模型目录与注销由主进程 IPC 处理。
2. ChatGPT 动态注册与续期的唯一写入者是 Electron 主进程，复用应用单实例锁和现有原子设置更新。每个账号单独加密；公开设置、项目、会话、后台和子工具环境不持有 token。Java 每次推理通过私有 stdio 请求 access token；短期失效时以官方错误分类处理，登出撤销并清本地 token。模型请求固定发往官方地址。自动化调度不隐式使用订阅，直到增加明确的后台使用授权。
3. Java 新 `Model` 负责 Responses 消息和事件映射、命名空间内的本地函数工具、文本/图像输入、调用 ID 关联、用量、截断和终止检测。避免在 Agent 里添加厂商分支。快档位、上下文上限和可选工具取决于实际目录和官方预览能力；未知的上限交由现有运行时后备处理。
4. Google 的可行目标是与 JHarness 原生聊天并列的 ACP Agent 会话或显式子 Agent 工具。需要渲染 `session/update`、映射 `session/request_permission`、隔离会话 ID 和处理 `session/cancel`、模型选择、安装与登录状态。不能只把其答复抽回每一轮 Java `Model.stream`。
5. Claude 保留 API Key 路线。若发行方确认原版 Claude Code 的产品条款，可追加独立外部 Agent 模式。UI 发起的是原版 CLI 登录，控制权限、工具、充值/超额和会话都保留上游行为。

### 阶段 5 的首批文件与验收门槛

| 文件或范围 | 计划改造 | 验收 |
|---|---|---|
| `apps/desktop/electron/chatgpt-*.cjs`、`main.cjs`、`backend-client.cjs`、`preload.cjs` | OAuth、加密账号存储、模型目录，私有 stdio 凭证处理 | 新注册、重复授权、拒绝、签名/nonce 失败、并发续期、撤销、账号隔离，无真实密钥 |
| `apps/ui/src/SettingsDialog.jsx`、模型接入组件和输入区 | 浏览器登录、添加已授权模型、测试、退出、额度管理 | 设置可以完成选择，普通会话通过现有 Agent 发请求 |
| `apps/backend/src/main/java/local/jharness/Backend.java`、`.../model/` | 凭证请求边界与 Responses 映射 | SSE 正常/异常结束、函数工具、错误分类、既有 API Key 回归 |
| 桌面和 Java 自动化测试 | 模拟官方 OAuth 与 Responses 协议 | 本地编译、Java 单元和构建、Node 测试、前端构建 |

首批选用现有 Electron、Node 标准库、Java HTTP、Jackson 和 Reactor。OpenResearch 仅作为研究资料，本阶段不复制其代码。

## 阶段 5 · 实际交付

| 范围 | 文件 | 完成内容 |
|---|---|---|
| ChatGPT 账号 | [OAuth](../../apps/desktop/electron/chatgpt-oauth.cjs)、[账号管理](../../apps/desktop/electron/chatgpt-accounts.cjs)、[私有管道](../../apps/desktop/electron/backend-client.cjs) | 授权码和 PKCE、JWKS 验签、可用目录、每个账号的加密凭证、并发续期、撤销与重连。 |
| ChatGPT 模型 | [工厂入口](../../apps/backend/src/main/java/local/jharness/Backend.java)、[访问令牌请求](../../apps/backend/src/main/java/local/jharness/model/ChatGptCredentials.java)、[Responses Model](../../apps/backend/src/main/java/local/jharness/model/ChatGptPlanModel.java) | 通过原 Agent 运行，提供普通文本和图像输入、流式文本、命名空间函数、调用结果、上下文及用量映射。先确认流终止再提交工具调用。历史推理数据只对同一账号和模型回放。 |
| Antigravity Agent | [主进程 ACP](../../apps/desktop/electron/antigravity.cjs)、[聊天输入区](../../apps/ui/src/Composer.jsx)、[账号设置](../../apps/ui/src/AntigravityDialog.jsx) | 本机官方 `agy acp --sandbox` 执行整轮任务。用户在聊天输入区选择 Agent 和具体模型，流式回复和工具状态显示在主会话。JHarness 保存用户消息和回复，官方 ACP 恢复会话上下文。账号设置提供登录与连接状态。 |
| 桌面入口 | [主进程](../../apps/desktop/electron/main.cjs)、[预加载](../../apps/desktop/electron/preload.cjs)、[模型设置](../../apps/ui/src/SettingsDialog.jsx)、[ChatGPT 设置](../../apps/ui/src/ChatGptPlanSettings.jsx)、[输入区](../../apps/ui/src/Composer.jsx)、[应用](../../apps/ui/src/main.jsx)、[模型状态](../../apps/ui/src/model-connection.js)、[样式](../../apps/ui/src/style.css) | 同一设置页提供 ChatGPT、Antigravity 和 API Key。ChatGPT 登录后保存模型配置，再用现有会话和模型选择进行切换。 |
| 调度和验证 | [自动化](../../apps/desktop/electron/automation-scheduler.cjs)、[OAuth 测试](../../apps/desktop/test/chatgpt-accounts.test.cjs)、[ACP 测试](../../apps/desktop/test/antigravity.test.cjs)、[私有管道测试](../../apps/desktop/test/backend-client.test.cjs)、[Java 请求与 Agent 测试](../../apps/backend/src/test/java/local/jharness/model/ChatGptPlanModelTest.java) | 对定时任务继续使用 API Key。测试使用运行时生成签名和模拟模型服务，覆盖拒绝、过期、轮换、注销、流结束、限额、工具往返、取消和令牌通道。 |

### 使用与边界

- **ChatGPT** 在「设置 → 模型 → ChatGPT 套餐」完成浏览器授权、加载模型、测试连接并保存，回到输入区选择该模型。选择绑定的不同账号属于手动操作，应用遇到限额或登录失效会提示检查额度或重新授权。GPT‑6.2 Sol 等已有明确档位规格的模型可以在输入区选择推理强度。「默认」由服务端决定。此迭代只在桌面处理订阅登录，在用户手动发起的任务中使用。CLI、定时自动化以及预览明确不支持的原生工具、音视频和文档上传暂不开放。 [模型档位](https://developers.openai.com/api/docs/models)
- **Gemini** 安装官方 Antigravity CLI 后，在项目的会话输入区选择「Google Antigravity」，可再次打开选择器指定模型和推理强度，也可以选「选择其他模型或 Agent」切回已配置的 ChatGPT、DeepSeek 等模型。推理档位来自官方 ACP 返回的 `thought_level`。切换模型时更新可用档位，发送前由官方 Agent 应用所选值。跨 Agent 切换沿用同一会话，Antigravity 恢复官方会话并接收此前缺少的近期消息文本，JHarness 原生 Agent 从本地历史接续。登录和连接状态位于「设置 → 模型 → Gemini · Google Antigravity」。Google 账号、凭证和用量以 CLI 为准。若 CLI 未声明 ACP 注销，从官方 CLI 的 `/logout` 退出。 [ACP](https://antigravity.google/docs/ide/extensions/acp/) · [安装](https://antigravity.google/docs/getting-started?tab=cli) · [CLI 命令](https://antigravity.google/docs/cli/reference)
- **API Key** 已有 DeepSeek 和 OpenAI-compatible 配置继续适用。Google AI Studio Key 可使用其公开 OpenAI-compatible 基础地址 `https://generativelanguage.googleapis.com/v1beta/openai/`。Claude Console 的工作区 Key 可试用官方兼容层 `https://api.anthropic.com/v1/`。需要额外 workspace header 的组织 Key 以及完整 Claude Messages 能力应走原生适配器，当前兼容配置没有这些能力。Claude 订阅的独立原版 Agent 接入留到维护方确认商业条款后。 [Gemini 兼容层](https://aistudio.google.com/docs/openai) · [Claude 兼容层](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk) · [Claude Code 商业条件](https://code.claude.com/docs/en/legal-and-compliance)
- **依赖与许可证** 没有新增 Maven 或 npm 包，也没有分发外部 SDK 或二进制。运行 Gemini 任务依赖用户预装的 Google Antigravity CLI，适用 Google 的产品条款。

### 验证边界

| 本地检查 | 结果 |
|---|---|
| Maven 全模块 `-B test` | 5,138 项通过，56 项跳过，0 失败。Java 目标为 17。 |
| Java 订阅适配器测试及后端 `package` | 4 项通过，生成后端 JAR。 |
| `npm test` | 84 项通过，0 失败。含既有 API Key、任务流、会话恢复回归，以及新增 OAuth、令牌通道、ACP 与 Antigravity 推理档位验证。 |
| `npm run build:ui` | 通过。 |
| Electron 源码运行冒烟 | 通过。使用独立临时数据目录和自带 Java 17 运行时。 |

早期验证覆盖 Electron 设置入口、API Key 编辑界面和 CLI 缺失提示。随后在 Windows 安装官方 Antigravity CLI 1.5.22，实测通过桌面端已有登录读取模型目录及不同模型对应的 `thought_level` 推理档位（含多档位、三档位、无档位及已失效模型回退）、从 JHarness 主聊天发送消息，并在退出重开后恢复历史和继续真实对话。ChatGPT 外部账号授权、实际模型推理和注销仍需用符合条件的账号验证。
