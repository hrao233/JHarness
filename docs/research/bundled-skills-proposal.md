# JHarness 基础技能随包分发候选

核验日期：2026-12-02。本文仅供选型讨论：只读取公开上游文件，没有下载技能到本机、安装依赖或修改应用。下列“建议”属于 JHarness 产品判断，尚未完成 Windows 运行验证。

## 建议先讨论的首批范围

建议首批选择 **frontend-design、skill-creator、systematic-debugging**，适配完成后作为基础包；**webapp-testing** 作为第四个候选，取决于是否愿意同时解决浏览器执行依赖。安全审查、GitHub CI、PDF、Word 可作为后续可选包。技能文件存在不等于对应运行环境已经具备。

| 候选与一手来源 | 实际用途 | 已核验许可 | 依赖与 JHarness 适配 | 建议 |
| --- | --- | --- | --- | --- |
| [Anthropic frontend-design](https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md) | 页面视觉方向、排版、布局及自检 | [Apache-2.0](https://github.com/anthropics/skills/blob/main/skills/frontend-design/LICENSE.txt) | 核心是文字指导，无固定解释器；实际构建依赖目标项目。截图为能力允许时使用。需要明确服从既有界面和用户参考图，不能每次强行重设计 | 首批 |
| [OpenAI skill-creator](https://github.com/openai/skills/blob/main/skills/.system/skill-creator/SKILL.md) | 把重复工作整理为 SKILL.md 与资源目录 | [Apache-2.0](https://github.com/openai/skills/blob/main/skills/.system/skill-creator/LICENSE.txt) | 初始化、验证脚本需要 Python；[验证脚本](https://github.com/openai/skills/blob/main/skills/.system/skill-creator/scripts/quick_validate.py) 导入 PyYAML。需改安装目标、宿主称呼和 agents/openai.yaml 元数据约定 | 首批，选择适配来源而非原样照搬 |
| [obra/systematic-debugging](https://github.com/obra/superpowers/blob/main/skills/systematic-debugging/SKILL.md) | 复现、追踪根因、单一假设验证与回归检查 | 仓库 [MIT](https://github.com/obra/superpowers/blob/main/LICENSE) | 核心无固定解释器，示例有 Bash/macOS 命令；正文引用 superpowers:test-driven-development 与 verification-before-completion，且需相邻参考文件。应改成 JHarness 可执行流程，去掉不存在的技能入口 | 首批；这是作者维护的第三方项目，不是 Claude/OpenAI 官方技能 |
| [Anthropic webapp-testing](https://github.com/anthropics/skills/blob/main/skills/webapp-testing/SKILL.md) | 本地网页交互检查、DOM、截图和日志 | [Apache-2.0](https://github.com/anthropics/skills/blob/main/skills/webapp-testing/LICENSE.txt) | 原版使用 Python Playwright、浏览器二进制、with_server.py；不能假定 JHarness 自带 Chromium 就能直接替代这套接口。需要选原版依赖路线，或改用 JHarness 实际浏览器工具；替换 /tmp、Shell 例子并检查持续联网页面的等待条件 | 有条件首批 |
| [OpenAI security-best-practices](https://github.com/openai/skills/blob/main/skills/.curated/security-best-practices/SKILL.md) | 指定语言/框架的安全审查 | [Apache-2.0](https://github.com/openai/skills/blob/main/skills/.curated/security-best-practices/LICENSE.txt) | 以文字与 references 为主，不要求固定解释器；原版明确支持 Python、JS/TS、Go，不包含 Java 专项规则。保留明确请求时触发的边界，不能当通用 Java 安全专家 | 第二批可选 |
| [OpenAI gh-fix-ci](https://github.com/openai/skills/blob/main/skills/.curated/gh-fix-ci/SKILL.md) | 获取 GitHub PR 的 Actions 失败日志并修复 | [Apache-2.0](https://github.com/openai/skills/blob/main/skills/.curated/gh-fix-ci/LICENSE.txt) | Python、gh CLI、GitHub 登录和网络；原版要求提出方案后确认，外部 CI 不支持。需要适配 JHarness 授权策略与已有 GitHub 工具；不应让技能重复要求已给过的授权 | 第二批可选 |
| [Anthropic pdf](https://github.com/anthropics/skills/blob/main/skills/pdf/SKILL.md) | 提取、合并、生成 PDF，按任务扩展 OCR/表单 | [Apache-2.0](https://github.com/anthropics/skills/blob/main/skills/pdf/LICENSE.txt) | Python，常用 pypdf/pdfplumber/reportlab；按功能使用 Poppler、OCR 的 Tesseract 等。需按能力检测，不能把 OCR 缺失描述为整个 PDF 技能不可用 | 通用文档包候选 |
| [Anthropic docx](https://github.com/anthropics/skills/blob/main/skills/docx/SKILL.md) | Word 创建、XML 编辑、批注及渲染检查 | [Apache-2.0](https://github.com/anthropics/skills/blob/main/skills/docx/LICENSE.txt) | Node/npm docx、Python 辅助脚本，读取与渲染涉及 Pandoc、LibreOffice、Poppler。原文假设部分包预装，JHarness 必须改为真实检测；修订接受与渲染仍需实际验证 | 通用文档包候选，暂不算轻量默认技能 |

## 两个容易过时的事实

1. [openai/skills README](https://github.com/openai/skills/blob/main/README.md) 当前已声明弃用，并将当前示例指向 [openai/plugins](https://github.com/openai/plugins)。因此它适合作为可审计、可固定版本的参考来源，但不能承诺仍持续维护这些旧目录。本次已检查 plugins 树，没有发现上述三个同名技能路径，未假定存在一对一迁移。
2. Anthropic 的 Office/PDF 许可不能凭历史记忆或仓库标签判断。本次分别读取 [docx](https://github.com/anthropics/skills/blob/main/skills/docx/LICENSE.txt)、[pdf](https://github.com/anthropics/skills/blob/main/skills/pdf/LICENSE.txt)、[pptx](https://github.com/anthropics/skills/blob/main/skills/pptx/LICENSE.txt)、[xlsx](https://github.com/anthropics/skills/blob/main/skills/xlsx/LICENSE.txt) 的 LICENSE.txt，当前均为 Apache-2.0。实际再分发还要保留适用通知、标明修改，并核对所带文件和运行依赖的独立许可证；[THIRD_PARTY_NOTICES](https://github.com/anthropics/skills/blob/main/THIRD_PARTY_NOTICES.md) 列有其他许可，不能把整个依赖树归为 Apache。

Anthropic 的 [skill-creator](https://github.com/anthropics/skills/blob/main/skills/skill-creator/SKILL.md) 也是 Apache-2.0，但新版包含并行评测、Claude 运行、评测查看器和触发率优化流程；适配负担比基础创建器更大，不建议两种创建器同时默认启用。[pptx](https://github.com/anthropics/skills/blob/main/skills/pptx/SKILL.md) 涉及 PptxGenJS、Python、LibreOffice、Poppler；[xlsx](https://github.com/anthropics/skills/blob/main/skills/xlsx/SKILL.md) 涉及 openpyxl/pandas 和 LibreOffice 公式重算，可在文档能力包单独讨论。

## 分发目录与版本方案

“全局可用”是发现范围，不要求特定磁盘位置。针对当前解压使用的交付方式，可以设计包内的便携扩展库：`win-unpacked/resources/skills/` 放随版本发布的内置技能，`win-unpacked/data/skills/` 放用户新增或修改的技能，`win-unpacked/data/plugins/` 放插件的注册信息与安装快照。打包时附目录说明文件，解压后就能看到入口；界面提供“打开技能文件夹”和“打开插件文件夹”。这不自动意味着会话、凭据等所有应用数据也已便携化。

当前实现还不是此方案：`packaging/windows/package.cjs` 会清空重建输出目录，`apps/desktop/electron/release-manifest.cjs` 对发布树逐文件检查，包括额外文件；后端插件管理还使用注册配置与快照。因此实现时须区分受发布清单管理的程序资源和可变的 data 目录，更新保留 data，桌面与 CLI 共用解析规则，并迁移已有 AppData 技能和插件注册信息。仅在包内新建文件夹不会改变扫描路径，也不能把插件改为随意复制后自动执行。

另一个可选方案是保留 AppData 用户库，仅把内置技能放入 `resources/skills/`，方便多个程序副本共享。两种方案都可以在 UI 中呈现一个去重后的技能列表，把来源放在详情中；无需让普通用户在“全局/项目”之间作日常选择。本文建议与用户确认便携扩展库和首批技能名单后再实现，不把这些路径描述为已有功能。

建议发布时固定 `repository + commit + skill path`，携带完整引用文件、适用 LICENSE/NOTICE 与修改说明，在清单记录每个文件 SHA-256、依赖版本和适配版本，不从 main 自动拉取。当前核验的上游提交为：

| 来源 | 本次读取时 main 提交 |
| --- | --- |
| [anthropics/skills](https://github.com/anthropics/skills/commit/6e83444ffacecd38b93d1be8381967de84a427f6) | `6e83444ffacecd38b93d1be8381967de84a427f6` |
| [openai/skills](https://github.com/openai/skills/commit/49f948faa9258a0c61caceaf225e179651397431) | `49f948faa9258a0c61caceaf225e179651397431` |
| [obra/superpowers](https://github.com/obra/superpowers/commit/22f0b463e7a5e579904dd6211a520321035526f7) | `22f0b463e7a5e579904dd6211a520321035526f7` |
| [openai/plugins](https://github.com/openai/plugins/commit/981b02c0c44058b595f3b4180002c3ae3c806d40) | `981b02c0c44058b595f3b4180002c3ae3c806d40` |

下一步应先确定首批名单，再基于上述固定提交重新取文件并核对哈希、适配工具名称与路径，最后在干净 Windows 环境验证发现、触发、脚本运行和升级保留。本文没有执行这些安装或兼容性验证。
