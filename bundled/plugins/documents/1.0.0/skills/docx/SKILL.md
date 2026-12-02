---
name: docx
description: 读取、创建、编辑 Word DOCX，保留段落、表格与样式，并渲染逐页检查；旧版 DOC 可先转换为 DOCX。
---

# Word 文档

JHarness 适配工作流；upstream/ 保留公开上游参考和许可，其中其他宿主的命令并非本应用工具。

1. 调用 `document_runtime`，用 `run_command` 执行 `& $env:JHARNESS_PYTHON $env:JHARNESS_DOCUMENT_TOOL inspect "输入.docx"`。这会提取段落和表格；审查页眉、批注、修订或图片时还须检查相应 OOXML 或渲染结果。
2. 用随包 `python-docx` 编写项目内 Python 脚本：`from docx import Document`。读取原文和模板后做局部修改，保留未要求修改的样式、表格、页眉页脚和图片。对跨 run 文本应保持格式映射，不要直接重写整个 paragraph.text。
3. 新建简单文稿可调用文档工具 `create "输出.docx" --spec "内容.json"`，JSON 含 `title` 和 `paragraphs`。复杂文稿使用原生标题、列表、表格和分页设置，不以空格排版。
4. 批注和修订按实际 OOXML 结构验证；接受修订须有用户要求。需要细节时查看 `upstream/` 相关参考，但调用本应用提供的解释器与库。
5. 调用文档工具 `render "输出.docx" --output "空的预览目录"`。随包 LibreOffice 转换后生成 PNG；用 `read_file` 检查每页图片的分页、字体、表格和内容溢出。编辑后重新渲染。
6. 旧 `.doc` 用 `convert "输入.doc" --format docx --output "转换目录"` 转换后再编辑。说明复杂版式可能与 Microsoft Word 略有差异。
7. 用 `deliver_artifact` 交付可编辑 DOCX；预览图与转换中间文件只在用户需要时交付。

所有文档工具子命令的前缀：`& $env:JHARNESS_PYTHON $env:JHARNESS_DOCUMENT_TOOL`。自写脚本使用 `& $env:JHARNESS_PYTHON "项目内脚本.py"`。保留输入文件，输出到新路径。
