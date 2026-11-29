const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

let vite;
before(async () => {
  const { createServer } = await import('vite');
  vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
});
after(() => vite?.close());

function render(component, props) {
  return renderToStaticMarkup(React.createElement(component, props));
}

test('background approval displays its title, permission notice and complete command', async () => {
  const { ApprovalCard } = await vite.ssrLoadModule('/apps/ui/src/Composer.jsx');
  const html = render(ApprovalCard, { item: { operation: 'start_background_command', after: 'npm run dev -- --port 5173' } });
  assert.match(html, /启动后台服务/);
  assert.match(html, /当前 Windows 用户权限运行/);
  assert.match(html, /npm run dev -- --port 5173/);
});

test('background service panel renders empty, waiting, ready and stopped services', async () => {
  const { BackgroundProcesses, ProcessList } = await vite.ssrLoadModule('/apps/ui/src/BackgroundProcesses.jsx');
  assert.match(render(BackgroundProcesses, { projectId: 'p' }), /正在读取服务列表/);
  assert.match(render(ProcessList, { items: [] }), /当前项目没有后台服务/);
  const item = { id: 'p1', name: 'Vite', command: 'npm run dev', pid: 123, startedAt: Date.now() - 2000,
    status: 'RUNNING', port: 5173, portReady: true };
  const html = render(ProcessList, { items: [item] });
  for (const label of ['npm run dev', 'PID 123', '运行中', '已就绪', '停止服务', '在内置浏览器打开']) assert.ok(html.includes(label));
  assert.doesNotMatch(render(ProcessList, { items: [{ ...item, portReady: false }] }), /在内置浏览器打开/);
  assert.doesNotMatch(render(ProcessList, { items: [{ ...item, status: 'STOPPED' }] }), /在内置浏览器打开|停止服务/);
});

test('review panel renders commit generation and enables it for changes', async () => {
  const { NavigationPanel, CommitMessage } = await vite.ssrLoadModule('/apps/ui/src/Navigation.jsx');
  const html = render(NavigationPanel, { panel: 'review', projects: [], project: { id: 'p', name: 'Demo' } });
  assert.match(html, /disabled=""[^>]*>生成提交说明/);
  const enabled = render(CommitMessage, { enabled: true });
  assert.match(enabled, /生成提交说明/);
  assert.doesNotMatch(enabled, /disabled/);
});
