package local.jharness.agent;

import io.agentscope.core.tool.Tool;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;

/** Read-only discovery: execution still goes through the ordinary command gate. */
public final class DocumentRuntimeTool {
    @Tool(name = "document_runtime", description = "获取随 JHarness 发布的文档处理运行时路径，用于 PDF、Word、PPT 和 Excel。只查询路径，不运行脚本。")
    public Map<String, Object> describe() {
        String configured = System.getenv("JHARNESS_DOCUMENT_RUNTIME");
        if (configured == null || configured.isBlank()) return Map.of("available", false,
                "message", "当前启动器未提供文档运行时。请使用完整的 JHarness 发布包。");
        Path root = Path.of(configured).toAbsolutePath().normalize();
        var result = new LinkedHashMap<String, Object>();
        Path python = root.resolve("python/python.exe");
        Path office = root.resolve("libreoffice/program/soffice.exe");
        Path helper = root.resolve("document_tool.py");
        result.put("available", Files.isRegularFile(python) && Files.isRegularFile(office) && Files.isRegularFile(helper));
        result.put("python", python.toString());
        result.put("helper", helper.toString());
        result.put("libreoffice", office.toString());
        result.put("skillsDirectory", System.getenv().getOrDefault("JHARNESS_SKILLS_DIRECTORY", ""));
        result.put("usage", "使用 run_command 执行：& $env:JHARNESS_PYTHON $env:JHARNESS_DOCUMENT_TOOL --help。读取、创建、编辑文件后渲染并检查结果，交付使用 deliver_artifact。");
        return result;
    }
}
