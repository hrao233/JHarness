const http = require('node:http');
const { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } = require('node:crypto');

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = 'openid profile email offline_access resource.invoke ' + PLAN_SCOPE;
const REGISTRATION = 'dynamic_agent_client';
const CALLBACK_PATH = '/auth/callback';
const REGION_CODE = 'unsupported_country_region_territory';
const REAUTH_CODES = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

class ChatGptError extends Error {
  constructor(message, { status = 0, code = '' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function chatGptResponseProxy(resolveProxy) {
  const rules = await resolveProxy(RESOURCE + '/responses');
  const [first] = rules.split(';', 1);
  const route = first.trim();
  if (route === 'DIRECT') return '';
  // Electron's PROXY rule is an HTTP CONNECT proxy for this HTTPS endpoint.
  const match = /^PROXY (\[[\da-f:.]+\]|[a-z\d.-]+):([1-9]\d{0,4})$/i.exec(route);
  if (!match || Number(match[2]) > 65535)
    throw new ChatGptError('ChatGPT 套餐模型需要直连或系统 HTTP 代理。当前代理类型无法用于模型请求。');
  return match[1] + ':' + match[2];
}

function randomValue() {
  return randomBytes(32).toString('base64url');
}

function secureEqual(left, right) {
  const a = Buffer.from(left || '');
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function callbackListener(state) {
  let finish;
  let timer;
  const result = new Promise(resolve => { finish = resolve; });
  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); }
    catch { res.writeHead(400).end(); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH ||
        url.searchParams.getAll('state').length !== 1 ||
        !secureEqual(url.searchParams.get('state'), state)) {
      res.writeHead(400).end('Invalid authorization callback.');
      return;
    }
    res.end('Return to JHarness to see the sign-in result.', () => finish(url.searchParams));
  });
  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    finish(null);
  };
  const start = async () => {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    timer = setTimeout(close, 5 * 60_000);
    return 'http://127.0.0.1:' + server.address().port + CALLBACK_PATH;
  };
  return { start, close, result };
}

async function fetchJson(fetcher, url, operation, { empty = false, ...options } = {}) {
  try {
    const response = await fetcher(url, {
      ...options, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12_000)
    });
    const body = response.ok && empty ? null : await response.json().catch(() => null);
    if (!response.ok) {
      const code = typeof body?.error === 'string' ? body.error : body?.error?.code;
      let message = 'ChatGPT 请求失败（HTTP ' + response.status + '）。';
      if (response.status === 429) message = 'ChatGPT 用量受限。请在 ChatGPT 设置中查看额度。';
      if (response.status === 401 || REAUTH_CODES.has(code)) message = 'ChatGPT 登录已失效，请重新授权。';
      if (response.status === 403) {
        message = code === REGION_CODE
          ? `ChatGPT ${operation}失败。OpenAI 不支持当前网络出口所在地区（HTTP 403 · ${REGION_CODE}）。`
          : `ChatGPT ${operation}被拒绝（HTTP 403）。`;
      }
      throw new ChatGptError(message, { status: response.status, code });
    }
    if (!empty && (!body || typeof body !== 'object')) throw new ChatGptError('ChatGPT 返回了无效结果。');
    return body;
  } catch (error) {
    if (error instanceof ChatGptError) throw error;
    throw new ChatGptError('暂时无法连接 ChatGPT。请检查网络后重试。');
  }
}

function tokenFields(response, now, previousScopes) {
  const scopes = typeof response.scope === 'string' ? response.scope.trim().split(/\s+/) : previousScopes;
  if (!scopes?.includes(PLAN_SCOPE)) throw new ChatGptError('当前账号未授权使用 ChatGPT 套餐。', { code: 'missing_plan_scope' });
  const { access_token: access, refresh_token: refresh, expires_in: duration,
    earliest_refresh_at: earliest } = response;
  if (String(response.token_type).toLowerCase() !== 'bearer' || typeof access !== 'string' || !access ||
      typeof refresh !== 'string' || !refresh || !Number.isFinite(duration) || duration <= 0)
    throw new ChatGptError('ChatGPT 返回了无效凭证。');
  const refreshAfter = typeof earliest === 'number'
    ? earliest * (earliest < 1e12 ? 1000 : 1) : Date.parse(earliest);
  return { access, refresh, scopes, expiresAt: now + duration * 1000,
    refreshAfter: Number.isFinite(refreshAfter) ? refreshAfter : 0 };
}

async function verifyIdentity(fetcher, token, clientId, nonce, now) {
  if (typeof token !== 'string') throw new ChatGptError('ChatGPT 返回的身份凭证无效。');
  const keys = await fetchJson(fetcher, ISSUER + '/.well-known/jwks.json', '获取身份验证公钥');
  try {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error();
    const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
    const jwk = keys.keys.find(key => key.kid === header.kid && key.kty === 'RSA' &&
      (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'));
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !jwk ||
        !verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]),
          createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url')) ||
        claims.iss !== ISSUER || !audience.includes(clientId) ||
        (audience.length > 1 && claims.azp !== clientId) || (claims.azp && claims.azp !== clientId) ||
        !Number.isFinite(claims.exp) || claims.exp * 1000 <= now ||
        (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf * 1000 > now)) ||
        typeof claims.nonce !== 'string' || !secureEqual(claims.nonce, nonce) ||
        typeof claims.sub !== 'string' || !claims.sub) throw new Error();
    return { subject: claims.sub, email: typeof claims.email === 'string' ? claims.email.slice(0, 254) : '' };
  } catch {
    throw new ChatGptError('ChatGPT 返回的身份凭证验证失败。');
  }
}

function createChatGptOAuth({ openExternal, fetcher = globalThis.fetch, now = Date.now,
    listen = callbackListener }) {
  const post = (url, operation, fields, empty = false) => fetchJson(fetcher, url, operation, {
    method: 'POST', body: new URLSearchParams(fields), empty
  });
  async function signIn(hostId, account) {
    const state = randomValue();
    const nonce = randomValue();
    const verifier = randomValue();
    const listener = listen(state);
    let redirect;
    let callback;
    try {
      redirect = await listener.start();
      const url = new URL(ISSUER + '/api/accounts/authorize');
      url.search = new URLSearchParams({
        client_id: account?.clientId || REGISTRATION, ext_agent_host_id: hostId,
        response_type: 'code', redirect_uri: redirect, scope: SCOPES, resource: RESOURCE,
        state, nonce, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        ...(account ? {} : { agent_name_hint: 'JHarness' }),
        ...(account?.idToken ? { id_token_hint: account.idToken } : {})
      });
      await openExternal(url.href);
      callback = await listener.result;
    } finally {
      listener.close();
    }
    if (!callback) throw new ChatGptError('ChatGPT 登录已超时。');
    if (callback.getAll('state').length !== 1 || !secureEqual(callback.get('state'), state))
      throw new ChatGptError('ChatGPT 登录回调无法验证。');
    if (callback.has('error')) throw new ChatGptError('ChatGPT 授权已取消或未获批准。');
    const issued = callback.get('client_id');
    const clientId = account?.clientId || issued;
    if (!clientId || clientId === REGISTRATION || (issued !== null && issued !== clientId) ||
        callback.getAll('client_id').length > 1 || callback.getAll('code').length !== 1)
      throw new ChatGptError('ChatGPT 登录回调缺少有效的注册信息。');
    const code = callback.get('code');
    if (!code) throw new ChatGptError('ChatGPT 登录回调缺少授权码。');
    const tokens = await post(ISSUER + '/api/accounts/oauth/token', '兑换授权凭证', {
      grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier,
      redirect_uri: redirect, resource: RESOURCE
    });
    const credential = tokenFields(tokens, now());
    const identity = await verifyIdentity(fetcher, tokens.id_token, clientId, nonce, now());
    if (account && identity.subject !== account.subject) throw new ChatGptError('请选择此注册对应的 ChatGPT 账号。');
    return { ...identity, ...credential, clientId, idToken: tokens.id_token };
  }
  async function refresh(account) {
    const tokens = await post(ISSUER + '/api/accounts/oauth/token', '刷新授权凭证', {
      grant_type: 'refresh_token', client_id: account.clientId, refresh_token: account.refresh, resource: RESOURCE
    });
    return { ...account, ...tokenFields(tokens, now(), account.scopes) };
  }
  async function revoke(account) {
    const discovery = await fetchJson(fetcher, ISSUER + '/.well-known/openid-configuration', '读取授权服务配置');
    let endpoint;
    try { endpoint = new URL(discovery.revocation_endpoint); } catch {
      throw new ChatGptError('无法确认 ChatGPT 撤销接口。');
    }
    if (endpoint.origin !== ISSUER || endpoint.username || endpoint.password)
      throw new ChatGptError('无法确认 ChatGPT 撤销接口。');
    await post(endpoint.href, '撤销授权', { token: account.refresh, token_type_hint: 'refresh_token',
      client_id: account.clientId }, true);
  }
  async function models(access) {
    const result = await fetchJson(fetcher, RESOURCE + '/models', '加载模型目录', {
      headers: { Authorization: 'Bearer ' + access }
    });
    if (!Array.isArray(result.models)) throw new ChatGptError('ChatGPT 未返回可用模型目录。');
    return result.models.filter(model => model?.visibility === 'list' && typeof model.slug === 'string' && model.slug)
      .map(model => ({ id: model.slug, name: String(model.display_name || model.slug),
        contextWindow: Number.isSafeInteger(model.context_window) && model.context_window > 0 ? model.context_window : 0 }));
  }
  return { signIn, refresh, revoke, models };
}

module.exports = { createChatGptOAuth, chatGptResponseProxy, ChatGptError, REAUTH_CODES };
