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
package io.agentscope.core.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

import io.agentscope.core.ReActAgent;
import io.agentscope.core.hook.Hook;
import io.agentscope.core.hook.HookEvent;
import io.agentscope.core.hook.PostReasoningEvent;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.MsgRole;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.model.ChatResponse;
import io.agentscope.core.model.ChatUsage;
import io.agentscope.core.model.GenerateOptions;
import io.agentscope.core.model.Model;
import io.agentscope.core.model.ToolSchema;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

@DisplayName("ReActAgent gotoReasoning Quota Tests")
class ReActAgentGotoReasoningLimitTest {

    @Test
    @DisplayName("Should bound PostReasoning gotoReasoning retries and summarize instead of looping forever")
    void boundsUnconditionalGotoReasoningHook() {
        AtomicInteger modelCalls = new AtomicInteger();
        Model model =
                new Model() {
                    @Override
                    public Flux<ChatResponse> stream(
                            List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                        int n = modelCalls.incrementAndGet();
                        return Flux.just(
                                ChatResponse.builder()
                                        .id("resp_" + n)
                                        .content(
                                                List.of(
                                                        TextBlock.builder()
                                                                .text("response " + n)
                                                                .build()))
                                        .usage(new ChatUsage(1, 1, 0.01))
                                        .build());
                    }

                    @Override
                    public String getModelName() {
                        return "mock-goto-limit";
                    }
                };

        Hook infiniteGotoHook =
                new Hook() {
                    @Override
                    public <T extends HookEvent> Mono<T> onEvent(T event) {
                        if (event instanceof PostReasoningEvent pre) {
                            pre.gotoReasoning();
                        }
                        return Mono.just(event);
                    }
                };

        ReActAgent agent =
                ReActAgent.builder()
                        .name("goto-limit-agent")
                        .model(model)
                        .maxIters(2)
                        .hook(infiniteGotoHook)
                        .build();

        Msg result =
                agent.call(
                                Msg.builder()
                                        .name("user")
                                        .role(MsgRole.USER)
                                        .content(TextBlock.builder().text("hello").build())
                                        .build())
                        .block();

        assertNotNull(result);
        // 1 initial reasoning + 5 bounded gotoReasoning retries + 1 summarizing call = 7 total
        assertEquals(7, modelCalls.get());
    }
}
