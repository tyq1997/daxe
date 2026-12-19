import { useEffect, useMemo, useState } from 'react';
import { createApiClient } from '../../lib/api.ts';

type Review = { command: string; fingerprint: string; trusted: boolean };

export function CodexMemoryTrust({ agentId, dismiss }: { agentId: string; dismiss?: () => void }) {
  const client = useMemo(() => createApiClient({ onError: () => {} }), []);
  const url = '/api/agents/' + encodeURIComponent(agentId) + '/memory/codex-hook';
  const [review, setReview] = useState<Review>();
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setReview(undefined);
    setFailed(false);
    void client.get<Review>(url).then(value => {
      if (!value?.command || !value.fingerprint) throw Error();
      if (current) setReview(value);
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, url, retry]);

  async function confirm() {
    if (!review || busy) return;
    setBusy(true);
    try {
      const saved = await client.post<Review>(url, { confirm: true, fingerprint: review.fingerprint });
      if (!saved.trusted || saved.fingerprint !== review.fingerprint) throw Error();
      setReview(saved);
    } catch {
      setFailed(true);
      setReview(undefined);
    } finally { setBusy(false); }
  }

  return <section className="codex-memory-trust" aria-label="Codex 记忆钩子" aria-live="polite">
    <strong>{review?.trusted ? 'Codex 已信任 Daxe 记忆钩子' : '在 Codex 中读取 Daxe 记忆'}</strong>
    {failed ? <p>无法核对钩子。请检查本机 Codex CLI 和记忆授权，或在 Codex 的 /hooks 中手动核对。</p>
      : !review ? <p>正在检查本机 Codex 配置…</p>
      : review.trusted ? <p>新会话可自动读取匹配的记忆。已打开的客户端如未生效，请重启一次。</p>
      : <>
        <p>每次发送消息时，当前 Codex 配置下的会话会将问题、工作目录和会话 ID 交给本机 Daxe 查询记忆。请核对以下命令。</p>
        <code>{review.command}</code>
      </>}
    <div>
      {review && !review.trusted && <button type="button" className="lw-primary" disabled={busy} onClick={() => void confirm()}>
        {busy ? '正在核验…' : '信任并启用'}
      </button>}
      {failed && <button type="button" className="lw-secondary" onClick={() => setRetry(value => value + 1)}>重新检查</button>}
      {dismiss && <button type="button" className="lw-secondary" disabled={busy} onClick={dismiss}>
        {review?.trusted || failed ? '关闭' : '稍后再说'}
      </button>}
    </div>
  </section>;
}
