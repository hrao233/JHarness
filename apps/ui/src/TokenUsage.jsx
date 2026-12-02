import React from 'react';

const fields = ['modelCalls', 'inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens', 'totalTokens'];

export function addTokenUsage(base, current) {
  return Object.fromEntries(fields.map(key => [key, (base?.[key] || 0) + (current?.[key] || 0)]));
}

export function cacheHitRate(usage) {
  return usage?.inputTokens > 0
    ? `${(100 * (usage.cachedTokens || 0) / usage.inputTokens).toFixed(1)}%` : '—';
}

export function TokenUsage({ usage, t = zh => zh }) {
  if (!(usage?.modelCalls > 0 || usage?.totalTokens > 0)) return null;
  const count = key => (usage[key] || 0).toLocaleString();
  return <div className="token-usage" aria-label={t('会话 Token 用量', 'Session token usage')}
    title={t('当前会话累计用量；缓存命中率 = 缓存命中 / 输入 Token。以模型返回的用量为准。',
      'Session totals reported by the model; cache hit rate = cached / input tokens.')}>
    <span>{t('会话累计', 'Session total')} <b>{count('totalTokens')}</b> tokens</span>
    <span>{t('输入', 'Input')} {count('inputTokens')} · {t('输出', 'Output')} {count('outputTokens')}</span>
    <span>{t('缓存命中', 'Cache hits')} <b>{count('cachedTokens')}</b>（{cacheHitRate(usage)}）</span>
  </div>;
}
