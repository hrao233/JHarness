---
name: pdf
description: 读取、创建、合并、拆分和填写 PDF；涉及页面内容或版式时渲染并检查。扫描件先判断是否存在文本层。
---

# PDF

JHarness 适配工作流。公开上游参考与许可证保存在 upstream/；使用下面的本地工具约定。

1. 调用 `document_runtime` 获取随包 Python 与文档工具路径。通过 `run_command` 执行脚本，沿用当前权限规则。
2. 用 `& $env:JHARNESS_PYTHON $env:JHARNESS_DOCUMENT_TOOL inspect "输入.pdf"` 读取文本及页码。文本为空时先渲染确认是否为扫描件；内置基础包不包含 OCR，不要编造识别结果。
3. 新建 PDF 可使用 `reportlab`。合并、拆分、页面重排、元数据或表单用 `pypdf`。在项目内编写 Python 脚本并用随包解释器执行。保留用户原件，将修改结果写到新文件。
4. 简单文稿可用 `create "输出.pdf" --spec "内容.json"`。JSON 包含 `title` 和字符串数组 `paragraphs`；此快速模板支持中文。复杂布局自行编写 ReportLab 脚本。
5. 用 `render "输出.pdf" --output "预览目录"` 渲染最终文件，调用 `read_file` 读取各 PNG 检查文本、字体、截断与分页。预览目录应为空。
6. 表单需验证字段树和值，视觉检查不能替代字段检查。签名文档的修改可能使签名失效；按用户明确要求处理。
7. 用 `deliver_artifact` 交付最终文件。说明无法提取的扫描内容或未完成的验证。

命令前缀均为 `& $env:JHARNESS_PYTHON $env:JHARNESS_DOCUMENT_TOOL`。完整参数用 `--help` 查看；Python 中 `from pypdf import PdfReader, PdfWriter`、`import pypdfium2` 可直接使用，无需 pip 安装。
