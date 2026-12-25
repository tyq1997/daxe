/**
 * 后台管理 · 首页总览（#/admin/home）。
 *
 * 仪表盘总览：实时在线率与活跃度双环仪表盘、5 项核心 KPI（含今日新增用户）、
 * 实时在线普通用户明细（已剔除管理员）与近 7 日日活趋势图。
 */

import { createSessionClient, createSharedTokenStorage, SessionError } from '../auth/session.ts';

interface TrendPoint {
  date: string;
  label: string;
  dau: number;
  isToday: boolean;
}

export interface OnlineUserItem {
  id: string;
  name: string;
  email: string;
  role: 'user' | 'admin';
  sessionActive: boolean;
  deviceOnline: boolean;
  sessionCount: number;
  deviceCount: number;
  lastActiveAt: string | null;
}

interface StatsResponse {
  total: number;
  active: number;
  admins: number;
  newToday: number;
  onlineUsers: number;
  onlineSessions: number;
  onlineDevices: number;
  onlineWindowMinutes: number;
  onlineUserList?: OnlineUserItem[];
  dau: number;
  wau: number;
  timezone: string;
  trend7d: TrendPoint[];
  generatedAt?: string;
}

interface FallbackUsersResponse {
  items: Array<{
    id: string;
    email: string;
    name: string;
    role: 'user' | 'admin';
    status: 'active' | 'disabled';
    lastLoginAt: string | null;
  }>;
}

type Client = ReturnType<typeof createSessionClient>;

const GAUGE_RADIUS = 52;
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;
// 240° 开口仪表盘弧长（占整圆 2/3）
const GAUGE_ARC = (GAUGE_CIRCUMFERENCE * 240) / 360;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatExactTime(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatRelativeTime(value: string | null, now = Date.now()): string {
  if (!value) return '刚刚活跃';
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return value;
  const diffSec = Math.max(0, Math.round((now - ts) / 1000));
  if (diffSec < 45) return '刚刚活跃';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ts).toLocaleDateString();
}

function userInitial(name: string, email: string): string {
  const src = (name || email || '?').trim();
  return (src[0] ?? '?').toUpperCase();
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function setGaugeProgress(pathEl: SVGCircleElement | null, pct: number): void {
  if (!pathEl) return;
  const clamped = clampPct(pct);
  const filled = (GAUGE_ARC * clamped) / 100;
  pathEl.style.strokeDasharray = `${filled.toFixed(2)} ${GAUGE_CIRCUMFERENCE.toFixed(2)}`;
}

function renderTrendChartSvg(trend: TrendPoint[]): string {
  if (trend.length === 0) return '';
  const width = 420;
  const height = 164;
  const padX = 28;
  const padTop = 26;
  const padBottom = 26;
  const chartW = width - padX * 2;
  const chartH = height - padTop - padBottom;
  const maxVal = Math.max(1, ...trend.map((p) => p.dau));
  const stepX = trend.length > 1 ? chartW / (trend.length - 1) : 0;

  const points = trend.map((point, index) => {
    const x = padX + index * stepX;
    const ratio = point.dau / maxVal;
    const y = padTop + chartH - ratio * (chartH - 10);
    return { ...point, x, y };
  });

  const linePath = points
    .map((pt, i) => {
      if (i === 0) return `M ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`;
      const prev = points[i - 1]!;
      const cx = ((prev.x + pt.x) / 2).toFixed(1);
      return `C ${cx} ${prev.y.toFixed(1)}, ${cx} ${pt.y.toFixed(1)}, ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`;
    })
    .join(' ');

  const baseY = (padTop + chartH).toFixed(1);
  const areaPath = `${linePath} L ${points[points.length - 1]!.x.toFixed(1)} ${baseY} L ${points[0]!.x.toFixed(1)} ${baseY} Z`;

  const gridLines = [0, 0.5, 1]
    .map((ratio) => {
      const y = (padTop + chartH - ratio * (chartH - 10)).toFixed(1);
      return `<line x1="${padX - 8}" y1="${y}" x2="${width - padX + 8}" y2="${y}" class="admin-chart-grid" />`;
    })
    .join('');

  const barsAndNodes = points
    .map((pt) => {
      const barH = Math.max(4, padTop + chartH - pt.y);
      const barY = padTop + chartH - barH;
      const barCls = pt.isToday ? 'admin-chart-bar is-today' : 'admin-chart-bar';
      const dotCls = pt.isToday ? 'admin-chart-dot is-today' : 'admin-chart-dot';
      return `<g class="admin-chart-point">
        <title>${escapeHtml(`${pt.date}: ${pt.dau} 人活跃`)}</title>
        <rect x="${(pt.x - 10).toFixed(1)}" y="${barY.toFixed(1)}" width="20" height="${barH.toFixed(1)}" rx="5" class="${barCls}" />
        <circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${pt.isToday ? 5 : 3.5}" class="${dotCls}" />
        <text x="${pt.x.toFixed(1)}" y="${(pt.y - 10).toFixed(1)}" text-anchor="middle" class="admin-chart-val${pt.isToday ? ' is-today' : ''}">${pt.dau}</text>
        <text x="${pt.x.toFixed(1)}" y="${(height - 6).toFixed(1)}" text-anchor="middle" class="admin-chart-day${pt.isToday ? ' is-today' : ''}">${escapeHtml(pt.label)}</text>
      </g>`;
    })
    .join('');

  return `<svg class="admin-trend-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="近 7 日活跃趋势图">
    <defs>
      <linearGradient id="admin-area-grad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="currentColor" stop-opacity="0.14" />
        <stop offset="100%" stop-color="currentColor" stop-opacity="0.01" />
      </linearGradient>
    </defs>
    ${gridLines}
    <path d="${areaPath}" fill="url(#admin-area-grad)" />
    <path d="${linePath}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    ${barsAndNodes}
  </svg>`;
}

export function mountAdminHome(
  host: HTMLElement,
  client: Client = createSessionClient({ storage: createSharedTokenStorage() }),
): () => void {
  let disposed = false;
  let allOnlineUsers: OnlineUserItem[] = [];
  let onlineQuery = '';
  let onlineChannel: 'all' | 'session' | 'device' = 'all';

  host.innerHTML = `
    <section class="admin-page admin-home" data-testid="admin-home">
      <nav class="settings-subnav" aria-label="后台导航" style="margin-bottom:14px;">
        <a class="settings-subnav__tab is-active" href="#/admin/home">首页</a>
        <a class="settings-subnav__tab" href="#/admin/users">用户管理</a>
        <a class="settings-subnav__tab" href="#/admin/messages">消息发送</a>
        <a class="settings-subnav__tab" href="#/admin/feedback">用户反馈</a>
      </nav>

      <section class="admin-hero" data-testid="admin-hero" aria-label="实时运营监控仪表盘">
        <div class="admin-hero__left">
          <div class="admin-hero__status-row">
            <span class="admin-hero__live-pill">
              <span class="admin-live-dot" aria-hidden="true"></span>
              实时监控 · 已剔除管理员
            </span>
            <span class="admin-hero__updated" data-testid="admin-home-updated">更新中…</span>
          </div>
          <h1 class="admin-hero__title">Daxe 运营监控台</h1>
          <p class="admin-hero__desc">实时掌握普通用户在线态势、今日新增增长与近 7 日活跃趋势。</p>
          <div class="admin-hero__actions">
            <button type="button" class="admin-hero__btn is-primary" data-testid="admin-home-refresh">刷新数据</button>
            <a class="admin-hero__btn" href="#/admin/users">管理用户</a>
            <a class="admin-hero__btn" href="#/admin/messages">群发通知</a>
          </div>
          <div class="admin-hero__meta-strip">
            <div class="admin-hero__meta-item">
              <span>正常账号</span>
              <strong data-testid="admin-hero-active">—</strong>
            </div>
            <div class="admin-hero__meta-item">
              <span>管理员</span>
              <strong data-testid="admin-hero-admins">—</strong>
            </div>
            <div class="admin-hero__meta-item">
              <span>7 日峰值</span>
              <strong data-testid="admin-hero-peak">—</strong>
            </div>
            <div class="admin-hero__meta-item">
              <span>统计窗口</span>
              <strong data-testid="admin-hero-window">15 分钟</strong>
            </div>
          </div>
        </div>

        <div class="admin-hero__gauges">
          <button type="button" class="admin-gauge-card is-online" data-testid="admin-gauge-online" aria-label="查看当前在线用户明细">
            <div class="admin-gauge-ring">
              <svg viewBox="0 0 132 132" class="admin-gauge-svg" aria-hidden="true">
                <circle
                  cx="66" cy="66" r="${GAUGE_RADIUS}"
                  class="admin-gauge-track"
                  stroke-dasharray="${GAUGE_ARC.toFixed(2)} ${GAUGE_CIRCUMFERENCE.toFixed(2)}"
                />
                <circle
                  cx="66" cy="66" r="${GAUGE_RADIUS}"
                  class="admin-gauge-fill is-online"
                  data-testid="admin-gauge-online-arc"
                  stroke-dasharray="0 ${GAUGE_CIRCUMFERENCE.toFixed(2)}"
                />
              </svg>
              <div class="admin-gauge-center">
                <strong data-testid="admin-gauge-online-val">—</strong>
                <span data-testid="admin-gauge-online-pct">0%</span>
              </div>
            </div>
            <div class="admin-gauge-caption">
              <span class="admin-gauge-title">实时在线率</span>
              <small data-testid="admin-gauge-online-sub">会话 0 · 设备 0</small>
            </div>
          </button>

          <div class="admin-gauge-card is-dau" data-testid="admin-gauge-dau">
            <div class="admin-gauge-ring">
              <svg viewBox="0 0 132 132" class="admin-gauge-svg" aria-hidden="true">
                <circle
                  cx="66" cy="66" r="${GAUGE_RADIUS}"
                  class="admin-gauge-track"
                  stroke-dasharray="${GAUGE_ARC.toFixed(2)} ${GAUGE_CIRCUMFERENCE.toFixed(2)}"
                />
                <circle
                  cx="66" cy="66" r="${GAUGE_RADIUS}"
                  class="admin-gauge-fill is-dau"
                  data-testid="admin-gauge-dau-arc"
                  stroke-dasharray="0 ${GAUGE_CIRCUMFERENCE.toFixed(2)}"
                />
              </svg>
              <div class="admin-gauge-center">
                <strong data-testid="admin-gauge-dau-val">—</strong>
                <span data-testid="admin-gauge-dau-pct">0%</span>
              </div>
            </div>
            <div class="admin-gauge-caption">
              <span class="admin-gauge-title">今日活跃率</span>
              <small data-testid="admin-gauge-dau-sub">WAU 0</small>
            </div>
          </div>
        </div>
      </section>

      <section class="admin-kpi-strip" data-testid="admin-stats" aria-label="核心运营指标">
        <article class="admin-kpi-card is-online is-interactive" data-testid="admin-stat-online" tabindex="0" role="button" aria-label="查看当前在线用户明细">
          <div class="admin-kpi-card__top">
            <span class="admin-kpi-card__label">当前在线用户</span>
            <span class="admin-kpi-card__dot is-online" aria-hidden="true"></span>
          </div>
          <div class="admin-kpi-card__value" data-testid="admin-stat-online-value">—</div>
          <div class="admin-kpi-card__sub" data-testid="admin-stat-online-sub">加载中…</div>
        </article>

        <article class="admin-kpi-card is-new" data-testid="admin-stat-new-today">
          <div class="admin-kpi-card__top">
            <span class="admin-kpi-card__label">今日新增用户</span>
            <span class="admin-kpi-card__dot is-new" aria-hidden="true"></span>
          </div>
          <div class="admin-kpi-card__value" data-testid="admin-stat-new-value">—</div>
          <div class="admin-kpi-card__sub" data-testid="admin-stat-new-sub">加载中…</div>
        </article>

        <article class="admin-kpi-card is-users" data-testid="admin-stat-users">
          <div class="admin-kpi-card__top">
            <span class="admin-kpi-card__label">用户总数</span>
            <span class="admin-kpi-card__dot is-users" aria-hidden="true"></span>
          </div>
          <div class="admin-kpi-card__value" data-testid="admin-stat-users-value">—</div>
          <div class="admin-kpi-card__sub" data-testid="admin-stat-users-sub">加载中…</div>
        </article>

        <article class="admin-kpi-card is-dau" data-testid="admin-stat-dau">
          <div class="admin-kpi-card__top">
            <span class="admin-kpi-card__label">今日日活（DAU）</span>
            <span class="admin-kpi-card__dot is-dau" aria-hidden="true"></span>
          </div>
          <div class="admin-kpi-card__value" data-testid="admin-stat-dau-value">—</div>
          <div class="admin-kpi-card__sub" data-testid="admin-stat-dau-sub">加载中…</div>
        </article>

        <article class="admin-kpi-card is-wau" data-testid="admin-stat-wau">
          <div class="admin-kpi-card__top">
            <span class="admin-kpi-card__label">近 7 日活跃（WAU）</span>
            <span class="admin-kpi-card__dot is-wau" aria-hidden="true"></span>
          </div>
          <div class="admin-kpi-card__value" data-testid="admin-stat-wau-value">—</div>
          <div class="admin-kpi-card__sub" data-testid="admin-stat-wau-sub">加载中…</div>
        </article>
      </section>

      <div class="admin-home__grid">
        <section class="admin-home__panel" data-testid="admin-home-online-panel" aria-labelledby="admin-online-title">
          <header class="admin-home__panel-head">
            <div class="admin-home__panel-title">
              <span class="admin-live-dot" aria-hidden="true"></span>
              <h2 id="admin-online-title">当前在线用户</h2>
              <span class="admin-page__badge" data-testid="admin-online-count">0 人在线</span>
              <span class="admin-page__badge is-subtle">不含管理员</span>
            </div>
            <div class="admin-home__panel-controls">
              <input
                type="search"
                class="admin-search admin-home__search"
                data-testid="admin-online-search"
                placeholder="筛选姓名或邮箱…"
                aria-label="筛选在线用户"
              />
              <select class="admin-filter" data-testid="admin-online-channel" aria-label="按在线来源筛选">
                <option value="all">全部来源</option>
                <option value="session">仅会话活跃</option>
                <option value="device">仅设备在线</option>
              </select>
            </div>
          </header>
          <p class="admin-home__panel-note" data-testid="admin-online-note" hidden></p>
          <div class="admin-table-wrap">
            <table class="admin-table">
              <thead>
                <tr>
                  <th>用户</th>
                  <th>在线状态</th>
                  <th>最近活跃</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody data-testid="admin-home-online-rows">
                <tr><td colspan="4">加载中…</td></tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="admin-home__panel" data-testid="admin-home-trend" aria-labelledby="admin-trend-title">
          <header class="admin-home__panel-head">
            <div>
              <h2 id="admin-trend-title">近 7 日日活趋势</h2>
              <p class="admin-page__hint" data-testid="admin-trend-tz">按 Asia/Shanghai 统计每日独立活跃用户</p>
            </div>
          </header>
          <div class="admin-trend-chart-box" data-testid="admin-dau-spark"></div>
          <dl class="admin-trend-summary" data-testid="admin-trend-summary">
            <div><dt>今日新增</dt><dd data-testid="admin-summary-new">—</dd></div>
            <div><dt>今日 DAU</dt><dd data-testid="admin-summary-dau">—</dd></div>
            <div><dt>7 日峰值</dt><dd data-testid="admin-summary-peak">—</dd></div>
            <div><dt>7 日均值</dt><dd data-testid="admin-summary-avg">—</dd></div>
          </dl>
        </section>
      </div>

      <section class="admin-shortcuts-bar" aria-label="快捷入口">
        <a class="admin-shortcut" href="#/admin/users">
          <strong>用户管理</strong>
          <span>搜索账号、调整角色、禁用或重置密码</span>
        </a>
        <a class="admin-shortcut" href="#/admin/messages">
          <strong>消息发送</strong>
          <span>群发系统通知或定向联系在线用户</span>
        </a>
        <a class="admin-shortcut" href="#/admin/feedback">
          <strong>用户反馈</strong>
          <span>查看并跟进用户提交的问题反馈</span>
        </a>
      </section>
    </section>`;

  const updatedEl = host.querySelector<HTMLElement>('[data-testid="admin-home-updated"]')!;
  const refreshBtn = host.querySelector<HTMLButtonElement>('[data-testid="admin-home-refresh"]')!;
  const onlineCard = host.querySelector<HTMLElement>('[data-testid="admin-stat-online"]')!;
  const onlineGaugeBtn = host.querySelector<HTMLButtonElement>('[data-testid="admin-gauge-online"]')!;
  const onlinePanel = host.querySelector<HTMLElement>('[data-testid="admin-home-online-panel"]')!;

  const heroActiveEl = host.querySelector<HTMLElement>('[data-testid="admin-hero-active"]')!;
  const heroAdminsEl = host.querySelector<HTMLElement>('[data-testid="admin-hero-admins"]')!;
  const heroPeakEl = host.querySelector<HTMLElement>('[data-testid="admin-hero-peak"]')!;
  const heroWindowEl = host.querySelector<HTMLElement>('[data-testid="admin-hero-window"]')!;

  const gaugeOnlineArc = host.querySelector<SVGCircleElement>('[data-testid="admin-gauge-online-arc"]');
  const gaugeOnlineVal = host.querySelector<HTMLElement>('[data-testid="admin-gauge-online-val"]')!;
  const gaugeOnlinePct = host.querySelector<HTMLElement>('[data-testid="admin-gauge-online-pct"]')!;
  const gaugeOnlineSub = host.querySelector<HTMLElement>('[data-testid="admin-gauge-online-sub"]')!;

  const gaugeDauArc = host.querySelector<SVGCircleElement>('[data-testid="admin-gauge-dau-arc"]');
  const gaugeDauVal = host.querySelector<HTMLElement>('[data-testid="admin-gauge-dau-val"]')!;
  const gaugeDauPct = host.querySelector<HTMLElement>('[data-testid="admin-gauge-dau-pct"]')!;
  const gaugeDauSub = host.querySelector<HTMLElement>('[data-testid="admin-gauge-dau-sub"]')!;

  const statOnlineValueEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-online-value"]')!;
  const statOnlineSubEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-online-sub"]')!;
  const statNewValueEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-new-value"]')!;
  const statNewSubEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-new-sub"]')!;
  const statUsersValueEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-users-value"]')!;
  const statUsersSubEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-users-sub"]')!;
  const statDauValueEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-dau-value"]')!;
  const statDauSubEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-dau-sub"]')!;
  const statWauValueEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-wau-value"]')!;
  const statWauSubEl = host.querySelector<HTMLElement>('[data-testid="admin-stat-wau-sub"]')!;

  const onlineCountEl = host.querySelector<HTMLElement>('[data-testid="admin-online-count"]')!;
  const onlineNoteEl = host.querySelector<HTMLElement>('[data-testid="admin-online-note"]')!;
  const onlineRowsEl = host.querySelector<HTMLElement>('[data-testid="admin-home-online-rows"]')!;
  const onlineSearchEl = host.querySelector<HTMLInputElement>('[data-testid="admin-online-search"]')!;
  const onlineChannelEl = host.querySelector<HTMLSelectElement>('[data-testid="admin-online-channel"]')!;
  const dauSparkEl = host.querySelector<HTMLElement>('[data-testid="admin-dau-spark"]')!;
  const trendTzEl = host.querySelector<HTMLElement>('[data-testid="admin-trend-tz"]')!;
  const summaryNewEl = host.querySelector<HTMLElement>('[data-testid="admin-summary-new"]')!;
  const summaryDauEl = host.querySelector<HTMLElement>('[data-testid="admin-summary-dau"]')!;
  const summaryPeakEl = host.querySelector<HTMLElement>('[data-testid="admin-summary-peak"]')!;
  const summaryAvgEl = host.querySelector<HTMLElement>('[data-testid="admin-summary-avg"]')!;

  const renderOnlineRows = (): void => {
    const keyword = onlineQuery.trim().toLowerCase();
    const filtered = allOnlineUsers.filter((user) => {
      if (user.role === 'admin') return false;
      if (onlineChannel === 'session' && !user.sessionActive) return false;
      if (onlineChannel === 'device' && !user.deviceOnline) return false;
      if (!keyword) return true;
      return user.name.toLowerCase().includes(keyword) || user.email.toLowerCase().includes(keyword);
    });

    if (allOnlineUsers.length === 0) {
      onlineRowsEl.innerHTML = '<tr><td colspan="4" class="admin-muted">当前暂无普通用户在线</td></tr>';
      return;
    }
    if (filtered.length === 0) {
      onlineRowsEl.innerHTML = '<tr><td colspan="4" class="admin-muted">没有匹配的在线用户</td></tr>';
      return;
    }
    onlineRowsEl.innerHTML = filtered
      .map((user) => {
        const badges: string[] = [];
        if (user.sessionActive) {
          badges.push(
            `<span class="admin-chip is-online-session">会话活跃${user.sessionCount > 1 ? ` ×${user.sessionCount}` : ''}</span>`,
          );
        }
        if (user.deviceOnline) {
          badges.push(
            `<span class="admin-chip is-online-device">设备在线${user.deviceCount > 1 ? ` ×${user.deviceCount}` : ''}</span>`,
          );
        }
        if (badges.length === 0) {
          badges.push('<span class="admin-chip is-active">在线</span>');
        }
        return `
          <tr data-user-id="${escapeHtml(user.id)}">
            <td>
              <div class="admin-online-user">
                <span class="admin-online-avatar" aria-hidden="true">${escapeHtml(userInitial(user.name, user.email))}</span>
                <div class="admin-online-meta">
                  <strong>${escapeHtml(user.name || '未命名用户')}</strong>
                  <span class="admin-muted">${escapeHtml(user.email)}</span>
                </div>
              </div>
            </td>
            <td><div class="admin-online-badges">${badges.join('')}</div></td>
            <td title="${escapeHtml(formatExactTime(user.lastActiveAt))}">${escapeHtml(formatRelativeTime(user.lastActiveAt))}</td>
            <td class="admin-actions">
              <button type="button" class="admin-button" data-action="message">发消息</button>
              <button type="button" class="admin-button" data-action="users">详情</button>
            </td>
          </tr>`;
      })
      .join('');
  };

  const loadFallbackOnlineUsers = async (expectedCount: number, windowMinutes: number): Promise<OnlineUserItem[]> => {
    if (expectedCount <= 0) return [];
    try {
      const res = await client.get<FallbackUsersResponse>('/api/admin/users?role=user&status=active&limit=100&offset=0');
      const cutoffMs = Date.now() - windowMinutes * 60_000;
      const normalUsers = (res.items ?? []).filter((u) => u.status === 'active' && u.role !== 'admin');
      const sorted = [...normalUsers]
        .filter((u) => Boolean(u.lastLoginAt))
        .sort((a, b) => (Date.parse(b.lastLoginAt ?? '') || 0) - (Date.parse(a.lastLoginAt ?? '') || 0));
      const withinWindow = sorted.filter((u) => u.lastLoginAt && Date.parse(u.lastLoginAt) >= cutoffMs);
      const source = withinWindow.length >= expectedCount ? withinWindow : sorted.slice(0, expectedCount);
      return source.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: 'user',
        sessionActive: true,
        deviceOnline: false,
        sessionCount: 1,
        deviceCount: 0,
        lastActiveAt: u.lastLoginAt,
      }));
    } catch {
      return [];
    }
  };

  const loadStats = async (): Promise<void> => {
    refreshBtn.disabled = true;
    try {
      const stats = await client.get<StatsResponse>('/api/admin/stats');
      if (disposed) return;

      const normalActiveTotal = Math.max(0, stats.active - stats.admins);
      let displayOnlineCount = stats.onlineUsers;
      let usingFallback = false;

      if (Array.isArray(stats.onlineUserList)) {
        allOnlineUsers = stats.onlineUserList.filter((u) => u.role !== 'admin');
        displayOnlineCount = allOnlineUsers.length;
        onlineNoteEl.hidden = true;
        onlineNoteEl.textContent = '';
      } else {
        usingFallback = true;
        // 旧后端尚未重启时，onlineUsers 包含当前登录的管理员，前端按普通用户兜底剔除管理员。
        const estimatedNormalOnline = Math.max(0, stats.onlineUsers - 1);
        allOnlineUsers = await loadFallbackOnlineUsers(estimatedNormalOnline, stats.onlineWindowMinutes || 15);
        if (disposed) return;
        displayOnlineCount = allOnlineUsers.length;
        onlineNoteEl.hidden = false;
        onlineNoteEl.textContent = '已自动剔除管理员账号；重启后端服务后将切换为精确会话/设备在线明细。';
      }

      const onlineRate = normalActiveTotal > 0 ? clampPct((displayOnlineCount / normalActiveTotal) * 100) : 0;
      const dauRate = normalActiveTotal > 0 ? clampPct((stats.dau / normalActiveTotal) * 100) : 0;
      const peak = Math.max(0, ...stats.trend7d.map((p) => p.dau));
      const avg = stats.trend7d.length
        ? (stats.trend7d.reduce((sum, p) => sum + p.dau, 0) / stats.trend7d.length).toFixed(1)
        : '0';

      heroActiveEl.textContent = String(stats.active);
      heroAdminsEl.textContent = String(stats.admins);
      heroPeakEl.textContent = String(peak);
      heroWindowEl.textContent = `近 ${stats.onlineWindowMinutes} 分钟`;

      gaugeOnlineVal.textContent = String(displayOnlineCount);
      gaugeOnlinePct.textContent = `${onlineRate}%`;
      gaugeOnlineSub.textContent = `会话 ${usingFallback ? displayOnlineCount : stats.onlineSessions} · 设备 ${stats.onlineDevices}`;
      setGaugeProgress(gaugeOnlineArc, onlineRate);

      gaugeDauVal.textContent = String(stats.dau);
      gaugeDauPct.textContent = `${dauRate}%`;
      gaugeDauSub.textContent = `WAU ${stats.wau}`;
      setGaugeProgress(gaugeDauArc, dauRate);

      statOnlineValueEl.textContent = String(displayOnlineCount);
      statOnlineSubEl.textContent = `会话 ${usingFallback ? displayOnlineCount : stats.onlineSessions} · 设备 ${stats.onlineDevices}（不含管理员）`;

      statNewValueEl.textContent = `+${stats.newToday}`;
      const newShare = stats.total > 0 ? ((stats.newToday / stats.total) * 100).toFixed(1) : '0.0';
      statNewSubEl.textContent = `占总用户 ${newShare}% · 今日注册`;

      statUsersValueEl.textContent = String(stats.total);
      statUsersSubEl.textContent = `正常 ${stats.active} · 管理员 ${stats.admins}`;

      statDauValueEl.textContent = String(stats.dau);
      statDauSubEl.textContent = `活跃占比 ${dauRate}%（不含管理员）`;

      statWauValueEl.textContent = String(stats.wau);
      statWauSubEl.textContent = `7 日峰值 ${peak} · 日均 ${avg}`;

      onlineCountEl.textContent = `${displayOnlineCount} 人在线`;
      trendTzEl.textContent = `按 ${stats.timezone || 'Asia/Shanghai'} 统计每日独立活跃用户（不含管理员）`;
      summaryNewEl.textContent = `+${stats.newToday}`;
      summaryDauEl.textContent = String(stats.dau);
      summaryPeakEl.textContent = String(peak);
      summaryAvgEl.textContent = avg;

      dauSparkEl.innerHTML = renderTrendChartSvg(stats.trend7d);
      renderOnlineRows();

      const updatedAt = stats.generatedAt ? new Date(stats.generatedAt) : new Date();
      updatedEl.textContent = `更新于 ${updatedAt.toLocaleTimeString()}`;
    } catch (error) {
      if (disposed) return;
      if (error instanceof SessionError && error.status === 401) {
        try {
          sessionStorage.setItem('daex.adminLogin', '1');
        } catch {
          /* ignore */
        }
        location.hash = '#/login';
        return;
      }
      if (error instanceof SessionError && error.status === 403) {
        host.innerHTML =
          '<section class="admin-page" data-testid="admin-denied"><h1>无权访问</h1><p class="admin-page__hint">后台管理仅限管理员账号；请用管理员登录后再打开本页。</p></section>';
        return;
      }
      updatedEl.textContent = '加载失败';
      onlineRowsEl.innerHTML = `<tr><td colspan="4" class="admin-muted">${escapeHtml(error instanceof Error ? error.message : '统计加载失败')}</td></tr>`;
    } finally {
      refreshBtn.disabled = false;
    }
  };

  const focusOnlinePanel = (): void => {
    onlinePanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    onlineSearchEl.focus();
  };

  onlineCard.addEventListener('click', focusOnlinePanel);
  onlineGaugeBtn.addEventListener('click', focusOnlinePanel);
  onlineCard.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      focusOnlinePanel();
    }
  });
  refreshBtn.addEventListener('click', () => {
    void loadStats();
  });
  onlineSearchEl.addEventListener('input', () => {
    onlineQuery = onlineSearchEl.value;
    renderOnlineRows();
  });
  onlineChannelEl.addEventListener('change', () => {
    onlineChannel = onlineChannelEl.value as 'all' | 'session' | 'device';
    renderOnlineRows();
  });
  onlineRowsEl.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if (!button) return;
    const id = button.closest<HTMLElement>('tr')?.dataset['userId'];
    if (!id) return;
    if (button.dataset['action'] === 'message') {
      location.hash = `#/admin/messages?userId=${encodeURIComponent(id)}`;
      return;
    }
    if (button.dataset['action'] === 'users') {
      location.hash = '#/admin/users';
    }
  });

  void loadStats();
  const refreshTimer = setInterval(() => {
    if (!disposed) void loadStats();
  }, 30_000);
  return () => {
    disposed = true;
    clearInterval(refreshTimer);
  };
}
