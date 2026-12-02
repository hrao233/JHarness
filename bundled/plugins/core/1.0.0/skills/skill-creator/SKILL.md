---
name: skill-creator
description: 将重复任务整理成可复用 Skill，创建或更新 SKILL.md、参考材料和脚本，并验证发现与使用流程。
---

# 创建技能

这是针对 JHarness 的创建流程，借鉴 OpenAI skill-creator。原始版本及许可位于 upstream/。

1. 从用户的实际例子确定触发条件、输入、产物和完成标准。将稳定步骤写入技能，把易变事实留给运行时查询。
2. 调用 `document_runtime` 获取 `skillsDirectory`。默认安装到此个人技能目录，所有项目可用。如任务权限只允许项目内编辑，先在项目内生成技能文件夹，再明确提供安装路径；保持既有授权边界。
3. 创建 `<skill-name>/SKILL.md`，使用 UTF-8 和 YAML frontmatter，必填 `name`、`description`。名称用小写连字符；description 写清具体触发条件。主体给出操作顺序和可检查的完成标准。
4. 参考材料放 `references/`，可重复执行的代码放 `scripts/`。明确何时读取哪个文件。脚本用相对路径或运行时返回的路径，不写开发者本机的绝对位置。
5. 使用随包 Python/PyYAML 检查 frontmatter、引用文件存在与脚本语法。用一个真实任务验证流程、输出和失败提示；脚本执行沿用 `run_command` 门禁。
6. 确认技能在下次会话和 `/` 搜索中可见，说明实际安装目录。修改内置技能时在个人目录创建同名适配版，保留内置来源。

JHarness 不需要 `agents/openai.yaml`，也不调用 Codex 专属工具。已有技能更新前先阅读并保留适用内容，避免同时安装多个同名副本。
