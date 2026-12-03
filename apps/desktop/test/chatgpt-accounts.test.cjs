const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { test } = require('node:test');
const { ChatGptError, chatGptResponseProxy, createChatGptOAuth } = require('../electron/chatgpt-oauth.cjs');
const { chatGptEffortLevels, createChatGptAccounts } = require('../electron/chatgpt-accounts.cjs');

test('plan models expose documented levels for their exact slug and retain a server default', () => {
  assert.deepEqual(chatGptEffortLevels('gpt-6.2-sol'), ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(chatGptEffortLevels('gpt-6-luna'), ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(chatGptEffortLevels('gpt-6.2-sol-unknown'), []);
});

const clock = 1_790_000_000_000;
const issuer = 'https://auth.openai.com';
const planScope = 'chatgpt.tokens.use.direct';
const issuedClient = 'oaiapp_test_registration';
const signingKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = { ...signingKeys.publicKey.export({ format: 'jwk' }), kid: 'fake-test-key', alg: 'RS256' };

function idToken(nonce, override = {}) {
  const base64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const text = base64({ alg: 'RS256', kid: publicJwk.kid }) + '.' + base64({
    iss: issuer, aud: issuedClient, nonce, exp: clock / 1000 + 3600,
    sub: 'fake-test-user', email: 'example@example.test', ...override
  });
  return text + '.' + sign('RSA-SHA256', Buffer.from(text), signingKeys.privateKey).toString('base64url');
}

function oauthFixture({ scopes = planScope, override = {}, corrupt = false, denied = false,
  exchangeError, modelError } = {}) {
  let authorization;
  let exchanges = 0;
  const oauth = createChatGptOAuth({
    now: () => clock,
    async openExternal(url) {
      authorization = new URL(url);
      assert.equal(authorization.origin, issuer);
      const query = authorization.searchParams;
      assert.equal(query.get('code_challenge_method'), 'S256');
      const callback = new URL(query.get('redirect_uri'));
      assert.equal(callback.hostname, '127.0.0.1');
      assert.equal(callback.pathname, '/auth/callback');
      callback.searchParams.set('state', 'wrong-state');
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set('state', query.get('state'));
      if (denied) callback.searchParams.set('error', 'access_denied');
      else {
        callback.searchParams.set('code', 'fake-code');
        if (query.get('client_id') === 'dynamic_agent_client') callback.searchParams.set('client_id', issuedClient);
      }
      const response = await fetch(callback);
      assert.equal(response.status, 200);
      await response.text();
    },
    async fetcher(url, request) {
      if (url.endsWith('/jwks.json')) return Response.json({ keys: [publicJwk] });
      if (url === 'https://api.openai.com/v1/models' && modelError) {
        return Response.json(modelError, { status: 403 });
      }
      assert.equal(url, issuer + '/api/accounts/oauth/token');
      exchanges++;
      const query = authorization.searchParams;
      assert.equal(request.body.get('client_id'), issuedClient);
      assert.equal(request.body.get('redirect_uri'), query.get('redirect_uri'));
      assert.equal(request.body.get('resource'), 'https://api.openai.com/v1');
      assert.equal(createHash('sha256').update(request.body.get('code_verifier')).digest('base64url'),
        query.get('code_challenge'));
      assert.equal(request.redirect, 'error');
      if (exchangeError) return Response.json(exchangeError, { status: 403 });
      const token = idToken(query.get('nonce'), override);
      return Response.json({ access_token: 'fake-access', refresh_token: 'fake-refresh',
        id_token: corrupt ? token.slice(0, token.lastIndexOf('.') + 1) + 'invalid-signature' : token,
        token_type: 'Bearer', expires_in: 3600, scope: scopes });
    }
  });
  return { oauth, query: () => authorization.searchParams, exchanges: () => exchanges };
}

test('loopback OAuth verifies PKCE, nonce, ID token, and granted plan scope', async () => {
  const { oauth, query } = oauthFixture();
  const result = await oauth.signIn('urn:uuid:test-host');
  assert.equal(result.clientId, issuedClient);
  assert.equal(result.subject, 'fake-test-user');
  assert.equal(result.expiresAt, clock + 3_600_000);
  assert.equal(query().get('agent_name_hint'), 'JHarness');
  assert.ok(query().get('scope').includes(planScope));
  const returning = await oauth.signIn('urn:uuid:test-host', result);
  assert.equal(returning.subject, result.subject);
  assert.equal(query().get('client_id'), issuedClient);
  assert.equal(query().has('agent_name_hint'), false);
  assert.equal(query().get('id_token_hint'), result.idToken);
});

test('OAuth rejects denial, wrong scope, signature, nonce, and returning account mismatch', async () => {
  const denied = oauthFixture({ denied: true });
  await assert.rejects(denied.oauth.signIn('urn:uuid:test-host'), /授权已取消/);
  assert.equal(denied.exchanges(), 0);
  for (const input of [{ scopes: 'openid' }, { override: { nonce: 'wrong' } },
    { override: { aud: 'wrong' } }, { corrupt: true }]) {
    await assert.rejects(oauthFixture(input).oauth.signIn('urn:uuid:test-host'), /未授权|验证失败/);
  }
  await assert.rejects(oauthFixture().oauth.signIn('urn:uuid:test-host',
    { clientId: issuedClient, subject: 'different' }), /对应的 ChatGPT 账号/);
});

test('a 403 distinguishes network region restrictions from other OAuth and model catalog failures', async () => {
  const regionalCode = 'unsupported_country_region_territory';
  const region = oauthFixture({ exchangeError: { error: { code: regionalCode } } });
  await assert.rejects(region.oauth.signIn('urn:uuid:test-host'), {
    message: /兑换授权凭证.*网络出口所在地区.*403.*unsupported_country_region_territory/,
    status: 403, code: regionalCode
  });
  await assert.rejects(oauthFixture({ exchangeError: { error: 'unknown_error' } }).oauth.signIn('urn:uuid:test-host'),
    /兑换授权凭证.*403/);
  await assert.rejects(oauthFixture({ modelError: { detail: 'forbidden' } }).oauth.models('fake-access'), /加载模型目录.*403/);
});

test('plan inference uses the system route for Responses without falling through to a later proxy rule', async () => {
  const resolve = rules => chatGptResponseProxy(async url => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    return rules;
  });
  assert.equal(await resolve('DIRECT'), '');
  assert.equal(await resolve('PROXY localhost:8080; DIRECT'), 'localhost:8080');
  assert.equal(await resolve('PROXY [::1]:8080'), '[::1]:8080');
  await assert.rejects(resolve('SOCKS5 localhost:8080; DIRECT'), /当前代理类型/);
});

test('account storage isolates registrations and serializes rotation, revocation, and credential clearing', async () => {
  let now = 100;
  let number = 0;
  let refreshes = 0;
  const revoked = [];
  const session = { models: [] };
  const envelopes = new Map();
  const service = createChatGptAccounts({
    settings: () => session, changeSettings: change => change(session), now: () => now,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString(value) {
        const key = 'fake-envelope-' + envelopes.size;
        envelopes.set(key, value);
        return Buffer.from(key);
      },
      decryptString: buffer => envelopes.get(buffer.toString())
    },
    oauth: {
      async signIn(host, previous) {
        assert.match(host, /^urn:uuid:/);
        const clientId = previous?.clientId || 'test-' + ++number;
        return { clientId, subject: clientId, email: 'same@example.test',
          access: 'fake-access-' + clientId, refresh: 'fake-refresh-' + clientId, expiresAt: now + 200_000 };
      },
      async refresh(old) {
        refreshes++;
        if (old.clientId === 'test-2') throw new ChatGptError('expired', { code: 'invalid_grant' });
        return { ...old, access: 'fake-rotated-access', refresh: 'fake-rotated-refresh', expiresAt: now + 200_000 };
      },
      async revoke(credential) { revoked.push(credential.refresh); },
      async models(access) { return [{ id: access === 'fake-rotated-access' ? 'test-model' : 'old-model' }]; }
    }
  });
  const first = await service.signIn();
  const second = await service.signIn();
  assert.equal(first.firstPlanSignIn, true);
  assert.equal(second.firstPlanSignIn, false);
  assert.notEqual(first.accountId, second.accountId);
  assert.ok(!JSON.stringify(session).includes('fake-refresh'));
  assert.ok(!JSON.stringify(service.list()).includes('test-1'));
  now += 90_000;
  assert.deepEqual(await Promise.all([service.accessToken(first.accountId), service.models(first.accountId)]),
    ['fake-rotated-access', [{ id: 'test-model' }]]);
  assert.equal(refreshes, 1);
  assert.deepEqual(await service.signOut(first.accountId), { remoteRevoked: true });
  assert.deepEqual(revoked, ['fake-rotated-refresh']);
  await assert.rejects(service.accessToken(first.accountId), /重新登录/);
  await assert.rejects(service.accessToken(second.accountId), /expired/);
  assert.deepEqual(service.list().map(account => account.connected), [false, false]);
  await service.signIn(first.accountId);
  assert.equal(await service.accessToken(first.accountId), 'fake-access-test-1');
  assert.equal(service.list().length, 2);
});

test('undecryptable restored accounts never block adding, reconnecting, or removing accounts', async () => {
  let number = 0;
  const session = {
    chatGptAccounts: [{ id: 'foreign-1', connected: true, encrypted: Buffer.from('corrupt-dpapi').toString('base64') }],
    models: [
      { id: 'plan-model-1', provider: 'chatgpt-plan', accountId: 'foreign-1', model: 'gpt-6.2-sol' },
      { id: 'api-model-1', provider: 'deepseek', model: 'deepseek-flash' }
    ],
    defaultModelId: 'plan-model-1',
    auxModelId: 'plan-model-1',
    presets: [{ id: 'custom-1', modelId: 'plan-model-1' }]
  };
  const envelopes = new Map();
  const service = createChatGptAccounts({
    settings: () => session, changeSettings: change => change(session), now: () => 100,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString(value) {
        const key = 'env-' + envelopes.size;
        envelopes.set(key, value);
        return Buffer.from(key);
      },
      decryptString(buffer) {
        const key = buffer.toString();
        if (!envelopes.has(key)) throw new Error('DPAPI decrypt failed');
        return envelopes.get(key);
      }
    },
    oauth: {
      async signIn(_host, previous) {
        const clientId = previous?.clientId || 'fresh-' + ++number;
        return { clientId, subject: clientId, email: clientId + '@example.test',
          access: 'access-' + clientId, refresh: 'refresh-' + clientId, expiresAt: 500_000 };
      },
      async refresh(old) { return old; },
      async revoke() {},
      async models() { return []; }
    }
  });

  assert.equal(service.list()[0].connected, false);
  // Adding a brand new account must succeed even while foreign-1 cannot be decrypted.
  const added = await service.signIn();
  assert.equal(service.list().length, 2);
  assert.equal(await service.accessToken(added.accountId), 'access-fresh-1');

  // Reconnecting the undecryptable account re-registers cleanly in place.
  const reconnected = await service.signIn('foreign-1');
  assert.equal(reconnected.accountId, 'foreign-1');
  assert.equal(await service.accessToken('foreign-1'), 'access-fresh-2');

  // Removing an undecryptable account removes it and cleans up bound plan models and references.
  session.chatGptAccounts[0].encrypted = Buffer.from('corrupt-again').toString('base64');
  assert.deepEqual(await service.remove('foreign-1'), { remoteRevoked: true });
  assert.equal(session.chatGptAccounts.length, 1);
  assert.deepEqual(session.models.map(item => item.id), ['api-model-1']);
  assert.equal(session.defaultModelId, 'api-model-1');
  assert.equal(session.auxModelId, '');
  assert.equal(session.presets[0].modelId, '');
});
