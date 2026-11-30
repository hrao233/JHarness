const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

let conversationLinkUrl;
let navigationAddress;

before(async () => {
  const { build } = await import('vite');
  const [convBundle] = await build({
    configFile: false,
    logLevel: 'error',
    external: ['react', 'lucide-react', 'react-markdown', 'remark-gfm'],
    build: {
      write: false,
      rollupOptions: { external: ['react', 'react/jsx-runtime', 'lucide-react', 'react-markdown', 'remark-gfm'] },
      lib: {
        entry: path.resolve(__dirname, '../../ui/src/Conversation.jsx'),
        formats: ['cjs']
      }
    }
  });
  const convMod = { exports: {} };
  new Function('exports', 'module', 'require', convBundle.output[0].code)(
    convMod.exports, convMod, id => id === 'react' ? require('react') : ({})
  );
  conversationLinkUrl = convMod.exports.conversationLinkUrl;

  const [browserBundle] = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      rollupOptions: { external: ['react', 'react/jsx-runtime', 'lucide-react'] },
      lib: {
        entry: path.resolve(__dirname, '../../ui/src/BrowserPanel.jsx'),
        formats: ['cjs']
      }
    }
  });
  const browserMod = { exports: {} };
  new Function('exports', 'module', 'require', browserBundle.output[0].code)(
    browserMod.exports, browserMod, () => ({})
  );
  navigationAddress = browserMod.exports.navigationAddress;
});

test('both browser address inputs reject non-web schemes', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const shell = fs.readFileSync(path.resolve(__dirname, '../electron/browser-shell.html'), 'utf8');
  const start = shell.indexOf('    function navigationAddress(raw)');
  const end = shell.indexOf('    function showError(', start);
  const shellAddress = vm.runInNewContext('(' + shell.slice(start, end).trim() + ')', { URL, encodeURIComponent });
  for (const normalize of [navigationAddress, shellAddress]) {
    for (const value of ['javascript:alert(1)', 'file:///C:/secret', 'data:text/plain,hello']) {
      assert.equal(normalize(value), '');
    }
    assert.equal(normalize('localhost:3000'), 'http://localhost:3000/');
    assert.equal(normalize('https://example.com'), 'https://example.com/');
  }
});

test('validates clickable HTTP(S) conversation links and rejects unsafe or local-file targets', () => {
  assert.equal(
    conversationLinkUrl('https://arxiv.org/abs/2402.14034'),
    'https://arxiv.org/abs/2402.14034'
  );
  assert.equal(
    conversationLinkUrl('http://127.0.0.1:8080/papers?q=angle-core#sec-1'),
    'http://127.0.0.1:8080/papers?q=angle-core#sec-1'
  );
  assert.equal(
    conversationLinkUrl('//arxiv.org/pdf/2402.14034.pdf'),
    'https://arxiv.org/pdf/2402.14034.pdf'
  );
  assert.equal(conversationLinkUrl('javascript:alert(1)'), '');
  assert.equal(conversationLinkUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(conversationLinkUrl('file:///C:/Windows/system.ini'), '');
  assert.equal(conversationLinkUrl('https://user:secret@example.com/private'), '');
  assert.equal(conversationLinkUrl('README.md'), '');
  assert.equal(conversationLinkUrl('apps/ui/src/main.jsx'), '');
  assert.equal(conversationLinkUrl('#section'), '');
  assert.equal(
    navigationAddress(conversationLinkUrl('https://arxiv.org/abs/2402.14034')),
    'https://arxiv.org/abs/2402.14034'
  );
});
