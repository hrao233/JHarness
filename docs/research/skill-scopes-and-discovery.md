# Skill 的安装范围、发现与选择：Harness 官方实现调研

调研日期：2026-12-02，Asia/Shanghai。主体核对 Codex、Claude Code、Gemini CLI、OpenCode、GitHub Copilot CLI、Cline，并补充 DeepSeek Harness、Hermes、Pi 和 OpenClaw 的官方资料。本次记录产品机制、本机文件核验和设计建议，没有修改 JHarness 的 UI 或运行逻辑，也没有运行这些外部产品的交互测试。官网是滚动文档，本文对应本次读取内容；特别是 OpenCode 当前主文档为 V2，不能与旧版行为混写。

## 对当前问题的判断

“使用 Skill 时不应先区分全局和项目”是合理的产品方向；“底层不应再保留项目来源”是另一项更大的决策。前者可以通过统一搜索、合并重复来源和清楚的冲突处理完成，后者会影响团队共享、版本固定及不同项目的流程差异。本机核对已确认，截图对应测试项目与全局目录存在四组完整重复的技能；面板又直接拼接两份目录结果，因此会显示八行。这里有可以直接解释的列表重复问题，详见本机核验部分。

Agent Skills 格式定义的是含 `SKILL.md`、元数据与可选资源的目录；标准字段没有要求 Skill 必须声明 global/project 身份。[格式规范](https://agentskills.io/specification) 官方接入指南也明确：规范不强制目录放在哪里，扫描哪些目录取决于宿主环境。因此，**Skill 是能力包，全局/项目是宿主的安装、发现和生效策略；两者不必成为用户调用时的两种能力类型**。[宿主接入指南](https://agentskills.io/client-implementation/adding-skills-support#where-to-scan)

## 十款 Harness 的速查表

此表只概括后文已有来源支持的机制，不表示各家采用相同 UI。

| Harness | 保留个人/项目等来源 | 同名如何处理 | 显式调用入口 |
| --- | --- | --- | --- |
| Codex | 是 | 不合并，都可能出现在选择器 | CLI/IDE：`$`、`/skills` |
| Claude Code | 是 | 企业 > 个人 > 项目，插件命名空间并存 | `/skill-name` |
| Gemini CLI | 是 | 工作区 > 用户 > 扩展 > 内置 | `/skills` 管理；模型 `activate_skill` 激活 |
| OpenCode V2 | 是 | 同 ID 后注册覆盖，name 仅为显示名 | `@skill-id` |
| Copilot CLI | 是 | first-found，项目先于个人 | `/skill-name`、`/skills` |
| Cline | 是 | 全局同名优先于项目 | `/` 建议中的技能命令 |
| DeepSeek Harness | 是 | 统一 registry 返回每个名字的获胜摘要 | 本文未核对 GUI 命令 |
| Hermes | 是 | 项目 > 本地 > create_dir > 外部；同层歧义用路径 | `/<skill-name>` 等统一解析表面 |
| Pi | 是 | first-discovered，告警 | `/skill:name` |
| OpenClaw | 是 | 高优先级文件来源获胜，个人 library另有身份/修订 | UI `$` 搜索及斜杠命令 |

## 六款主流 Harness 的详细证据

以下每款的事实集中列于各自段落。这里的“个人/用户”通常对应单个用户跨项目可用，并不等于操作系统所有用户共享。

### Codex：保留多来源，同名项可以并存

官方当前列出 REPO、USER、ADMIN、SYSTEM 来源。仓库中扫描当前目录到仓库根之间的 `.agents/skills`；个人目录为 `~/.agents/skills`，另有管理员和内置技能。**同名 Skill 不合并，两者都可能出现在选择器**；不能把 Codex 描述成“项目同名自动覆盖全局”。CLI/IDE 可通过 `/skills` 或 `$` 明确选择，也支持模型按描述自动使用；先提供名称和描述，使用时再读正文。[Codex 官方 Skill 文档，当前重定向到 ChatGPT Learn](https://learn.chatgpt.com/docs/build-skills)

“安装”与“发现”也可能由不同组件处理：OpenAI 官方 `skill-installer` 当前默认安装到 `$CODEX_HOME/skills`（默认 `~/.codex/skills`），并支持 `--dest`。该事实来自安装器，不应据此声称最新发现文档只支持这个目录。两份官方材料展示了不同层面的路径；跨版本兼容细节需按实际客户端核对。[官方安装器](https://github.com/openai/skills/blob/main/skills/.system/skill-installer/SKILL.md#behavior-and-options)

### Claude Code：个人同名优先，插件以命名空间并存

个人技能位于 `~/.claude/skills`，项目技能在 `.claude/skills`，还支持企业、嵌套目录、额外目录和插件来源。企业/个人/项目的相同目录或文件名按 **企业 > 个人 > 项目** 决定 `/name` 运行谁。插件使用 `/plugin-name:skill-name`，可以与本地同名能力并存；嵌套或额外目录也有前缀规则，不能把所有同名冲突简化成一条覆盖链。`/skill-name` 是调用入口，`/skills` 提供管理；按描述发现，调用后加载内容。Skill 可随仓库提交或由插件分发。[Claude Code 官方 Skills 文档](https://code.claude.com/docs/en/skills#resolve-skills-that-share-a-name)

### Gemini CLI：工作区覆盖个人，管理范围与调用分开

发现顺序从低到高为内置、扩展、用户、工作区；用户支持 `~/.gemini/skills` 与 `~/.agents/skills`，工作区支持对应的 `.gemini/skills` 与 `.agents/skills`。同名用高优先级版本，同层 `.agents` 优先。`gemini skills install` 支持 Git/本地来源，`--scope user|workspace` 默认 user；`/skills list`、reload、enable/disable 用于管理。模型通过 `activate_skill` 请求激活，文档说明 UI 会显示名称、用途和目录并请求同意，再注入正文。元数据、指令和资源分层加载。[Gemini CLI 官方 Agent Skills 文档](https://geminicli.com/docs/cli/skills/)

### OpenCode V2：按 ID 解析，显示名与身份分离

当前主文档支持全局 `~/.config/opencode/skills`、项目 `.opencode/skills`，以及 `.claude/skills`、`.agents/skills` 兼容目录；也可通过 `skills` 配置增加本地目录和 HTTP 目录。**路径决定 ID，frontmatter 的 name 只是显示名**；相同 ID 由后注册来源覆盖。原生项目来源优于原生全局，显式配置最后注册；兼容来源还有独立顺序，不能概括成所有项目路径都优先于所有全局路径。模型收到 ID/名称/描述，通过 `skill` 工具读取正文；用户可用 `@skill-id` 指定，支持文件按需读取。[OpenCode V2 官方 Skills 文档](https://opencode.ai/docs/skills/#precedence)

### GitHub Copilot CLI：项目优先，一套命令查找和管理

CLI 文档支持仓库 `.github/skills`、`.claude/skills`、`.agents/skills`，以及个人 `~/.copilot/skills`、`~/.agents/skills`。可复制技能目录或用 `copilot skill add` 添加；`/skills list` 查可用项，`/skills get NAME` 查位置，reload 刷新。模型可按任务选取，用户也可 `/skill-name` 指定；选中后将 `SKILL.md` 注入上下文。[CLI 添加和使用技能](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills)

命令参考明确同名采用先发现者，项目 `.github`、`.agents`、`.claude` 及继承项目来源排在个人来源之前，之后还有插件、自定义目录等来源。这里只核对 CLI 的优先级，不能推广到全部 Copilot 产品。[CLI Skills reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#skills-reference)

### Cline：管理面板保留范围，调用可以是统一斜杠入口

官方说明有 Skills 管理标签页，可创建模板、启停技能；个人目录是 `~/.cline/skills`，项目推荐 `.cline/skills`，兼容 `.clinerules/skills` 和 `.claude/skills`。其规则是 **全局同名优先于项目**。用户在聊天输入 `/` 可选择已启用技能，模型也可按描述通过 `skills` 工具激活。先载入名称/描述，触发后读取正文，资源按需读。因此，“管理时显示来源”和“调用时使用统一入口”能够同时成立。[Cline 官方 Skills 文档](https://docs.cline.bot/customization/skills)

## 另外四款：更直接的统一目录参考

| Harness | 官方记录的来源与冲突行为 | 对当前讨论的意义 |
| --- | --- | --- |
| DeepSeek Harness | 本地 provider 的优先级为项目 `.dsh/skills`、项目 `.agents/skills`、自定义、用户 `.dsh/skills`、用户 `.agents/skills`，另有更低的 bundled 来源。[本地发现 provider](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/skill/skill-filesystem/README.md#roots-and-priority) registry 返回一个合并目录，每个名称只保留获胜摘要，由所有消费者共用；正文按需加载，发现与加载间名称改变会拒绝旧选择。[Skill registry](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/skill/skill/README.md#what-the-registry-gives-you) | 最接近“多来源存储、一份解析后的能力目录”，比只在前端删除重复行更完整；此处依据核心包文档，不声称当前所有 GUI 已采用某种布局 |
| Hermes | 项目 `.hermes/skills` 和 `.agents/skills` 优先于本地 `~/.hermes/skills`、create_dir、external_dirs；跨目录同名隐藏被覆盖版本并记录警告，同目录不同技能重名要求用完整相对路径；插件有命名空间。[官方 Skills System](https://hermes-agent.nousresearch.com/docs/user-guide/features/skills#duplicate-skill-names) | 明确要求各个表面使用同一名称解析规则，同时保留来源与歧义解释 |
| Pi | 支持用户和项目技能，也扫描 `.agents/skills` 兼容位置；重名保留首先发现者并警告。先提供名称/描述/路径，模型按需读正文，用户可 `/skill:name` 强制加载；支持 npm/git 包分发。[官方 Skills](https://docs.pi.dev/latest/skills) | 支持统一命令发现，但这一页没有完整规定各类来源的总扫描顺序，不能仅凭 first-found 推断个人与项目谁赢 |
| OpenClaw | 文件来源从工作区 `skills`、项目 `.agents/skills`、个人 `.agents/skills`、managed、workshop、bundled 到额外目录，按名称选择高优先级版本；个人 library 另按身份和修订选择。Control UI 输入 `$` 搜索当前 agent 可用技能，存在安装到工作区与 `--global` 的选择。[官方 Skills](https://docs.openclaw.ai/tools/skills#loading-order) | 官方明确描述了统一输入框选择体验，同时仍保留安装范围与多来源规则 |

## 可以确认的共同点与差异

共同点是“先发现能力，再按需激活”，不是一开始注入每个技能的全部正文。安装范围回答“技能从哪里来、在哪些项目可见”，调用回答“本轮要使用什么”。把两个问题放在同一个默认选择列表里，会让来源信息抢占能力信息。

**不存在本次证据支持的统一同名规则。** Gemini 与 Copilot CLI 让项目版本优先；Claude Code 与 Cline 让个人/全局版本优先；Codex允许同名选择器项并存；OpenCode V2按 ID和注册顺序处理。Agent Skills 接入指南把项目覆盖用户称为通用惯例，但它是宿主实现建议，不能用来替代各产品明确写出的事实。[接入指南的冲突建议](https://agentskills.io/client-implementation/adding-skills-support#handling-name-collisions)

文档中有统一命令入口，不足以证明 GUI 自动隐藏所有重复项。Codex明说选择器可能出现同名项，Cline描述了面板与斜杠建议，OpenClaw描述了 `$` 搜索；Hermes明确说跨目录被覆盖副本隐藏，DSH明确提供获胜者目录。本次没有逐款运行 UI，没有证明各家最终菜单每行怎样显示来源。

## JHarness 本机核验：重复列表与运行时解析是两条路径

本轮对 `jharness-test-playground` 与 `%APPDATA%/JHarness/workspaces/skills` 做了只读核对。项目内的 `skills/security-best-practices` 及 `.agents/skills/{frontend-design,mcp-builder,skill-creator}` 各有一个全局对应目录；每组相对文件清单及每个文件的 SHA256 全部一致。文件数量分别为 frontend-design 2、mcp-builder 11、skill-creator 18、security-best-practices 13，均包含 `SKILL.md`。因此，这四组可确认是完整目录副本，证据不限于名称或正文相同。调用 `projectParts(..., { metadataOnly: true })` 得到八条候选，四对名称与截图吻合。这个结论只适用于本轮核对的测试项目与目录。

源码解释了为什么会出现：Electron 的 `projectParts()` 把项目发现结果与全局结果 `concat`，没有先统一解析身份；`skillParts()` 用目录名生成显示名。[发现实现](../../apps/desktop/electron/context-parts.cjs#L170) Composer 对筛出的条目直接 `map` 渲染，只给全局条目加“全局”字样；项目行没有对称标签。[选择菜单](../../apps/ui/src/Composer.jsx#L321)

另一方面，普通会话运行时依次注册全局、项目 `skills`、项目 `.agents/skills` 仓库，[注册顺序](../../apps/backend/src/main/java/local/jharness/agent/ConversationToolkit.java#L136) 中间件按解析出的 Skill 名称写入 Map、后者覆盖前者，因此同名实际优先级为 `.agents/skills` > `skills` > 全局。[运行时合并](../../libs/agent-harness/src/main/java/io/agentscope/harness/agent/middleware/HarnessSkillMiddleware.java#L393) **这说明附件候选目录与运行时自动发现目录的身份、合并方式没有完全统一。** 它不证明选择附件时一定使用了错误正文；附件发送链路需要单独回归，不能仅用自动发现优先级替代验证。

## 对 JHarness 的建议：一个可用技能列表，来源进入详情

以下是针对 JHarness 的设计建议，与前文各产品已记录的事实分开。

### 默认使用方式

1. **默认个人技能库，一次安装，在所有项目可用。** 日常入口统一为“技能”，直接搜索能力名、用途和插件名；不要求先点“全局/项目”。技能列表与输入框 `/`、`@` 使用同一份解析结果，避免面板显示一个版本、发送时读取另一个版本。
2. 普通行优先显示名称和一句用途；详情再展示来源路径、提供者、适用范围和实际生效版本。必要的冲突用“使用项目版本”等简短状态说明，不把每项都按存储范围复制为两行。
3. 项目技能作为可选的兼容/高级来源：需要随仓库共享流程时再启用或配置，普通安装不强迫用户先选范围。管理页默认也显示统一目录；“仅当前项目”等筛选与安装范围放进详情或高级选项，不把界面重新分成必须分别管理的两套技能。

### 同名与重复的处理需要分情况

| 发现的情况 | 建议行为 | 原因 |
| --- | --- | --- |
| 同一文件经不同扫描路径/链接发现 | 解析真实路径后只注册一次，详情保留来源映射 | 用户面对的是同一份技能 |
| 不同目录中技能及关联资源完全相同 | 可折叠为一个能力，显示多个来源 | 避免重复，但不能只比较 `SKILL.md` 就断言资源一致 |
| 名字相同，正文或脚本不同 | 显示冲突或版本来源，采用明确优先级；详情可查看其他版本 | 同名不代表同一能力，不能静默丢掉内容 |
| 不同插件都提供 `review` | 使用提供者/命名空间区分，可按名称统一搜索 | 不能把独立产品能力误合并 |

对 JHarness，可以选择“项目定制覆盖个人默认”作为产品规则，因为仓库中的评审、打包或发布流程往往有明确差异；但这是一个需要明示的产品选择，不能用“其他 Harness 都如此”论证。确定规则前，还需核对现有插件和内置能力的身份规则。建议使用稳定 ID、来源与路径表达身份，名称只承担显示和搜索；显式选择应绑定具体解析结果，发送时复核它仍存在，避免列表刷新后悄悄切到另一份。

### 是否删除项目作用域

| 方案 | 得到什么 | 需要承担什么 |
| --- | --- | --- |
| 保留多来源，统一默认列表 | 个人技能复用，团队技能随仓库，项目可固定版本；列表能减少重复 | 要实现稳定身份、冲突诊断和生效解释 |
| 所有技能都放个人全局目录 | 单用户管理位置更少 | 仓库不能自然携带流程；全局更新可能影响多个项目；不同版本仍需命名或配置处理 |
| 一个集中技能库，项目仅保存启用/版本引用 | 集中管理同时保留项目差异 | 要解决同步、离线可用、引用版本和团队分发，复杂度较高 |

当前更合适的方向是第一项：默认一次安装、各项目复用，让用户看到一个清楚的“可用技能”集合；项目来源保留为可选扩展。截图中四组完整副本可以折叠展示，**本轮不自动删除任何技能文件**。若以后确实希望集中库，也可把项目里的实体技能迁成项目引用；无需为了消除菜单重复，先删掉项目差异表达能力。

## 后续若实施，应怎样验收

本轮没有执行这些变更与测试。建议验收至少覆盖：无重名时只出现一行；同一真实文件只出现一次；内容不同的同名技能可以看懂哪个生效；选择的技能与发送时注入的正文一致；插件同名能力不被误合并；切换项目后可用集合准确变化；大量技能仍能搜索；未选中技能不批量注入正文；只删除一个来源不会误删其他来源。

尚待核实的是各款实际安装版本与官网的差异、Codex新旧目录兼容细节、各 GUI 的重复项细节，以及未来 JHarness统一目录与附件发送路径的回归行为。它们不影响本次核心判断：**调用入口可以统一，底层仍保留来源、范围与冲突规则。**
