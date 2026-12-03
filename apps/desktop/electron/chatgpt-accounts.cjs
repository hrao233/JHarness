const { randomUUID } = require('node:crypto');
const { ChatGptError, REAUTH_CODES } = require('./chatgpt-oauth.cjs');

const CHATGPT_PROVIDER = 'chatgpt-plan';
const disconnected = 'ChatGPT 账号需要重新登录。请打开模型设置。';
const reasoningLevels = ['low', 'medium', 'high', 'xhigh', 'max'];
const reasoningModels = new Map([
  ['gpt-6.2-astra', reasoningLevels],
  ['gpt-6.2-sol', reasoningLevels],
  ['gpt-6.1-sol', reasoningLevels],
  ['gpt-6.1-terra', ['none', ...reasoningLevels]],
  ['gpt-6-luna', ['none', ...reasoningLevels]],
  ['gpt-6-sol', ['none', ...reasoningLevels]],
  ['gpt-5.6-sol', ['none', ...reasoningLevels]],
  ['gpt-5.6', ['none', ...reasoningLevels]]
]);

function chatGptEffortLevels(modelId) {
  // The account catalog identifies available models. Use documented Responses capabilities by slug.
  const levels = reasoningModels.get(modelId);
  return levels ? ['default', ...levels] : [];
}

function createChatGptAccounts({ settings, changeSettings, safeStorage, oauth, now = Date.now }) {
  const pending = new Map();
  const disabled = new Set();
  let signingIn = false;
  const records = () => settings().chatGptAccounts || [];
  const recordFor = id => records().find(entry => entry.id === id);
  function checkStorage() {
    if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text')
      throw new ChatGptError('系统凭证保护不可用。');
  }
  function decode(entry) {
    checkStorage();
    try { return JSON.parse(safeStorage.decryptString(Buffer.from(entry.encrypted, 'base64'))); }
    catch { throw new ChatGptError('无法解密 ChatGPT 账号。请检查系统凭证存储。'); }
  }
  function tryDecode(entry) {
    try { return decode(entry); } catch { return null; }
  }
  function store(id, credential, connected) {
    checkStorage();
    const encrypted = safeStorage.encryptString(JSON.stringify(credential)).toString('base64');
    changeSettings(state => {
      state.chatGptAccounts ||= [];
      const index = state.chatGptAccounts.findIndex(entry => entry.id === id);
      const item = { id, connected, encrypted };
      if (index < 0) state.chatGptAccounts.push(item);
      else state.chatGptAccounts[index] = item;
    });
  }
  function clear(entry, credential) {
    const { clientId, subject, email } = credential;
    store(entry.id, { clientId, subject, email }, false);
  }
  function serialize(id, operation) {
    const next = (pending.get(id) || Promise.resolve()).then(operation);
    const settled = next.then(() => {}, () => {}).finally(() => {
      if (pending.get(id) === settled) pending.delete(id);
    });
    pending.set(id, settled);
    return next;
  }
  function list() {
    return records().map((entry, index) => {
      const ordinal = index + 1;
      let email = '';
      let canRead = true;
      try { email = decode(entry).email; } catch { canRead = false; }
      return { id: entry.id, email, ordinal, connected: entry.connected && canRead && !disabled.has(entry.id) };
    });
  }
  async function signIn(id) {
    if (signingIn) throw new ChatGptError('请先完成当前的 ChatGPT 登录。');
    checkStorage();
    const hostId = changeSettings(state => (state.chatGptHostId ||= 'urn:uuid:' + randomUUID()));
    signingIn = true;
    try {
      return await serialize(id || '', async () => {
        const entry = id ? recordFor(id) : null;
        if (id && !entry) throw new ChatGptError('找不到 ChatGPT 账号。');
        const existing = entry ? tryDecode(entry) : null;
        const credential = await oauth.signIn(hostId, existing);
        if (records().some(account => account.id !== id && tryDecode(account)?.clientId === credential.clientId))
          throw new ChatGptError('此 ChatGPT 注册已存在，请从账号列表重新登录。');
        const accountId = id || randomUUID();
        store(accountId, credential, true);
        return { accountId, firstPlanSignIn: !entry && records().length === 1 };
      });
    } finally {
      signingIn = false;
    }
  }
  async function accessToken(id) {
    if (disabled.has(id)) throw new ChatGptError(disconnected);
    return serialize(id, async () => {
      const entry = recordFor(id);
      if (!entry?.connected || disabled.has(id)) throw new ChatGptError(disconnected);
      const credential = decode(entry);
      const currentTime = now();
      if (credential.expiresAt > currentTime &&
          (credential.expiresAt - currentTime > 120_000 || credential.refreshAfter > currentTime))
        return credential.access;
      try {
        const fresh = await oauth.refresh(credential);
        store(id, fresh, true);
        if (disabled.has(id)) throw new ChatGptError(disconnected);
        return fresh.access;
      } catch (error) {
        if (REAUTH_CODES.has(error.code) || error.code === 'missing_plan_scope') clear(entry, credential);
        throw error;
      }
    });
  }
  async function models(id) {
    return oauth.models(await accessToken(id));
  }
  async function signOut(id) {
    if (disabled.has(id)) throw new ChatGptError('此 ChatGPT 账号正在退出。');
    disabled.add(id);
    try {
      return await serialize(id, async () => {
        const entry = recordFor(id);
        if (!entry?.connected) return { remoteRevoked: true };
        const credential = decode(entry);
        let remoteRevoked = false;
        try {
          await oauth.revoke(credential);
          remoteRevoked = true;
        } catch (error) {
          if (!error.status || error.status >= 500) {
            try {
              await new Promise(resolve => setTimeout(resolve, 400));
              await oauth.revoke(credential);
              remoteRevoked = true;
            } catch { /* The user can revoke the registration in ChatGPT settings. */ }
          }
        } finally {
          clear(entry, credential);
        }
        return { remoteRevoked };
      });
    } finally {
      disabled.delete(id);
    }
  }
  async function remove(id) {
    if (disabled.has(id)) throw new ChatGptError('此 ChatGPT 账号正在处理中。');
    disabled.add(id);
    try {
      return await serialize(id, async () => {
        const entry = recordFor(id);
        if (!entry) throw new ChatGptError('找不到 ChatGPT 账号。');
        let remoteRevoked = true;
        if (entry.connected) {
          const credential = tryDecode(entry);
          if (credential?.refresh) {
            remoteRevoked = false;
            try {
              await oauth.revoke(credential);
              remoteRevoked = true;
            } catch { /* Proceed with local removal; user can revoke in ChatGPT settings. */ }
          }
        }
        changeSettings(state => {
          state.chatGptAccounts = (state.chatGptAccounts || []).filter(item => item.id !== id);
          if (Array.isArray(state.models)) {
            const removedModels = new Set(state.models
              .filter(item => item.provider === CHATGPT_PROVIDER && item.accountId === id)
              .map(item => item.id));
            state.models = state.models.filter(item => !removedModels.has(item.id));
            if (removedModels.has(state.defaultModelId)) state.defaultModelId = state.models[0]?.id || '';
            if (removedModels.has(state.auxModelId)) state.auxModelId = '';
            if (Array.isArray(state.presets)) {
              for (const preset of state.presets) {
                if (removedModels.has(preset?.modelId)) preset.modelId = '';
              }
            }
          }
        });
        return { remoteRevoked };
      });
    } finally {
      disabled.delete(id);
    }
  }
  return { list, signIn, signOut, remove, models, accessToken };
}

function registerChatGptIpc({ handleMain, chatGptAccounts, changeSettings, publicSettings, call }) {
  handleMain('jh:chatgpt-accounts', () => chatGptAccounts.list());
  handleMain('jh:chatgpt-sign-in', (_, id) => chatGptAccounts.signIn(id));
  handleMain('jh:chatgpt-sign-out', (_, id) => chatGptAccounts.signOut(id));
  handleMain('jh:chatgpt-remove-account', (_, id) => chatGptAccounts.remove(id));
  handleMain('jh:chatgpt-models', (_, id) => chatGptAccounts.models(id));
  handleMain('jh:chatgpt-test-model', (_, accountId, modelId) =>
    call('testModel', { provider: CHATGPT_PROVIDER, accountId, model: modelId }));
  handleMain('jh:chatgpt-save-model', async (_, accountId, modelId, makeDefault) => {
    const selected = (await chatGptAccounts.models(accountId)).find(model => model.id === modelId);
    if (!selected) throw new ChatGptError('所选模型不在此 ChatGPT 账号的可用目录中。');
    const savedModelId = changeSettings(state => {
      if (!state.chatGptAccounts?.some(entry => entry.id === accountId && entry.connected))
        throw new ChatGptError(disconnected);
      const existing = state.models.find(model => model.provider === CHATGPT_PROVIDER &&
        model.accountId === accountId && model.model === modelId);
      const id = existing?.id || randomUUID();
      const profile = { id, provider: CHATGPT_PROVIDER, accountId, model: modelId, label: selected.name,
        contextWindow: selected.contextWindow };
      if (existing) state.models[state.models.indexOf(existing)] = profile;
      else state.models.push(profile);
      if (!state.defaultModelId || makeDefault === true) state.defaultModelId = id;
      return id;
    });
    return { ...publicSettings(), savedModelId };
  });
}

module.exports = { CHATGPT_PROVIDER, chatGptEffortLevels, createChatGptAccounts, registerChatGptIpc };
