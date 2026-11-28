const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

test('plugin approval card displays the tool, input and execution privileges', async () => {
  const { createServer } = await import('vite');
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { ApprovalCard } = await vite.ssrLoadModule('/apps/ui/src/Composer.jsx');
    const item = { operation: 'plugin_tool', path: 'plugin_record', before: '', after: '{"text":"fixture"}' };
    const card = renderToStaticMarkup(React.createElement(ApprovalCard, { item }));
    assert.match(card, /运行外部插件工具/);
    assert.match(card, /当前用户权限/);
    assert.match(card, /<code>plugin_record<\/code>/);
    assert.match(card, /aria-label="插件工具参数 JSON">\{&quot;text&quot;:&quot;fixture&quot;\}/);
    assert.doesNotMatch(card, /编辑文件/);
  } finally {
    await vite.close();
  }
});
