---
name: webapp-testing
description: 验证本地网页的交互、布局、错误和操作结果，适用于前端修改后的浏览器回归检查。
---

# 网页测试

此工作流适配 Anthropic webapp-testing，使用 JHarness 内置浏览器，而非上游示例的 Python Playwright。

1. 从项目配置确认启动和测试命令。通过 `start_background_command` 启动服务，用 `wait_for_port` 等待就绪；服务已运行时复用它。
2. 给 `browser_task` 提供准确的 `start_url`、测试步骤和预期结果。登录、外部发送等步骤遵循用户授权。
3. 先观察页面再选择元素，执行操作后检查真正的结果；使用 `browser_inspect` 复核页面与可见状态。截图用于布局，不能替代状态和输出检查。
4. 用 `read_background_command` 检查服务日志。失败时记录复现步骤、页面状态和错误，修复后重测受影响路径。
5. 结束时通过 `stop_background_command` 清理自己启动的服务，除非用户要求保留。报告验证范围与结果。

upstream/ 保留原始脚本和参考；当前默认流程无需安装 Playwright。CLI 缺少桌面浏览器桥接时应说明限制，可运行项目已有的自动化测试。
