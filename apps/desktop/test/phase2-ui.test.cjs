const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

test('Phase 2 UI renders PlanMode option, @file placeholder, new write approval cards, and subagent activity', async () => {
  const { createServer } = await import('vite');
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { ApprovalCard, Composer } = await vite.ssrLoadModule('/apps/ui/src/Composer.jsx');
    const { FileActivity } = await vite.ssrLoadModule('/apps/ui/src/FileActivity.jsx');

    const composerHtml = renderToStaticMarkup(React.createElement(Composer, {
      draft: '',
      setDraft: () => {},
      project: { id: 'p1', name: 'Demo' },
      loading: false,
      sendBlocked: false,
      run: null,
      send: () => {},
      stop: () => {},
      parts: [],
      remove: () => {},
      attach: () => {},
      permission: 'plan',
      setPermission: () => {},
      models: [],
      modelId: '',
      model: null,
      defaultModelId: '',
      effort: '',
      setEffort: () => {},
      fast: false,
      setFast: () => {},
      selectModel: () => {},
      settings: () => {},
      canSteer: false,
      queueTask: () => {}
    }));
    assert.match(composerHtml, /规划模式/);
    const placeholder = composerHtml.match(/<textarea[^>]*\bplaceholder="([^"]*)"/)?.[1] ?? '';
    assert.match(placeholder, /输入 @ 引用项目文件/);
    assert.match(placeholder, /拖放文件/);
    assert.match(placeholder, /Ctrl\+V 粘贴截图/);

    for (const [op, expectedTitle] of [
      ['delete_file', '删除文件'],
      ['move_file', '移动或重命名文件'],
      ['apply_patch', '应用补丁'],
      ['plan_exit', '批准实施方案并开始执行']
    ]) {
      const card = renderToStaticMarkup(React.createElement(ApprovalCard, {
        item: { id: 'a1', operation: op, path: 'src/Demo.java', before: 'old', after: 'new' }
      }));
      assert.match(card, new RegExp(expectedTitle));
    }

    const activityHtml = renderToStaticMarkup(React.createElement(FileActivity, {
      calls: [
        { id: 'c1', role: 'tool', runId: 'r1', name: 'agent_spawn', status: 'RUNNING', args: '{"agent_id":"explore","task":"Trace login flow"}' },
        { id: 'c2', role: 'tool', runId: 'r1', name: 'plan_write', status: 'SUCCESS', args: '{"content":"# Plan"}' }
      ],
      run: 'r1',
      onInspect: () => {}
    }));
    assert.match(activityHtml, /子代理探索 1 次/);
    assert.match(activityHtml, /保存实施方案 1 次/);
    assert.match(activityHtml, /进行中 · 子代理探索 · Trace login flow/);
  } finally {
    await vite.close();
  }
});
