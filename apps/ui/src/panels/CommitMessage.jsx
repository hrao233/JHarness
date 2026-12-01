import React, { useState } from 'react';

export function CommitMessage({ enabled, generate, copy, errorText }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  async function generateMessage() {
    setBusy(true);
    setError('');
    setMessage('');
    setCopied(false);
    try {
      setMessage((await generate()).message);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return <section className="commit-message">
    <button type="button" className="secondary" disabled={!enabled || busy} onClick={generateMessage}>
      {busy ? '正在生成…' : '生成提交说明'}</button>
    {error && <p className="error-text" role="alert">{error}</p>}
    {message && <><pre className="review-code">{message}</pre><button type="button" className="secondary"
      onClick={async () => setCopied(await copy(message))}>{copied ? '已复制' : '复制提交说明'}</button></>}
  </section>;
}
