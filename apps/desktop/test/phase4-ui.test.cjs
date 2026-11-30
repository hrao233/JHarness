const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

test('Phase 4 UI renders interrupted replies, residual session locks, and subagent progress cards', async () => {
  const { createServer } = await import('vite');
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { Conversation, SubagentCard, applyReviewEvent, clearInterruptedDrafts, applySubagentEvent, markSubagentStopped } =
      await vite.ssrLoadModule('/apps/ui/src/Conversation.jsx');
    const { TaskRecovery } = await vite.ssrLoadModule('/apps/ui/src/Composer.jsx');

    let reviews = applyReviewEvent([], 'run1', { path: 'a', decision: 'PENDING' }, 'first');
    reviews = applyReviewEvent(reviews, 'run1', { path: 'a', decision: 'PENDING' }, 'second');
    reviews = applyReviewEvent(reviews, 'run1', { path: 'a', decision: 'APPROVE' }, 'unused');
    assert.deepEqual(reviews.map(item => item.id), ['first', 'second']);
    assert.equal(reviews[1].status, '自动审查已批准');
    reviews = applyReviewEvent(reviews, 'run1', { path: 'a', decision: 'DENY' }, 'unused2');
    assert.equal(reviews[0].id, 'first');
    assert.equal(reviews[0].status, '自动审查已阻止');
    reviews = applyReviewEvent(reviews, 'run2', { path: 'a', decision: 'ASK' }, 'third');
    assert.equal(reviews[2].id, 'third');
    assert.equal(reviews[2].status, '需要你批准');

    // 1. A partially streamed reply survives reopening the conversation.
    const conversationHtml = renderToStaticMarkup(React.createElement(Conversation, {
      items: [
        { id: 'u1', role: 'user', text: '继续上次的实现', turn: 1 },
        { id: 'a1', role: 'assistant', text: '已生成一半的回复', thinking: '先确认项目结构。', turn: 1, interrupted: true }
      ],
      sessionId: 's1',
      status: null,
      copy: async () => true,
      quote: () => {},
      saved: [],
      onSave: () => {},
      onFork: null,
      openLink: null,
      run: null,
      jump: null,
      scroll: React.createRef(),
      stopSubagent: () => {}
    }));
    assert.match(conversationHtml, /生成已中断/);
    assert.match(conversationHtml, /已生成一半的回复/);
    assert.match(conversationHtml, /先确认项目结构。/);

    // 2. An interrupted task offers one-click continue.
    const interruptedHtml = renderToStaticMarkup(React.createElement(TaskRecovery, {
      task: { turnId: 't1', status: 'interrupted', approvals: [], uncertain: false, uncertainCalls: [], leaseSeconds: 0 },
      blocked: false,
      canceling: false,
      resume: () => {},
      cancel: () => {},
      refresh: () => {}
    }));
    assert.match(interruptedHtml, /任务已中断/);
    assert.match(interruptedHtml, /继续任务/);
    assert.doesNotMatch(interruptedHtml, /残留的会话锁/);

    // 3. A lease left by an abrupt exit is explained and blocks resuming until it clears.
    const lockedHtml = renderToStaticMarkup(React.createElement(TaskRecovery, {
      task: { turnId: 't2', status: 'interrupted', approvals: [], uncertain: false, uncertainCalls: [], leaseSeconds: 42 },
      blocked: false,
      canceling: false,
      resume: () => {},
      cancel: () => {},
      refresh: () => {}
    }));
    assert.match(lockedHtml, /检测到上次异常退出残留的会话锁，约 42 秒后可继续/);
    assert.match(lockedHtml, /任务等待会话锁释放/);
    assert.match(lockedHtml, /<button type="button" class="primary" disabled=""/);

    // 4. A running subagent shows its role, task, current step and a stop control.
    const runningHtml = renderToStaticMarkup(React.createElement(SubagentCard, {
      item: {
        id: 'sub:1', subagentId: 'session/verifier/sub-1', agentRole: 'verifier',
        task: '运行构建并核对结果', status: 'RUNNING', step: 3, tool: 'run_command',
        startedAt: Date.now(), durationMs: 2400, result: ''
      },
      onStop: () => {}
    }));
    assert.match(runningHtml, /验证子代理/);
    assert.match(runningHtml, /运行中/);
    assert.match(runningHtml, /运行构建并核对结果/);
    assert.match(runningHtml, /进行中 · run_command · 第 3 步/);
    assert.match(runningHtml, /停止子代理/);

    // 5. A finished subagent collapses its conclusion and drops the stop control.
    const successHtml = renderToStaticMarkup(React.createElement(SubagentCard, {
      item: {
        id: 'sub:2', subagentId: 'session/worker/sub-2', agentRole: 'worker',
        task: '写 Worker.txt', status: 'SUCCESS', step: 2, tool: 'create_file',
        durationMs: 1200, result: 'WORKER-SUMMARY: wrote Worker.txt'
      },
      onStop: null
    }));
    assert.match(successHtml, /实现子代理/);
    assert.match(successHtml, /已完成/);
    assert.match(successHtml, /查看结论/);
    assert.doesNotMatch(successHtml, /停止子代理/);
    assert.doesNotMatch(successHtml, /WORKER-SUMMARY/);

    // 6. Failed and cancelled subagents stay readable with their terminal state.
    for (const [status, label] of [['ERROR', '失败'], ['CANCELLED', '已停止']]) {
      const html = renderToStaticMarkup(React.createElement(SubagentCard, {
        item: {
          id: 'sub:3', subagentId: 'session/explore/sub-3', agentRole: 'explore',
          task: '追踪调用链', status, step: 4, tool: 'search_text', durationMs: 800, result: 'stopped early'
        },
        onStop: null
      }));
      assert.match(html, new RegExp(label));
      assert.match(html, /探索子代理/);
      assert.match(html, /查看结论/);
    }

    // 7. The real event sequence reduces without throwing and reaches the terminal state.
    //    Regression for the shadowed accumulator that made every subagent event a TDZ ReferenceError.
    let items = [];
    items = applySubagentEvent(items, 'subagent-start', {
      id: 'sess/verifier/sub-9', role: 'verifier', task: 'run the build', startedAt: 1000
    });
    assert.equal(items.length, 1);
    assert.equal(items[0].status, 'RUNNING');
    assert.equal(items[0].agentRole, 'verifier');
    assert.equal(items[0].task, 'run the build');

    items = applySubagentEvent(items, 'subagent-step', {
      id: 'sess/verifier/sub-9', role: 'verifier', name: 'run_command', step: 1
    });
    items = applySubagentEvent(items, 'subagent-step', {
      id: 'sess/verifier/sub-9', role: 'verifier', name: 'read_file', step: 2
    });
    assert.equal(items.length, 1, 'a step must update the same card');
    assert.equal(items[0].status, 'RUNNING');
    assert.equal(items[0].step, 2);
    assert.equal(items[0].tool, 'read_file');

    items = applySubagentEvent(items, 'subagent-end', {
      id: 'sess/verifier/sub-9', role: 'verifier', status: 'SUCCESS', durationMs: 1234,
      result: 'VERIFIER-SUMMARY: ok'
    });
    assert.equal(items[0].status, 'SUCCESS');
    assert.equal(items[0].durationMs, 1234);
    assert.equal(items[0].result, 'VERIFIER-SUMMARY: ok');
    assert.match(renderToStaticMarkup(React.createElement(SubagentCard, { item: items[0], onStop: null })),
      /已完成/);

    // A second, concurrent subagent gets its own card and keeps the first one intact.
    items = applySubagentEvent(items, 'subagent-start', {
      id: 'sess/worker/sub-10', role: 'worker', task: 'write the file'
    });
    assert.equal(items.length, 2);
    assert.equal(items[1].agentRole, 'worker');

    // 8. Stopping one subagent flips only that card to CANCELLED.
    items = markSubagentStopped(items, 'sess/worker/sub-10');
    assert.equal(items.find(item => item.id === 'subagent:sess/worker/sub-10').status, 'CANCELLED');
    assert.equal(items.find(item => item.id === 'subagent:sess/verifier/sub-9').status, 'SUCCESS');
    const stoppedHtml = renderToStaticMarkup(React.createElement(SubagentCard, {
      item: items.find(item => item.id === 'subagent:sess/worker/sub-10'), onStop: null
    }));
    assert.match(stoppedHtml, /已停止/);
    assert.doesNotMatch(stoppedHtml, /停止子代理/);

    // 9. Resuming a task drops the stale interrupted draft but keeps everything else.
    const withDraft = [
      { id: 'u1', role: 'user', text: '继续上次的实现', turn: 1 },
      { id: 'a1', role: 'assistant', text: '半截回复', turn: 1, interrupted: true },
      { id: 't1', role: 'tool', name: 'read_file', status: 'SUCCESS' }
    ];
    const cleared = clearInterruptedDrafts(withDraft);
    assert.equal(cleared.length, 2);
    assert.equal(cleared.some(item => item.interrupted), false);
    assert.deepEqual(cleared.map(item => item.id), ['u1', 't1']);
  } finally {
    await vite.close();
  }
});
