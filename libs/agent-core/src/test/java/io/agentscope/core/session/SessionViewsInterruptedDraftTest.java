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

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.util.JsonUtils;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/**
 * Interrupted streaming replies must survive a restart.
 *
 * <p>A reply is only persisted as a message once its turn settles. The {@code model/chunk} deltas
 * of a turn that never settled are the only surviving copy of what the user already saw, so the
 * history projection rebuilds exactly one tail draft from them and never duplicates a step that did
 * produce its final message.
 */
class SessionViewsInterruptedDraftTest {

    @Test
    void aggregatesTheUnfinishedTailCallIncludingThinkingDeltas() {
        var fixture = new Fixture();
        fixture.chunk("call-1", "reply-1", "step one", null);
        fixture.assistant("reply-1", "step one", "call-1");

        fixture.useTurn("turn-2", "run-2");
        fixture.commitNext("run/start", Map.of("executionRunId", "run-2", "coverage", "adapter_chunks"));
        fixture.commitNext("turn/start", Map.of("turnId", "turn-2"));
        fixture.chunk("call-2", "reply-2", "半截回复", "思考");

        var drafts = SessionViews.interruptedDrafts(fixture.log);
        assertEquals(1, drafts.size(), drafts.toString());
        assertEquals("reply-2", drafts.get(0).messageId());
        assertEquals("call-2", drafts.get(0).modelCallId());
        assertEquals("turn-2", drafts.get(0).turnId());
        assertEquals("半截回复", drafts.get(0).text());
        assertEquals("思考", drafts.get(0).thinking());
    }

    @Test
    void aCompletedStepAndAFinishedTurnNeverProduceADraft() {
        var fixture = new Fixture();
        fixture.chunk("call-1", "reply-1", null, "thinking one");
        fixture.chunk("call-1", "reply-1", "step one", null);
        // The step produced its final message: it must not be duplicated as a draft.
        fixture.assistant("reply-1", "step one", "call-1");
        assertTrue(SessionViews.interruptedDrafts(fixture.log).isEmpty(),
                SessionViews.interruptedDrafts(fixture.log).toString());

        fixture.commitNext("turn/completed", Map.of("status", "completed"));
        assertTrue(SessionViews.interruptedDrafts(fixture.log).isEmpty());
    }

    @Test
    void ignoresNonConversationPurposesSuchAsCompaction() {
        var fixture = new Fixture();
        fixture.commitNext("run/start", Map.of("executionRunId", "run-1", "coverage", "adapter_chunks"));
        fixture.chunk("call-compact", "reply-compact", "compaction summary", null, "COMPACTION");
        assertTrue(SessionViews.interruptedDrafts(fixture.log).isEmpty(),
                SessionViews.interruptedDrafts(fixture.log).toString());
    }

    @Test
    void transcriptStillProjectsOnlyCommittedMessages() {
        var fixture = new Fixture();
        fixture.chunk("call-1", "reply-1", "streamed only", null);
        assertTrue(SessionViews.transcript(fixture.log).messages().isEmpty(),
                "streaming deltas must not become transcript messages on their own");
    }

    /** Small journal fixture: one session, direct event commits, no recorder involvement. */
    private static final class Fixture {
        private final SessionLog log;
        private String turn = "turn-1";
        private String run = "run-1";

        private Fixture() {
            var store = new InMemorySessionLogStore();
            var context = RuntimeContext.builder()
                    .userId("user-1")
                    .sessionId("session-1")
                    .build();
            this.log = store.open(new SessionKey("user-1", "agent-1", "session-1"), context);
        }

        private void useTurn(String turn, String run) {
            this.turn = turn;
            this.run = run;
        }

        private void chunk(String callId, String replyId, String text, String thinking) {
            chunk(callId, replyId, text, thinking, "REASONING");
        }

        private void chunk(
                String callId, String replyId, String text, String thinking, String purpose) {
            var content = new ArrayList<Object>();
            if (thinking != null) {
                content.add(Map.of("type", "thinking", "thinking", thinking));
            }
            if (text != null) {
                content.add(Map.of("type", "text", "text", text));
            }
            var data = new LinkedHashMap<String, Object>();
            data.put("modelCallId", callId);
            data.put("purpose", purpose);
            data.put("chunk", Map.of("id", replyId, "content", content));
            commitNext("model/chunk", data);
        }

        private void assistant(String replyId, String text, String callId) {
            var data = new LinkedHashMap<String, Object>();
            data.put(
                    "message",
                    Map.of(
                            "id", replyId,
                            "role", "assistant",
                            "content", List.of(Map.of("type", "text", "text", text))));
            data.put("modelCallId", callId);
            commitNext("message/assistant", data);
        }

        private void commitNext(String type, Map<String, Object> data) {
            long seq = log.head().seq() + 1;
            var writer = log.acquire("fixture-" + UUID.randomUUID(), Duration.ofMinutes(1));
            try {
                log.commit(
                        writer,
                        "batch-" + seq,
                        log.head().seq(),
                        List.of(new SessionEvent(
                                1,
                                UUID.randomUUID().toString(),
                                seq,
                                System.currentTimeMillis(),
                                type,
                                run,
                                turn,
                                true,
                                JsonUtils.getJsonCodec().toJson(data))));
            } finally {
                log.release(writer);
            }
        }
    }
}
