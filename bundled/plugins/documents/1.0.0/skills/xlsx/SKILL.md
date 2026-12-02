---
name: xlsx
description: 读取、创建、编辑 Excel XLSX 表格、公式和图表，检查计算结果并保留已有工作簿结构。
---

# Excel

调用 `document_runtime` 获取内置环境，通过 `run_command` 使用随包 Python。`openpyxl` 和 `xlsxwriter` 已包含；上游参考在 upstream/，其他宿主的服务接口不适用于 JHarness。

1. 读取工作表名称、表头、数据类型和公式。文档工具 `inspect "输入.xlsx"` 返回公式表达式；读取缓存值时用 openpyxl 的 `data_only=True`，两者应区分。
2. 用 `openpyxl.load_workbook` 编辑原文件的副本；新建可用 `Workbook` 或 XlsxWriter。用公式表达计算关系，保留未要求修改的单元格和样式。
3. 快速生成可用文档工具 `create "输出.xlsx" --spec "内容.json"`，结构为 `{"sheets":{"Sheet1":[["项目","金额"],["A",100],["合计","=SUM(B2:B2)"]]}}`。
4. openpyxl 不计算公式。需要计算结果时，用文档工具 `convert "输出.xlsx" --format xlsx --output "重算目录"` 通过 LibreOffice 重新保存，再以 `data_only=True` 检查结果与错误值。不要覆盖唯一输入；复杂外链与宏需要另行确认兼容性。
5. 交付前检查公式范围、空值、单位、数值类型；需要视觉审查时 `render "输出.xlsx" --output "空的预览目录"`，用 `read_file` 检查 PNG。打印区域应限制为有效内容，避免大量空白页。
6. 用 `deliver_artifact` 交付最终 XLSX，明确尚未重算的公式。

文档工具前缀为 `& $env:JHARNESS_PYTHON $env:JHARNESS_DOCUMENT_TOOL`；自写 Python 脚本用相同解释器运行。
