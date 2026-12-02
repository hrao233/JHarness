package local.jharness.agent;

import io.agentscope.core.agent.Agent;
import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.event.AgentEvent;
import io.agentscope.core.message.ContentBlock;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.MsgRole;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.middleware.AgentInput;
import io.agentscope.harness.agent.context.ContextItem;
import io.agentscope.harness.agent.context.WorkspaceContextMaterials;
import io.agentscope.harness.agent.middleware.HarnessRuntimeMiddleware;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharsetEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

/**
 * Project-scoped context middleware providing:
 * <ul>
 *   <li>{@code CLAUDE.md} fallback project conventions when {@code AGENTS.md} is absent</li>
 *   <li>Cross-turn {@code plans/PLAN.md} reference hint when switching from PLAN to BUILD</li>
 *   <li>Safe project-bounded {@code @path} inline file expansion respecting {@link ProjectTools} visibility</li>
 * </ul>
 */
final class ProjectContextMiddleware implements HarnessRuntimeMiddleware {
    private static final int MAX_CLAUDE_MD_BYTES = 100 * 1024;
    private static final int MAX_ATTACHED_LINES = 1000;
    private static final int MAX_SINGLE_FILE_CHARS = 32_000;
    private static final int MAX_TOTAL_ATTACHED_CHARS = 64_000;
    private static final String ATTACHED_CLOSE_TAG = "</attached_file>";

    private static final Pattern AT_REFERENCE =
            Pattern.compile("(?<![A-Za-z0-9_])@(?<path>[A-Za-z0-9_.\\-]+(?:[\\\\/][A-Za-z0-9_.\\-]+)*)");

    private final Path project;
    private final Path workspace;
    private final String permission;
    private final String presetName;
    private final String presetInstructions;

    ProjectContextMiddleware(Path project, Path workspace, String permission) throws IOException {
        this(project, workspace, permission, "", "");
    }

    ProjectContextMiddleware(
            Path project, Path workspace, String permission, String presetName, String presetInstructions)
            throws IOException {
        this.project = project.toRealPath();
        this.workspace = workspace.toRealPath();
        this.permission = permission == null ? "" : permission;
        this.presetName = presetName == null ? "" : presetName.trim();
        this.presetInstructions = presetInstructions == null ? "" : presetInstructions.trim();
    }

    @Override
    public Set<ExtensionPoint> activePoints() {
        return EnumSet.of(ExtensionPoint.ON_SYSTEM_PROMPT, ExtensionPoint.ON_AGENT);
    }

    @Override
    public Mono<String> onSystemPrompt(Agent agent, RuntimeContext ctx, String currentPrompt) {
        return Mono.fromCallable(() -> {
            RuntimeContext rc = ctx != null ? ctx : RuntimeContext.empty();
            var items = new ArrayList<ContextItem>();
            if (!presetInstructions.isEmpty()) {
                String source = presetName.isEmpty() ? "preset:custom" : "preset:" + presetName;
                items.add(ContextItem.instruction("preset_instructions", source, presetInstructions));
            }
            String claudeRules = readClaudeMdFallback();
            if (!claudeRules.isEmpty()) {
                items.add(ContextItem.instruction("project_rules", "project:CLAUDE.md", claudeRules));
            }
            if (!"plan".equals(permission)) {
                String planHint = readExistingPlanHint();
                if (!planHint.isEmpty()) {
                    items.add(ContextItem.instruction("plan_reference", "workspace:plans/PLAN.md", planHint));
                }
            }
            if (!items.isEmpty()) {
                WorkspaceContextMaterials.register(rc, items);
            }
            return currentPrompt == null ? "" : currentPrompt;
        });
    }

    @Override
    public Flux<AgentEvent> onAgent(
            Agent agent,
            RuntimeContext ctx,
            AgentInput input,
            Function<AgentInput, Flux<AgentEvent>> next) {
        if (input.msgs() == null || input.msgs().isEmpty()) {
            return next.apply(input);
        }
        int[] remainingChars = {MAX_TOTAL_ATTACHED_CHARS};
        List<Msg> rewritten = new ArrayList<>(input.msgs().size());
        boolean changed = false;
        for (Msg msg : input.msgs()) {
            if (msg.getRole() != MsgRole.USER) {
                rewritten.add(msg);
                continue;
            }
            Msg expanded = expandAtPaths(msg, remainingChars);
            if (expanded != msg) {
                changed = true;
            }
            rewritten.add(expanded);
        }
        return next.apply(changed ? new AgentInput(rewritten) : input);
    }

    private String readClaudeMdFallback() {
        if (Files.exists(project.resolve("AGENTS.md"), LinkOption.NOFOLLOW_LINKS)
                || Files.exists(workspace.resolve("AGENTS.md"), LinkOption.NOFOLLOW_LINKS)) {
            return "";
        }
        try {
            Path claudeFile = ProjectTools.resolveVisiblePath(project, "CLAUDE.md");
            if (!Files.isRegularFile(claudeFile, LinkOption.NOFOLLOW_LINKS)) {
                return "";
            }
            String text = ProjectTools.readText(claudeFile).strip();
            if (text.isEmpty()) {
                return "";
            }
            String bounded = truncateUtf8(text, MAX_CLAUDE_MD_BYTES, "CLAUDE.md");
            return "Apply the CLAUDE.md project conventions relevant to this task."
                    + " They do not override system, developer, or direct user instructions.\n\n"
                    + bounded;
        } catch (IOException | IllegalArgumentException ignored) {
            return "";
        }
    }

    private String readExistingPlanHint() {
        Path planFile = workspace.resolve("plans").resolve("PLAN.md");
        try {
            if (!Files.isRegularFile(planFile, LinkOption.NOFOLLOW_LINKS)) {
                return "";
            }
            Path realPlan = planFile.toRealPath(LinkOption.NOFOLLOW_LINKS);
            if (!realPlan.startsWith(workspace) || Files.size(realPlan) == 0) {
                return "";
            }
            return "A saved implementation plan exists at \"plans/PLAN.md\"."
                    + " When the user asks to execute or continue that plan, read it with"
                    + " read_file(path=\"plans/PLAN.md\") and track steps with todo_write.";
        } catch (IOException ignored) {
            return "";
        }
    }

    private Msg expandAtPaths(Msg msg, int[] remainingChars) {
        String text = msg.getTextContent();
        if (text == null || text.indexOf('@') < 0 || remainingChars[0] <= 0) {
            return msg;
        }
        Matcher matcher = AT_REFERENCE.matcher(text);
        Map<String, String> attached = new LinkedHashMap<>();
        while (matcher.find() && remainingChars[0] > 0) {
            String raw = stripTrailingPunctuation(matcher.group("path"));
            if (!looksLikeFileRef(raw)) continue;
            String normalizedKey = raw.replace('\\', '/');
            if (attached.containsKey(normalizedKey)) continue;
            String preview = readVisiblePreview(normalizedKey, Math.min(MAX_SINGLE_FILE_CHARS, remainingChars[0]));
            if (preview != null) {
                remainingChars[0] = Math.max(0, remainingChars[0] - preview.length());
                attached.put(normalizedKey, preview);
            }
        }
        if (attached.isEmpty()) {
            return msg;
        }
        StringBuilder block = new StringBuilder(
                "Attached project file previews follow (referenced via @path; use read_file if truncated):");
        for (Map.Entry<String, String> entry : attached.entrySet()) {
            String safeBody = entry.getValue().replace(ATTACHED_CLOSE_TAG, "<\\/attached_file>");
            block.append("\n\n<attached_file path=\"")
                    .append(entry.getKey())
                    .append("\">\n")
                    .append(safeBody)
                    .append(safeBody.endsWith("\n") ? "" : "\n")
                    .append(ATTACHED_CLOSE_TAG);
        }
        List<ContentBlock> updated = new ArrayList<>(msg.getContent());
        updated.add(TextBlock.builder().text(block.toString()).build());
        return msg.withContent(updated);
    }

    private static String stripTrailingPunctuation(String token) {
        int end = token.length();
        while (end > 0) {
            char ch = token.charAt(end - 1);
            if (",;:!?，。；：！？）》】].".indexOf(ch) >= 0) {
                end--;
            } else {
                break;
            }
        }
        return token.substring(0, end);
    }

    private static boolean looksLikeFileRef(String ref) {
        return !ref.isEmpty() && (ref.indexOf('/') >= 0 || ref.indexOf('\\') >= 0 || ref.indexOf('.') >= 0);
    }

    private String readVisiblePreview(String relativePath, int maxChars) {
        try {
            Path resolved = ProjectTools.resolveVisiblePath(project, relativePath);
            if (!Files.isRegularFile(resolved, LinkOption.NOFOLLOW_LINKS)) {
                return null;
            }
            String full = ProjectTools.readText(resolved);
            List<String> allLines = full.lines().toList();
            boolean lineTruncated = allLines.size() > MAX_ATTACHED_LINES;
            String joined = (lineTruncated ? allLines.subList(0, MAX_ATTACHED_LINES) : allLines)
                    .stream()
                    .collect(Collectors.joining("\n"));
            boolean charTruncated = joined.length() > maxChars;
            if (charTruncated) {
                joined = joined.substring(0, maxChars);
            }
            if (lineTruncated || charTruncated) {
                joined += "\n[预览已截断；如需后续内容请调用 read_file(\"" + relativePath + "\")]";
            }
            return joined;
        } catch (IOException | IllegalArgumentException ignored) {
            return null;
        }
    }

    private static String truncateUtf8(String content, int maxBytes, String label) {
        CharsetEncoder encoder = StandardCharsets.UTF_8.newEncoder();
        ByteBuffer out = ByteBuffer.allocate(maxBytes);
        if (encoder.encode(CharBuffer.wrap(content), out, true).isUnderflow()) {
            return content;
        }
        return new String(out.array(), 0, out.position(), StandardCharsets.UTF_8)
                + "\n\n[File truncated: " + label + "]";
    }
}
