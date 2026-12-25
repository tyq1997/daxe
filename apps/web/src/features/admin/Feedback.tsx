import { useEffect, useState, type FormEvent } from 'react';
import { createSessionApiClient } from '../auth/session.ts';
import { t } from '../../lib/language.ts';

const labels = { open: '待处理', reviewing: '处理中', resolved: '已解决' };
type Ticket = {
  id: string;
  title: string;
  description: string;
  createdAt: string;
  email: string | null;
  status: keyof typeof labels;
};
const api = () => createSessionApiClient(null, { retries: 0, onError: () => {} });

export function FeedbackForm() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    const data = new FormData(e.currentTarget);
    setError('');
    setBusy(true);
    try {
      const response = await api().post<{ id: string }>('/api/feedback', {
        title: String(data.get('title')).trim(), description: String(data.get('description')).trim(),
      });
      setReceipt(response.id);
    } catch (cause) {
      setError(t(cause instanceof Error ? cause.message : '提交失败，请重试'));
    } finally { setBusy(false); }
  };
  return <section className="feedback-page">
    <h1>{t('问题反馈')}</h1>
    {receipt ? <div role="status">
      <h2>{t('已收到你的反馈')}</h2>
      <p>{t('反馈编号')} <code>{receipt}</code></p>
      <button className="wb-btn" onClick={() => setReceipt('')}>{t('继续反馈')}</button>
    </div> : <form onSubmit={submit}>
      <p>{t('反馈将发送给 Daxe 管理员，并关联你的登录账号。不会自动上传会话、日志或文件。')}</p>
      <label>{t('问题标题')}<input name="title" required maxLength={160} disabled={busy}
        placeholder={t('例如，切换会话时一直显示加载中')} /></label>
      <label>{t('问题描述')}<textarea name="description" required maxLength={6000} rows={9} disabled={busy}
        placeholder={t('请描述操作步骤、预期结果和实际现象，注明系统和 Daxe 版本。')} /></label>
      <p>{t('请勿填写密码、密钥、个人隐私或项目源码。')}</p>
      {error && <div role="alert">{error}</div>}
      <div><button className="wb-btn wb-btn-primary" disabled={busy}>{t(busy ? '提交中…' : '提交反馈')}</button></div>
    </form>}
  </section>;
}

export function FeedbackInbox() {
  const [filter, setFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<{ items: Ticket[]; more: boolean }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setPage(undefined);
    setError('');
    void api().get<{ items: Ticket[]; more: boolean }>('/api/admin/feedback', {
      query: { offset: String(offset), ...(filter ? { status: filter } : {}) }, signal,
    }).then(data => {
      if (signal.aborted) return;
      if (!data.items.length && offset) setOffset(offset - 30);
      else setPage(data);
    }).catch(err => { if (!signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [filter, offset, revision]);
  const changeStatus = async (id: string, status: string) => {
    setSaving(true);
    try {
      await api().patch('/api/admin/feedback/' + encodeURIComponent(id), { status });
      setRevision(n => n + 1);
    } catch (err) { setError(err instanceof Error ? err.message : t('保存失败')); }
    finally { setSaving(false); }
  };
  const options = Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>);
  return <section className="admin-page">
    <nav className="settings-subnav">
      <a className="settings-subnav__tab" href="#/admin/home">{t('首页')}</a>
      <a className="settings-subnav__tab" href="#/admin/users">{t('用户管理')}</a>
      <a className="settings-subnav__tab" href="#/admin/messages">{t('消息发送')}</a>
      <a className="settings-subnav__tab is-active" href="#/admin/feedback">{t('用户反馈')}</a>
    </nav>
    <header className="admin-page__head"><h1>{t('用户反馈')}</h1>
      <select aria-label={t('反馈状态')} value={filter} disabled={saving}
        onChange={e => { setFilter(e.target.value); setOffset(0); }}>
        <option value="">{t('全部状态')}</option>{options}
      </select>
      <button className="wb-btn" onClick={() => setRevision(n => n + 1)}>{t('刷新')}</button>
    </header>
    {error && <p role="alert">{error}</p>}
    {!error && !page && <p role="status">{t('加载中…')}</p>}
    {page && !page.items.length && <p>{t('暂无反馈')}</p>}
    {page?.items.map(ticket => <article className="feedback-ticket" key={ticket.id}>
      <header><strong translate="no">{ticket.title}</strong>
        <select disabled={saving} aria-label={t('反馈状态') + ' ' + ticket.id} value={ticket.status}
          onChange={e => void changeStatus(ticket.id, e.target.value)}>{options}</select></header>
      <small>{ticket.email ?? t('账号已删除')} · {new Date(ticket.createdAt).toLocaleString()} · {ticket.id}</small>
      <p translate="no">{ticket.description}</p>
    </article>)}
    {page && (offset > 0 || page.more) && <footer>
      <button className="wb-btn" disabled={!offset} onClick={() => setOffset(offset - 30)}>{t('上一页')}</button>
      <button className="wb-btn" disabled={!page.more} onClick={() => setOffset(offset + 30)}>{t('下一页')}</button>
    </footer>}
  </section>;
}
