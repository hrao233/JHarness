---
name: pptx
description: 读取、创建、编辑 PowerPoint PPTX 演示文稿，制作可编辑幻灯片并逐页检查版式；支持旧版 PPT 转换。
---

# PowerPoint

本技能使用 JHarness 本地 Python 和 LibreOffice，不需要云端幻灯片服务。upstream/ 是公开上游参考，部分 Node 脚本不属于当前运行路线。

1. 调用 `document_runtime` 确认路径。先读取用户材料与模板，确定页数、叙事顺序和交付格式。已有 PPTX 用文档工具 `inspect` 提取文本和表格，涉及设计时用 `render` 查看原始版式。
2. 使用随包 `python-pptx`：`from pptx import Presentation`，在项目内写构建或编辑脚本，以 `& $env:JHARNESS_PYTHON "脚本.py"` 运行。内容应由原生文本、图形、表格、图表组成；保留用户模板和未修改页面。
3. 快速创建可用文档工具 `create "输出.pptx" --spec "内容.json"`，结构为 `{"slides":[{"title":"标题","body":["第一点","第二点"]}]}`。这是简单模板；正式演示应根据内容编排，而非将长文塞满每页。
4. 旧 `.ppt` 用 `convert "输入.ppt" --format pptx --output "转换目录"`。修改文件另存为新路径。
5. 用 `render "输出.pptx" --output "空的预览目录"` 生成每页 PNG。用 `read_file` 检查所有页面的标题、对齐、重叠、文字截断和图表标签；修复后重新渲染。检查实际保存的页数和文本。
6. 用 `deliver_artifact` 交付可编辑 PPTX。LibreOffice 渲染不是 PowerPoint 动画/宏验收；如用户要求动画、复杂模板或无损往返，说明实际验证范围。

文档工具前缀：`& $env:JHARNESS_PYTHON $env:JHARNESS_DOCUMENT_TOOL`。基本环境已包含 Python、python-pptx、Pillow、LibreOffice、PDF 渲染器，无需首次联网安装。
