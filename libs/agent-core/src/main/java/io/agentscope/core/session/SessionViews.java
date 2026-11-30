/*
 * Copyright 2024-2026 the original author or authors.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
package io.agentscope.core.session;

import io.agentscope.core.message.ContentBlock;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ThinkingBlock;
import io.agentscope.core.model.ChatResponse;
import io.agentscope.core.state.AgentState;
import io.agentscope.core.util.JsonUtils;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Rebuildable human/history views; context replacement never erases earlier messages. */
public final class SessionViews {
    private SessionViews() {}

    /** Purposes whose streamed deltas belong to the conversation the user is watching. */
    private static final Set<String> VISIBLE_PURPOSES =
            Set.of("REASONING", "ACTING", "SUMMARY", "REASON");

    private static final Set<String> FINAL_MESSAGE_TYPES = Set.of("message/assistant", "turn/output");

    private static final Set<String> TURN_TERMINAL_TYPES = Set.of(
            "turn/completed", "turn/cancelled", "turn/failed", "turn/interrupted");

    public record Transcript(long asOfSeq, List<Msg> messages) {}

    /**
     * A partially streamed assistant reply whose turn never produced a final message.
     *
     * <p>The session log appends {@code model/chunk} events while a reply streams. When the backend
     * is stopped before the turn settles, those deltas are the only surviving copy of the reply the
     * user already saw, so history projections rebuild them as an explicitly interrupted message.
     *
     * @param messageId the model reply identity, or the model call identity when the provider
     *     produced no reply id
     * @param modelCallId the model call that streamed the deltas
     * @param turnId the turn the deltas belong to, when the journal recorded one
     * @param text concatenated {@link TextBlock} deltas
     * @param thinking concatenated {@link ThinkingBlock} deltas
     */
    public record InterruptedDraft(
            String messageId, String modelCallId, String turnId, String text, String thinking) {
        public boolean empty() {
            return text.isEmpty() && thinking.isEmpty();
        }
    }

    public static Transcript transcript(SessionLog log) {
        long target = log.head().seq();
        var messages = new LinkedHashMap<String, Msg>();
        for (var event : log.scan(0, target)) {
            if (event.type().equals("migration/baseline")) {
                String state = (String) event.data().get("stateJson");
                if (state != null)
                    for (var msg : AgentState.fromJsonString(state).getContext())
                        messages.putIfAbsent(msg.getId(), msg);
            } else if (Set.of("message/user", "message/assistant", "tool/result", "turn/output")
                    .contains(event.type())) {
                Object value = event.data().get("message");
                if (value != null) {
                    Msg msg = JsonUtils.getJsonCodec().convertValue(value, Msg.class);
                    if (event.type().equals("turn/output")) messages.put(msg.getId(), msg);
                    else messages.putIfAbsent(msg.getId(), msg);
                }
            }
        }
        return new Transcript(target, List.copyOf(messages.values()));
    }

    /**
     * Rebuilds the deltas of the last unfinished model call in the latest unfinished turn.
     *
     * <p>Only the tail reply is returned: earlier streamed calls in the same turn already produced
     * {@code message/assistant} (or {@code turn/output}) records, and a finished turn is expected to
     * own its final message. The check is by identity rather than by order so an interrupted turn
     * that already recorded a completed step never duplicates that step.
     */
    public static List<InterruptedDraft> interruptedDrafts(SessionLog log) {
        long target = log.head().seq();
        var drafts = new LinkedHashMap<String, DraftAccumulator>();
        var finishedCalls = new java.util.HashSet<String>();
        var terminalTurns = new java.util.HashSet<String>();
        String latestTurn = null;
        for (var event : log.scan(0, target)) {
            String type = event.type();
            Map<String, Object> data = event.data();
            if (type.equals("model/chunk")) {
                String purpose = String.valueOf(data.get("purpose"));
                if (!VISIBLE_PURPOSES.contains(purpose.toUpperCase(java.util.Locale.ROOT))) continue;
                String call = String.valueOf(data.get("modelCallId"));
                var accumulator = drafts.computeIfAbsent(call, DraftAccumulator::new);
                accumulator.append(event, data.get("chunk"), event.turnId());
                if (event.turnId() != null && !event.turnId().isBlank())
                    latestTurn = event.turnId();
            } else if (FINAL_MESSAGE_TYPES.contains(type)) {
                Object call = data.get("modelCallId");
                if (call != null) finishedCalls.add(String.valueOf(call));
                if (event.turnId() != null && !event.turnId().isBlank())
                    latestTurn = event.turnId();
            } else if (TURN_TERMINAL_TYPES.contains(type)) {
                if (event.turnId() != null) terminalTurns.add(event.turnId());
            } else if (type.equals("run/start") || type.equals("inbox/started")) {
                if (event.turnId() != null && !event.turnId().isBlank())
                    latestTurn = event.turnId();
            }
        }
        if (latestTurn == null || terminalTurns.contains(latestTurn)) return List.of();
        DraftAccumulator pending = null;
        for (var draft : drafts.values()) {
            if (!latestTurn.equals(draft.turnId)) continue;
            if (finishedCalls.contains(draft.modelCallId)) continue;
            if (draft.empty()) continue;
            if (pending == null || draft.lastSeq > pending.lastSeq) pending = draft;
        }
        return pending == null ? List.of() : List.of(pending.toDraft());
    }

    private static final class DraftAccumulator {
        private final String modelCallId;
        private final StringBuilder text = new StringBuilder();
        private final StringBuilder thinking = new StringBuilder();
        private String messageId;
        private String turnId;
        private long lastSeq;

        private DraftAccumulator(String modelCallId) {
            this.modelCallId = modelCallId;
        }

        private boolean empty() {
            return text.length() == 0 && thinking.length() == 0;
        }

        private void append(SessionEvent event, Object chunk, String turn) {
            lastSeq = event.seq();
            if (turn != null && !turn.isBlank()) turnId = turn;
            String replyId = null;
            Object content = null;
            if (chunk instanceof ChatResponse response) {
                replyId = response.getId();
                content = response.getContent();
            } else if (chunk instanceof Map<?, ?> map) {
                replyId = map.get("id") instanceof String id ? id : null;
                content = map.get("content");
            }
            if (replyId != null && !replyId.isBlank()) messageId = replyId;
            if (!(content instanceof List<?> blocks)) return;
            for (Object raw : blocks) {
                ContentBlock block = block(raw);
                if (block instanceof TextBlock value) {
                    if (value.getText() != null) text.append(value.getText());
                } else if (block instanceof ThinkingBlock value) {
                    if (value.getThinking() != null) thinking.append(value.getThinking());
                }
            }
        }

        private static ContentBlock block(Object raw) {
            if (raw instanceof ContentBlock block) return block;
            if (raw == null) return null;
            try {
                return JsonUtils.getJsonCodec().convertValue(raw, ContentBlock.class);
            } catch (RuntimeException ignored) {
                return null;
            }
        }

        private InterruptedDraft toDraft() {
            String id = messageId == null || messageId.isBlank() ? modelCallId : messageId;
            return new InterruptedDraft(id, modelCallId, turnId, text.toString(), thinking.toString());
        }
    }

    /** Convenience accessor used by projections that only need the tail draft text. */
    public static List<InterruptedDraft> streamedDrafts(SessionLog log) {
        var result = new ArrayList<>(interruptedDrafts(log));
        return List.copyOf(result);
    }
}
