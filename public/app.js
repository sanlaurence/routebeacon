/* RouteBeacon console — vanilla JS, no external dependencies. */
(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const ICON = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
  const pad2 = (n) => String(n).padStart(2, '0');
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

  const VIEWS = ['overview', 'upstreams', 'connections', 'clients', 'events', 'settings'];
  const VIEW_META = {
    overview: ['总览', '出口状态与流量概览'],
    upstreams: ['代理源', '管理上游代理及其优先级'],
    connections: ['连接明细', '最近连接与流量记录'],
    clients: ['客户端', '局域网设备与流量统计'],
    events: ['事件日志', '路由、配置与认证事件'],
    settings: ['系统设置', '路由、探测、连接与访问凭据'],
  };
  const WINDOWS = [['15m', '15 分钟'], ['1h', '1 小时'], ['6h', '6 小时'], ['24h', '24 小时']];
  const PALETTE = ['#4cc9f0', '#a78bfa', '#ffb547', '#f472b6', '#60a5fa', '#5eead4', '#fb7185', '#facc15'];
  const STRATEGY_LABELS = { priority: '按优先级', lowest_latency: '按最低延迟' };
  const TYPE_LABELS = { http: 'HTTP 代理', socks5: 'SOCKS5 代理', direct: '直连', none: '无可用线路' };
  const EVENT_META = {
    route: ['路由切换', 'route'],
    fallback: ['故障回退', 'alert'],
    config: ['配置变更', 'settings'],
    auth: ['认证事件', 'lock'],
    startup: ['服务启动', 'radio'],
    shutdown: ['服务停止', 'power'],
  };
  const CLIENT_DEFAULTS = {
    mode: 'auto', manualSourceId: 'direct', strategy: 'priority', directFallback: true,
    probeUrl: 'https://www.gstatic.com/generate_204', probeIntervalSec: 10, probeTimeoutMs: 4000,
    connectTimeoutMs: 6000, failuresToDown: 2, successesToUp: 2, idleTimeoutSec: 300,
    proxyAuthRequired: false, proxyUsername: '', proxyAuthConfigured: false,
  };

  const state = {
    authenticated: false,
    username: '',
    version: '',
    view: 'overview',
    window: '15m',
    snapshot: null,
    live: true,
    timer: null,
    refreshing: false,
    health: 'online',
    settingsDirty: false,
    connSearch: '',
    connProtocol: 'all',
    connStatus: 'all',
    clientSearch: '',
    eventFilter: 'all',
  };

  class ApiError extends Error {
    constructor(message, status = 0, field = '') {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.field = field;
    }
  }

  async function api(path, options = {}) {
    const method = options.method || 'GET';
    const headers = { Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['X-Requested-With'] = 'RouteBeacon';
    let response;
    try {
      response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch {
      throw new ApiError('无法连接管理服务，请确认 RouteBeacon 正在运行、网络连接正常。', 0);
    }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok) {
      const message = data && typeof data.error === 'string' ? data.error : `请求失败（HTTP ${response.status}）`;
      if (response.status === 401 && !path.startsWith('/api/auth/')) endSession(true);
      throw new ApiError(message, response.status, data?.field || '');
    }
    return data;
  }

  function applyVersion(version) {
    const clean = String(version ?? '').trim().replace(/^v/i, '');
    if (!clean) return;
    state.version = clean;
    const label = `v${clean}`;
    for (const selector of ['#version-badge', '#login-version', '#version-label']) {
      const el = $(selector);
      if (el) el.textContent = label;
    }
    const badge = $('#version-badge');
    if (badge) badge.title = `当前运行版本：RouteBeacon ${label}`;
    const loginBadge = $('#login-version');
    if (loginBadge) loginBadge.title = `当前运行版本：RouteBeacon ${label}`;
    if (state.authenticated) {
      const meta = VIEW_META[state.view] || VIEW_META.overview;
      document.title = `${meta[0]} · RouteBeacon ${label}`;
    }
  }

  async function loadVersion() {
    try {
      const health = await api('/api/health');
      applyVersion(health?.version);
    } catch {
      // Version display is informational; login should still work if health is briefly unavailable.
    }
  }

  /* ---------------- Formatting ---------------- */
  function fmtBytes(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    const exp = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    const v = n / (1024 ** exp);
    const digits = exp === 0 ? 0 : v >= 100 ? 0 : v >= 10 ? 1 : 2;
    return `${v.toFixed(digits)} ${units[exp]}`;
  }
  function fmtRate(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0 B/s';
    return `${fmtBytes(n)}/s`;
  }
  function fmtMs(value) {
    const n = Number(value);
    if (value === null || value === undefined || !Number.isFinite(n)) return '—';
    if (n >= 1000) return `${(n / 1000).toFixed(2)} s`;
    return `${Math.max(0, Math.round(n))} ms`;
  }
  function fmtDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1000) return `${Math.round(n)} ms`;
    if (n < 60000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)} 秒`;
    if (n < 3600000) return `${Math.floor(n / 60000)} 分 ${Math.floor((n % 60000) / 1000)} 秒`;
    return `${Math.floor(n / 3600000)} 时 ${Math.floor((n % 3600000) / 60000)} 分`;
  }
  function toDate(ts) {
    if (ts === null || ts === undefined || ts === '') return null;
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  function fmtDateTime(ts) {
    const d = toDate(ts);
    if (!d) return '—';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  function fmtTime(ts) {
    const d = toDate(ts);
    if (!d) return '—';
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  function fmtAxisTime(ts, span) {
    const d = toDate(ts);
    if (!d) return '';
    if (span > 24 * 3600 * 1000) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function fmtAgo(ts) {
    const d = toDate(ts);
    if (!d) return '—';
    const now = Number.isFinite(state.snapshot?.now) ? state.snapshot.now : Date.now();
    const diff = Math.max(0, now - d.getTime());
    if (diff < 5000) return '刚刚';
    if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    return fmtTime(ts);
  }
  function hostPort(host, port) {
    const h = String(host ?? '');
    return h.includes(':') && !h.startsWith('[') ? `[${h}]:${port}` : `${h}:${port}`;
  }
  function normalizedHost(host) {
    return String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  }
  function isLoopbackHost(host) {
    return ['localhost', '127.0.0.1', '::1'].includes(normalizedHost(host));
  }
  function isWildcardHost(host) {
    return ['', '0.0.0.0', '::', '*'].includes(normalizedHost(host));
  }
  function sourceNameMap() {
    const map = new Map([['direct', '直连'], ['none', '无可用线路']]);
    for (const u of state.snapshot?.upstreams || []) map.set(u.id, u.name);
    return map;
  }
  function sourceColor(id, index = 0) {
    if (id === 'direct') return '#3ddc97';
    if (id === 'none') return '#ff647c';
    return PALETTE[index % PALETTE.length];
  }
  function statusInfo(status) {
    const map = {
      closed: ['已完成', 'status-ok'], failed: ['失败', 'status-bad'],
      active: ['活跃', 'status-warn'], connecting: ['连接中', 'status-warn'],
    };
    return map[status] || [status || '未知', 'status-idle'];
  }
  function eventMeta(type) {
    return EVENT_META[type] || ['其他事件', 'info'];
  }
  function routeBadgeClass(route, upstream) {
    if (route.sourceId === 'direct') return 'badge-direct';
    if (upstream) return upstream.type === 'socks5' ? 'badge-socks5' : 'badge-http';
    return '';
  }
  function loadFailureMessage(err) {
    return err?.message || '加载失败，请稍后重试';
  }

  /* ---------------- Live DOM patching ---------------- */
  // Background polls must never replace the whole view: doing so used to
  // restart the entry animation and drop focus/hover state every 3 seconds.
  function fragmentFromHtml(html) {
    const template = document.createElement('template');
    template.innerHTML = html.trim();
    return template.content;
  }
  function setMarkup(el, html) {
    if (el && el.innerHTML !== html) el.innerHTML = html;
  }
  function attributesDiffer(current, next) {
    if (current.attributes.length !== next.attributes.length) return true;
    for (const attr of next.attributes) {
      if (current.getAttribute(attr.name) !== attr.value) return true;
    }
    return false;
  }
  function copyAttributes(target, source) {
    for (const attr of Array.from(source.attributes)) {
      if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value);
    }
    for (const name of Array.from(target.getAttributeNames())) {
      if (!source.hasAttribute(name)) target.removeAttribute(name);
    }
  }
  function syncFormControls(current, next) {
    const currentControls = current.querySelectorAll('input, select, textarea');
    const nextControls = next.querySelectorAll('input, select, textarea');
    if (currentControls.length !== nextControls.length) return;
    currentControls.forEach((control, index) => {
      const source = nextControls[index];
      if (control.tagName !== source.tagName) return;
      if (control instanceof HTMLInputElement && source instanceof HTMLInputElement) {
        if (control.type === 'checkbox' || control.type === 'radio') {
          if (control.checked !== source.checked) control.checked = source.checked;
        } else if (control.type !== 'file' && control.value !== source.value) {
          control.value = source.value;
        }
      } else if (control instanceof HTMLSelectElement && source instanceof HTMLSelectElement) {
        if (control.value !== source.value) control.value = source.value;
      } else if (control instanceof HTMLTextAreaElement && source instanceof HTMLTextAreaElement) {
        if (control.value !== source.value) control.value = source.value;
      }
    });
  }
  function syncKeyedElement(current, next) {
    copyAttributes(current, next);
    if (current.innerHTML !== next.innerHTML) {
      current.replaceChildren(...next.childNodes);
    } else {
      syncFormControls(current, next);
    }
  }
  // Reuse existing children by their data-key so polling adds/updates rows and
  // cards in place without recreating unchanged nodes.
  function syncKeyedChildren(container, nextParent) {
    const nextChildren = Array.from(nextParent.children);
    const nextKeys = new Set(nextChildren.map((el) => el.getAttribute('data-key')).filter(Boolean));
    const reusable = new Map();
    for (const child of Array.from(container.children)) {
      const key = child.getAttribute('data-key');
      if (key && nextKeys.has(key) && !reusable.has(key)) {
        reusable.set(key, child);
      } else {
        child.remove();
      }
    }
    for (const node of Array.from(container.childNodes)) {
      if (node.nodeType !== Node.ELEMENT_NODE) node.remove();
    }
    const desired = nextChildren.map((nextChild) => {
      const key = nextChild.getAttribute('data-key');
      const existing = key ? reusable.get(key) : null;
      if (existing) {
        syncKeyedElement(existing, nextChild);
        return existing;
      }
      return document.importNode(nextChild, true);
    });
    desired.forEach((el, index) => {
      const at = container.children[index] || null;
      if (at !== el) container.insertBefore(el, at);
    });
    while (container.children.length > desired.length) container.lastElementChild.remove();
  }

  /* ---------------- Toasts & modal ---------------- */
  function toast(message, type = 'info', timeout = 3800) {
    const root = $('#toast-root');
    if (!root) return;
    const icon = { success: 'check', error: 'alert', warning: 'alert', info: 'info' }[type] || 'info';
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.innerHTML = `${ICON(icon)}<span>${esc(message)}</span>`;
    root.appendChild(el);
    while (root.children.length > 4) root.firstElementChild.remove();
    window.setTimeout(() => {
      el.classList.add('leaving');
      window.setTimeout(() => el.remove(), 190);
    }, timeout);
  }

  function openModal({ title, subtitle = '', body = '', footer = '', wide = false }) {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal${wide ? ' modal-wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-head">
            <div><h2 id="modal-title">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div>
            <button type="button" class="modal-close" data-action="modal-close" aria-label="关闭">${ICON('x')}</button>
          </div>
          <div class="modal-body">${body}</div>
          ${footer ? `<div class="modal-foot">${footer}</div>` : ''}
        </div>
      </div>`;
    document.body.classList.add('modal-open');
    window.requestAnimationFrame(() => {
      const first = root.querySelector('input:not([type="hidden"]):not([disabled]), select, textarea, button');
      if (first) first.focus();
    });
  }
  function closeModal() {
    $('#modal-root').innerHTML = '';
    document.body.classList.remove('modal-open');
  }
  function modalIsOpen() {
    return Boolean($('#modal-root').firstElementChild);
  }
  function showFormError(id, message) {
    const el = $(id);
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }
  function emptyState(icon, title, desc, small = false, extra = '') {
    return `<div class="empty${small ? ' small' : ''}">
      <span class="empty-icon">${ICON(icon)}</span>
      <strong>${esc(title)}</strong>
      ${desc ? `<p>${esc(desc)}</p>` : ''}
      ${extra}
    </div>`;
  }

  /* ---------------- Authentication & lifecycle ---------------- */
  function showLogin(message = '') {
    clearPolling();
    closeModal();
    closeSidebar();
    state.authenticated = false;
    state.snapshot = null;
    state.health = 'online';
    state.refreshing = false;
    $('#boot-screen').hidden = true;
    $('#app').hidden = true;
    $('#login-view').hidden = false;
    showFormError('#login-error', message);
    const usernameInput = $('#login-username');
    if (!usernameInput.value) usernameInput.value = state.username || 'admin';
    const passwordInput = $('#login-password');
    passwordInput.value = '';
    $('#login-submit').disabled = false;
    $('#login-submit').innerHTML = `${ICON('lock')}<span>登录控制台</span>`;
    usernameInput.focus();
  }

  function endSession(expired = false) {
    clearPolling();
    state.authenticated = false;
    state.snapshot = null;
    closeModal();
    closeSidebar();
    $('#boot-screen').hidden = true;
    $('#app').hidden = true;
    $('#login-view').hidden = false;
    $('#login-username').value = state.username || 'admin';
    $('#login-password').value = '';
    $('#login-submit').disabled = false;
    $('#login-submit').innerHTML = `${ICON('lock')}<span>登录控制台</span>`;
    showFormError('#login-error', expired ? '登录已过期，请重新登录。' : '');
    $('#login-password').focus();
  }

  function clearPolling() {
    if (state.timer) {
      window.clearInterval(state.timer);
      state.timer = null;
    }
  }
  function startPolling() {
    clearPolling();
    state.timer = window.setInterval(() => {
      if (!state.authenticated || !state.live || document.hidden) return;
      refreshSnapshot(false);
    }, 3000);
  }

  function showApp() {
    $('#boot-screen').hidden = true;
    $('#login-view').hidden = true;
    $('#app').hidden = false;
    const username = state.username || 'admin';
    $('#user-name').textContent = username;
    $('#user-avatar').textContent = username.slice(0, 1).toUpperCase();
  }

  async function handleLogin(event) {
    event.preventDefault();
    const username = $('#login-username').value.trim();
    const password = $('#login-password').value;
    if (!username || !password) {
      showFormError('#login-error', '请输入用户名和密码。');
      return;
    }
    const btn = $('#login-submit');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>正在登录…</span>';
    showFormError('#login-error', '');
    try {
      const data = await api('/api/auth/login', { method: 'POST', body: { username, password } });
      state.authenticated = true;
      state.username = data.username || username;
      state.view = parseViewFromHash();
      state.health = 'online';
      $('#login-password').value = '';
      showApp();
      updateLiveChip();
      updateNav();
      renderView();
      await refreshSnapshot(false);
      if (state.authenticated) startPolling();
    } catch (err) {
      showFormError('#login-error', err.message || '登录失败，请重试。');
      btn.disabled = false;
      btn.innerHTML = `${ICON('lock')}<span>登录控制台</span>`;
      $('#login-password').focus();
      $('#login-password').select();
    }
  }

  async function handleLogout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* Session is local either way. */ }
    endSession(false);
  }

  function parseViewFromHash() {
    const view = window.location.hash.replace(/^#\/?/, '').split('?')[0];
    return VIEWS.includes(view) ? view : 'overview';
  }

  /* ---------------- Snapshot polling ---------------- */
  async function refreshSnapshot(manual = false) {
    if (!state.authenticated) return;
    if (state.refreshing) return;
    state.refreshing = true;
    const refreshBtn = $('#refresh-btn');
    if (manual && refreshBtn) refreshBtn.classList.add('is-spinning');
    try {
      const data = await api(`/api/snapshot?window=${encodeURIComponent(state.window)}`);
      if (!state.authenticated) return;
      state.snapshot = data;
      state.health = 'online';
      applyVersion(data.info?.version);
      updateLiveChip();
      updateSidebar();
      maybeRenderView();
      if (manual) toast('数据已刷新', 'success', 1800);
    } catch (err) {
      if (err.status === 401) return;
      state.health = 'offline';
      updateLiveChip();
      updateSidebar();
      if (manual) toast(err.message || '刷新失败，请检查服务状态。', 'error');
      if (!state.snapshot) {
        renderView();
      } else {
        maybeRenderView();
      }
    } finally {
      state.refreshing = false;
      if (refreshBtn) refreshBtn.classList.remove('is-spinning');
    }
  }

  function maybeRenderView() {
    if (!state.authenticated || document.hidden || modalIsOpen()) return;
    if (state.view === 'settings') return;
    updateLiveView();
  }

  function updateLiveChip() {
    const chip = $('#live-toggle');
    const label = $('#live-label');
    if (!chip || !label) return;
    chip.classList.remove('paused', 'offline');
    if (state.health === 'offline') {
      chip.classList.add('offline');
      label.textContent = '连接中断';
      chip.title = '无法连接管理服务，正在等待恢复';
    } else if (!state.live) {
      chip.classList.add('paused');
      label.textContent = '已暂停';
      chip.title = '自动刷新已暂停，点击恢复';
    } else {
      label.textContent = '实时更新';
      chip.title = '自动刷新中（每 3 秒），点击暂停';
    }
  }

  function updateSidebar() {
    const s = state.snapshot;
    const line = $('#sidebar-route-line');
    applyVersion(s?.info?.version);
    if (!line) return;
    if (state.health === 'offline') {
      line.textContent = '管理服务连接中断，等待恢复…';
    } else if (s?.route) {
      const modeLabel = s.route.mode === 'auto' ? STRATEGY_LABELS[s.route.strategy] || '自动' : '手动指定';
      line.textContent = `当前出口：${s.route.name || '无可用线路'} · ${modeLabel}`;
    }
  }

  /* ---------------- Navigation ---------------- */
  function updateNav() {
    for (const btn of $$('#nav-list .nav-item')) {
      const active = btn.dataset.view === state.view;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
    }
    const count = $('#nav-upstream-count');
    if (count) count.textContent = String(state.snapshot?.upstreams?.length ?? 0);
    const meta = VIEW_META[state.view] || VIEW_META.overview;
    $('#page-title').textContent = meta[0];
    $('#page-subtitle').textContent = meta[1];
    document.title = `${meta[0]} · RouteBeacon${state.version ? ` v${state.version}` : ''}`;
  }

  function setView(view, options = {}) {
    const target = VIEWS.includes(view) ? view : 'overview';
    if (state.view === 'settings' && target !== 'settings') state.settingsDirty = false;
    state.view = target;
    if (options.updateHash !== false && window.location.hash !== `#${target}`) {
      try { window.history.replaceState(null, '', `#${target}`); } catch { /* ignore */ }
    }
    updateNav();
    closeSidebar();
    renderView();
    const main = $('#view');
    if (main && options.focus !== false) main.focus({ preventScroll: true });
  }

  function openSidebar() {
    $('#sidebar').classList.add('open');
    $('#sidebar-backdrop').classList.add('open');
  }
  function closeSidebar() {
    $('#sidebar').classList.remove('open');
    $('#sidebar-backdrop').classList.remove('open');
  }

  /* ---------------- Chart ---------------- */
  function buildLatencyChart(metrics) {
    const sources = Array.isArray(metrics?.sources) ? metrics.sources : [];
    const from = Number(metrics?.from) || 0;
    const to = Math.max(from + 1, Number(metrics?.to) || from + 1);
    const span = Math.max(1, to - from);
    const W = 760, H = 248;
    const pad = { l: 40, r: 16, t: 14, b: 28 };
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;
    const series = sources.map((src, index) => {
      const points = (Array.isArray(src.points) ? src.points : [])
        .filter((p) => Number.isFinite(Number(p.successRate)) && Number(p.t) >= 0)
        .slice().sort((a, b) => Number(a.t) - Number(b.t));
      const finite = points.filter((p) => Number.isFinite(Number(p.successRate)));
      const latest = finite.length ? Number(finite[finite.length - 1].successRate) : null;
      return { src, color: sourceColor(src.sourceId, index), points, latest };
    });
    const hasData = series.some((line) => line.points.length > 0);
    const windowLabel = WINDOWS.find(([key]) => key === state.window)?.[1] || state.window;
    let markup = '';

    if (hasData) {
      const xOf = (t) => pad.l + clamp((Number(t) - from) / span, 0, 1) * plotW;
      const yOf = (rate) => pad.t + (1 - clamp(Number(rate), 0, 100) / 100) * plotH;
      const parts = [`<svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="各线路最近${esc(windowLabel)}可用率趋势">`];
      for (const tick of [0, 25, 50, 75, 100]) {
        const y = pad.t + (1 - tick / 100) * plotH;
        parts.push(`<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}" class="chart-grid"/>`);
        parts.push(`<text x="${pad.l - 9}" y="${y.toFixed(1)}" dy="0.33em" text-anchor="end" class="chart-axis-text">${tick}%</text>`);
      }
      for (let i = 0; i < 4; i += 1) {
        const t = from + span * (i / 3);
        const x = pad.l + plotW * (i / 3);
        const anchor = i === 0 ? 'start' : i === 3 ? 'end' : 'middle';
        parts.push(`<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" class="chart-axis-text">${esc(fmtAxisTime(t, span))}</text>`);
      }
      for (const line of series) {
        if (!line.points.length) continue;
        const runs = [];
        let run = [];
        for (const p of line.points) {
          const x = xOf(p.t), y = yOf(p.successRate);
          if (Number.isFinite(x) && Number.isFinite(y)) {
            run.push({ x, y, p });
          } else if (run.length) {
            runs.push(run); run = [];
          }
        }
        if (run.length) runs.push(run);
        for (const points of runs) {
          if (points.length > 1) {
            const coords = points.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
            parts.push(`<polyline class="chart-line" points="${coords}" style="stroke:${line.color}" vector-effect="non-scaling-stroke"/>`);
          }
          if (points.length <= 16) {
            for (const pt of points) {
              const tip = `${line.src.name || '线路'} · ${fmtTime(pt.p.t)} · 可用率 ${Number(pt.p.successRate).toFixed(1)}%`;
              parts.push(`<circle class="chart-dot" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${points.length === 1 ? 4 : 2.6}" style="fill:${line.color}"><title>${esc(tip)}</title></circle>`);
            }
          }
        }
      }
      parts.push('</svg>');
      markup = `<div class="chart-wrap">${parts.join('')}</div>`;
    } else {
      markup = `<div class="chart-wrap"><div class="chart-empty">${ICON('activity')}<span>当前时间范围内还没有探测样本</span></div></div>`;
    }

    const legend = series.map((line) => {
      const label = line.latest === null ? '暂无样本' : `可用率 ${Math.round(line.latest)}%`;
      return `<span class="legend-item"><span class="legend-swatch" style="background:${line.color}"></span><span>${esc(line.src.name || '线路')}</span><em>${esc(label)}</em></span>`;
    }).join('');
    return `${markup}${legend ? `<div class="chart-legend">${legend}</div>` : ''}`;
  }

  /* ---------------- Views ---------------- */
  function renderLoadingCard(title) {
    return `<div class="card">${emptyState(state.health === 'offline' ? 'alert' : 'radio', title, state.health === 'offline' ? '无法连接管理服务，请检查服务是否正在运行，然后点击刷新重试。' : '正在读取 RouteBeacon 状态，请稍候…', false, state.health === 'offline' ? `<button type="button" class="btn btn-primary" data-action="refresh-now">${ICON('refresh')}<span>重新加载</span></button>` : '')}</div>`;
  }

  function renderView({ animate = true } = {}) {
    const root = $('#view');
    if (!root) return;
    if (!state.authenticated) return;
    const s = state.snapshot;
    const stageAttr = (ready) => `id="view-stage"${animate ? ' class="view-enter"' : ''} data-view="${state.view}" data-ready="${ready ? '1' : '0'}"`;
    if (!s) {
      root.innerHTML = `<div ${stageAttr(false)}>${renderLoadingCard(state.health === 'offline' ? '无法连接管理服务' : '正在加载控制台')}</div>`;
      updateSidebar();
      return;
    }
    let html = '';
    let ready = false;
    try {
      switch (state.view) {
        case 'upstreams': html = renderUpstreams(s); break;
        case 'connections': html = renderConnections(s); break;
        case 'clients': html = renderClients(s); break;
        case 'events': html = renderEvents(s); break;
        case 'settings': html = renderSettings(s); break;
        default: html = renderOverview(s);
      }
      ready = true;
    } catch (err) {
      console.error('RouteBeacon render error', err);
      html = `<div class="card">${emptyState('alert', '页面渲染出现异常', '请刷新页面重试；若问题持续存在，请查看浏览器控制台。', false, `<button type="button" class="btn btn-primary" data-action="refresh-now">${ICON('refresh')}<span>刷新数据</span></button>`)}</div>`;
    }
    root.innerHTML = `<div ${stageAttr(ready)}>${html}</div>`;
    if (state.view === 'connections') renderConnectionsRows();
    if (state.view === 'clients') renderClientsRows();
    if (state.view === 'events') renderEventRows();
    updateNav();
  }

  function patchOverviewStage(stage) {
    const next = fragmentFromHtml(renderOverview(state.snapshot));
    const regions = next.querySelectorAll('[data-live]');
    if (!regions.length) return false;
    for (const region of regions) {
      const current = stage.querySelector(`[data-live="${region.dataset.live}"]`);
      if (!current) return false;
      if (attributesDiffer(current, region)) copyAttributes(current, region);
      if (current.innerHTML !== region.innerHTML) {
        current.replaceChildren(...region.childNodes);
      } else {
        syncFormControls(current, region);
      }
    }
    return true;
  }

  function patchUpstreamsStage(stage) {
    const next = fragmentFromHtml(renderUpstreams(state.snapshot));
    const currentLive = stage.querySelector('#upstreams-live');
    const nextLive = next.querySelector('#upstreams-live');
    if (!currentLive || !nextLive) return false;
    const currentGrid = currentLive.firstElementChild?.classList.contains('upstream-grid') ? currentLive.firstElementChild : null;
    const nextGrid = nextLive.firstElementChild?.classList.contains('upstream-grid') ? nextLive.firstElementChild : null;
    if (currentGrid && nextGrid) {
      copyAttributes(currentGrid, nextGrid);
      syncKeyedChildren(currentGrid, nextGrid);
    } else if (currentLive.innerHTML !== nextLive.innerHTML) {
      currentLive.replaceChildren(...nextLive.childNodes);
    }
    return true;
  }

  // Apply a poll result to the already-rendered view in place. The outer
  // #view-stage (and its entry animation state) is intentionally left alone.
  function updateLiveView() {
    const stage = $('#view-stage');
    if (!stage || stage.dataset.view !== state.view || stage.dataset.ready !== '1' || !state.snapshot) {
      renderView({ animate: false });
      return;
    }
    switch (state.view) {
      case 'overview':
        if (!patchOverviewStage(stage)) renderView({ animate: false });
        break;
      case 'upstreams':
        if (!patchUpstreamsStage(stage)) renderView({ animate: false });
        break;
      case 'connections': renderConnectionsRows(); break;
      case 'clients': renderClientsRows(); break;
      case 'events': renderEventRows(); break;
      default: break;
    }
  }

  function renderOverview(s) {
    const route = s.route || { sourceId: 'none', name: '无可用线路', reason: '等待后台探测结果', mode: 'auto', strategy: 'priority', directFallback: true };
    const upstreams = s.upstreams || [];
    const healthMap = s.health || {};
    const live = s.live || [];
    const info = s.info || { bindings: {}, lanAddresses: [] };
    const settings = { ...CLIENT_DEFAULTS, ...(s.settings || {}) };
    const traffic = s.traffic || {};
    const activeUpstream = upstreams.find((u) => u.id === route.sourceId);
    const isDown = route.sourceId === 'none';
    const routeTypeLabel = TYPE_LABELS[route.sourceId === 'direct' ? 'direct' : activeUpstream?.type || route.sourceId] || '出口线路';
    const nodeText = route.sourceId === 'direct' ? '本机直连出口' : activeUpstream ? hostPort(activeUpstream.host, activeUpstream.port) : '无可用节点';
    const badgeClass = routeBadgeClass(route, activeUpstream);
    const enabledUpstreams = upstreams.filter((u) => u.enabled);
    const healthyUpstreams = enabledUpstreams.filter((u) => healthMap[u.id]?.healthy);
    const latencyCandidates = healthyUpstreams.filter((u) => Number.isFinite(healthMap[u.id]?.lastLatencyMs));
    const fastest = latencyCandidates.slice().sort((a, b) => healthMap[a.id].lastLatencyMs - healthMap[b.id].lastLatencyMs)[0];
    const trafficEntries = Object.values(traffic);
    const totalUp = trafficEntries.reduce((sum, row) => sum + (Number(row?.bytesUp) || 0), 0);
    const totalDown = trafficEntries.reduce((sum, row) => sum + (Number(row?.bytesDown) || 0), 0);
    const totalTraffic = totalUp + totalDown;
    const totalConnections = trafficEntries.reduce((sum, row) => sum + (Number(row?.connections) || 0), 0);

    const nameMap = sourceNameMap();
    const hero = `
      <section class="hero-card${isDown ? ' is-down' : ''}" data-live="hero">
        <div class="hero-top">
          <div>
            <div class="hero-label"><span class="live-dot"></span>当前出口线路</div>
            <div class="hero-route">
              <h2 class="hero-name">${esc(route.name || '无可用线路')}</h2>
              <span class="badge ${badgeClass}">${esc(routeTypeLabel)}</span>
            </div>
            <p class="hero-reason">${ICON('route')}<span>${esc(route.reason || '等待选路结果')}</span></p>
          </div>
          <div class="hero-beacon" aria-hidden="true"><span class="b-ring r1"></span><span class="b-ring r2"></span><span class="beacon-core">${ICON(isDown ? 'alert' : 'radio')}</span></div>
        </div>
        <div class="hero-foot">
          <span class="mode-tag">${ICON(route.mode === 'auto' ? 'zap' : 'shield')}${route.mode === 'auto' ? '自动选路' : '手动指定'}</span>
          <span class="mode-tag">${ICON('route')}${esc(STRATEGY_LABELS[route.strategy] || route.strategy || '按优先级')}</span>
          <span class="mode-tag">${ICON('shield')}${route.directFallback ? '直连兜底已开启' : '直连兜底已关闭'}</span>
        </div>
        <div class="hero-meta">
          <div class="hero-meta-item"><small>线路类型</small><strong>${esc(routeTypeLabel)}</strong></div>
          <div class="hero-meta-item"><small>节点</small><strong class="mono">${esc(nodeText)}</strong></div>
          <div class="hero-meta-item"><small>生效范围</small><strong>${esc(route.appliedTo || '新建立的连接')}</strong></div>
          <div class="hero-meta-item"><small>最近变更</small><strong title="${esc(fmtDateTime(route.changedAt))}">${esc(fmtTime(route.changedAt))}</strong></div>
        </div>
      </section>`;

    const stats = `
      <div class="stats-grid" data-live="stats">
        <div class="card stat-card">
          <span class="stat-icon">${ICON('activity')}</span>
          <div class="stat-body"><small>当前活跃连接</small><div class="stat-value">${live.length}<small>条</small></div><div class="stat-note">累计已记录 ${totalConnections} 条连接</div></div>
        </div>
        <div class="card stat-card">
          <span class="stat-icon green">${ICON('server')}</span>
          <div class="stat-body"><small>代理源状态</small><div class="stat-value">${healthyUpstreams.length}<small>/ ${enabledUpstreams.length} 正常</small></div><div class="stat-note">已配置 ${upstreams.length} 条，启用 ${enabledUpstreams.length} 条</div></div>
        </div>
        <div class="card stat-card">
          <span class="stat-icon amber">${ICON('zap')}</span>
          <div class="stat-body"><small>健康线路最低延迟</small><div class="stat-value">${fastest ? `${Math.round(healthMap[fastest.id].lastLatencyMs)}<small>ms</small>` : '—'}</div><div class="stat-note">${fastest ? esc(fastest.name) : '暂无可用延迟样本'}</div></div>
        </div>
        <div class="card stat-card">
          <span class="stat-icon violet">${ICON('cloud')}</span>
          <div class="stat-body"><small>累计代理流量</small><div class="stat-value">${esc(fmtBytes(totalTraffic))}</div><div class="stat-note">↑ ${esc(fmtBytes(totalUp))} · ↓ ${esc(fmtBytes(totalDown))}</div></div>
        </div>
      </div>`;

    const windowTabs = `<div class="window-tabs" role="group" aria-label="统计时间范围">${WINDOWS.map(([key, label]) => `<button type="button" class="window-tab${state.window === key ? ' active' : ''}" data-action="set-window" data-window="${key}">${label}</button>`).join('')}</div>`;
    const chartCard = `
      <div class="card" data-live="chart">
        <div class="card-head">
          <div><h3 class="card-title">${ICON('activity')}线路可用率趋势</h3><p class="card-sub">按探测样本聚合，最多展示最近 24 小时的运行表现</p></div>
          <div class="card-tools">${windowTabs}</div>
        </div>
        ${buildLatencyChart(s.metrics || {})}
      </div>`;

    const trafficKeys = Array.from(new Set(['direct', ...upstreams.map((u) => u.id), ...Object.keys(traffic)]));
    const maxTraffic = Math.max(1, ...trafficKeys.map((id) => (Number(traffic[id]?.bytesUp) || 0) + (Number(traffic[id]?.bytesDown) || 0)));
    const trafficRows = trafficKeys.map((id, index) => {
      const row = traffic[id] || {};
      const up = Number(row.bytesUp) || 0, down = Number(row.bytesDown) || 0;
      const total = up + down;
      const pct = clamp((total / maxTraffic) * 100, 0, 100);
      const name = nameMap.get(id) || id;
      const color = sourceColor(id, index);
      return `<div class="bar-item">
        <div class="bar-head"><span class="bar-name"><span class="bar-dot" style="background:${color}"></span><span>${esc(name)}</span></span><strong>${esc(fmtBytes(total))}</strong></div>
        <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%;background:${color}"></div></div>
        <div class="hint">连接 ${Number(row.connections) || 0} 次 · ↑ ${esc(fmtBytes(up))} · ↓ ${esc(fmtBytes(down))}</div>
      </div>`;
    }).join('');
    const trafficCard = `
      <div class="card" data-live="traffic">
        <div class="card-head compact"><div><h3 class="card-title">${ICON('cloud')}流量分布</h3><p class="card-sub">按出口线路汇总的累计流量</p></div></div>
        ${totalTraffic > 0 ? `<div class="bar-list">${trafficRows}</div>` : emptyState('cloud', '还没有代理流量', '客户端开始通过入口传输数据后，这里会按线路展示流量分布。', true)}
      </div>`;

    const recentEvents = (s.events || []).slice(0, 7);
    const eventsCard = `
      <div class="card" data-live="events">
        <div class="card-head compact">
          <div><h3 class="card-title">${ICON('list')}最近事件</h3><p class="card-sub">路由切换、配置修改与认证动态</p></div>
          <button type="button" class="link-btn" data-action="navigate" data-view="events">全部事件${ICON('chevron')}</button>
        </div>
        ${recentEvents.length ? `<div class="event-list">${recentEvents.map(renderEventItem).join('')}</div>` : emptyState('list', '暂无事件', '路由切换、上游故障与配置变更会记录在这里。', true)}
      </div>`;

    const pageHost = window.location.hostname;
    const pageHostUsable = !isLoopbackHost(pageHost);
    const bindings = info.bindings || {};
    const describeEndpoint = (bindHost, port) => {
      const portLabel = port ?? '—';
      const wildcard = isWildcardHost(bindHost);
      if (!wildcard) {
        return { addr: hostPort(bindHost, portLabel), copyAddr: hostPort(bindHost, portLabel), localOnly: isLoopbackHost(bindHost), wildcard };
      }
      if (!info.containerized && !pageHostUsable && info.lanAddresses?.[0]) {
        const addr = hostPort(info.lanAddresses[0], portLabel);
        return { addr, copyAddr: addr, localOnly: false, wildcard };
      }
      if (pageHostUsable) {
        const addr = hostPort(pageHost, portLabel);
        return { addr, copyAddr: addr, localOnly: false, wildcard };
      }
      if (info.containerized) {
        return { addr: `NAS 局域网 IP:${portLabel}`, copyAddr: null, localOnly: false, wildcard };
      }
      const addr = hostPort('127.0.0.1', portLabel);
      return { addr, copyAddr: addr, localOnly: true, wildcard };
    };
    const httpEndpoint = describeEndpoint(bindings.httpHost, bindings.httpPort);
    const socksEndpoint = describeEndpoint(bindings.socksHost, bindings.socksPort);
    const httpAddr = httpEndpoint.addr;
    const socksAddr = socksEndpoint.addr;
    const endpointChips = [];
    if (!info.containerized) {
      for (const ip of info.lanAddresses || []) {
        if (httpEndpoint.wildcard) endpointChips.push(`<span class="badge">${ICON('globe')}HTTP ${esc(hostPort(ip, bindings.httpPort))}</span>`);
        if (socksEndpoint.wildcard) endpointChips.push(`<span class="badge badge-socks5">SOCKS5 ${esc(hostPort(ip, bindings.socksPort))}</span>`);
      }
    }
    const lanChips = endpointChips.join('');
    const copyButton = (addr, label, iconName) => addr
      ? `<button type="button" class="copy-btn" data-action="copy" data-copy="${esc(addr)}" title="复制 ${label}地址" aria-label="复制 ${label}地址">${ICON('copy')}</button>`
      : `<button type="button" class="copy-btn" disabled title="请使用 NAS 的局域网 IP 和映射端口连接" aria-label="${label}地址需使用 NAS 的局域网 IP">${ICON(iconName)}</button>`;
    const endpointWarnings = [];
    const loopbackNote = (label, variable) => `当前 ${label}仅监听本机回环地址，其他设备无法连接。如需局域网共享，请把 ${variable} 设为 0.0.0.0 并在部署时映射端口。`;
    if (httpEndpoint.localOnly && socksEndpoint.localOnly) {
      endpointWarnings.push('当前 HTTP 与 SOCKS5 代理都只监听本机回环地址，局域网设备无法连接。如需共享，请把 HTTP_PROXY_HOST、SOCKS5_HOST 设为 0.0.0.0 并在部署时映射端口。');
    } else {
      if (httpEndpoint.localOnly) endpointWarnings.push(loopbackNote('HTTP 代理', 'HTTP_PROXY_HOST'));
      if (socksEndpoint.localOnly) endpointWarnings.push(loopbackNote('SOCKS5 代理', 'SOCKS5_HOST'));
    }
    if (info.containerized) {
      endpointWarnings.push(pageHostUsable || (!httpEndpoint.wildcard && !socksEndpoint.wildcard)
        ? '当前运行在容器中：局域网设备请使用 NAS 的 IP 与映射端口访问代理，容器内网地址不对外生效。'
        : '当前运行在容器中，无法从容器内推断 NAS 的局域网地址。请用 NAS 的局域网 IP 打开控制台，页面会自动填入推荐入口；或直接用 NAS 的 IP 加映射端口连接。');
    }
    const endpointWarningNotes = endpointWarnings.map((text) => `<div class="endpoint-note">${ICON('info')}<span>${esc(text)}</span></div>`).join('');
    const authNote = settings.proxyAuthRequired
      ? `<div class="endpoint-note">${ICON('lock')}<span>代理入口已启用用户名密码认证，请向管理员索取代理凭据。</span></div>`
      : `<div class="endpoint-note">${ICON('info')}<span>代理入口当前未启用认证，仅建议在可信局域网内使用。</span></div>`;
    const endpointCard = `
      <div class="card" data-live="endpoint">
        <div class="card-head compact"><div><h3 class="card-title">${ICON('link')}代理接入点</h3><p class="card-sub">同时提供 HTTP 与 SOCKS5 代理协议</p></div></div>
        <div class="endpoint-list">
          <div class="endpoint-row">
            <span class="endpoint-icon">${ICON('globe')}</span>
            <div class="endpoint-info"><small>HTTP 代理${httpEndpoint.localOnly ? ' · 仅本机' : ''}</small><span class="endpoint-value" title="${esc(httpAddr)}">${esc(httpAddr)}</span></div>
            ${copyButton(httpEndpoint.copyAddr, 'HTTP 代理', 'globe')}
          </div>
          <div class="endpoint-row">
            <span class="endpoint-icon socks">${ICON('radio')}</span>
            <div class="endpoint-info"><small>SOCKS5 代理${socksEndpoint.localOnly ? ' · 仅本机' : ''}</small><span class="endpoint-value" title="${esc(socksAddr)}">${esc(socksAddr)}</span></div>
            ${copyButton(socksEndpoint.copyAddr, 'SOCKS5 代理', 'radio')}
          </div>
          <div class="endpoint-row">
            <span class="endpoint-icon admin">${ICON('shield')}</span>
            <div class="endpoint-info"><small>管理控制台</small><span class="endpoint-value" title="${esc(window.location.origin)}">${esc(window.location.host)}</span></div>
          </div>
        </div>
        ${lanChips ? `<div class="lan-chips">${lanChips}</div>` : ''}
        ${endpointWarningNotes}
        ${authNote}
      </div>`;

    const healthRows = upstreams.map((u) => {
      const h = healthMap[u.id] || {};
      let dotClass = '', statusClass = 'status-warn', statusText = '待检测';
      if (!u.enabled) { dotClass = ''; statusClass = 'status-idle'; statusText = '已停用'; }
      else if (h.healthy === true) { dotClass = ''; statusClass = 'status-ok'; statusText = '正常'; }
      else if (h.healthy === false) { dotClass = 'bad'; statusClass = 'status-bad'; statusText = '异常'; }
      const latClass = Number.isFinite(h.lastLatencyMs) ? (h.healthy === false ? 'bad' : '') : 'none';
      const detail = !u.enabled ? '已从自动选路中排除' : h.healthy === false && h.lastError ? h.lastError : (h.lastProbeAt ? `最近探测 ${fmtAgo(h.lastProbeAt)}` : '等待首次健康探测');
      return `<div class="health-row">
        <span class="health-dot${dotClass ? ` ${dotClass}` : ''}"></span>
        <div class="health-main"><div class="health-name"><span class="badge ${u.type === 'socks5' ? 'badge-socks5' : 'badge-http'}">${u.type === 'socks5' ? 'SOCKS5' : 'HTTP'}</span><span class="name-text">${esc(u.name)}</span></div><div class="health-detail${h.healthy === false && h.lastError ? ' error' : ''}" title="${esc(detail)}">${esc(detail)}</div></div>
        <div class="health-meta"><span class="health-latency ${latClass}"><strong>${Number.isFinite(h.lastLatencyMs) ? Math.round(h.lastLatencyMs) : '—'}</strong>${Number.isFinite(h.lastLatencyMs) ? ' ms' : ''}</span><span class="status-pill ${statusClass}"><span class="dot"></span>${statusText}</span><button type="button" class="mini-icon-btn" data-action="test-upstream" data-id="${esc(u.id)}" title="立即探测 ${esc(u.name)}" aria-label="立即探测 ${esc(u.name)}">${ICON('play')}</button></div>
      </div>`;
    }).join('');
    const healthCard = `
      <div class="card" data-live="health">
        <div class="card-head compact">
          <div><h3 class="card-title">${ICON('shield')}线路健康</h3><p class="card-sub">后台持续探测，决定自动选路结果</p></div>
          <button type="button" class="link-btn" data-action="navigate" data-view="upstreams">管理线路${ICON('chevron')}</button>
        </div>
        ${upstreams.length ? `<div class="health-list">${healthRows}</div>` : emptyState('server', '尚未配置代理源', '添加一个上游代理后，RouteBeacon 会立即开始健康探测。', true, `<button type="button" class="btn btn-soft btn-sm" data-action="navigate" data-view="upstreams">${ICON('plus')}<span>去添加</span></button>`)}
      </div>`;

    const manualOptions = [`<option value="direct"${settings.manualSourceId === 'direct' ? ' selected' : ''}>直连出口</option>`]
      .concat(upstreams.filter((u) => u.enabled || u.id === settings.manualSourceId).map((u) => `<option value="${esc(u.id)}"${settings.manualSourceId === u.id ? ' selected' : ''}>${esc(u.name)}${u.enabled ? '' : '（已停用）'}</option>`))
      .join('');
    const routingCard = `
      <div class="card" data-live="routing">
        <div class="card-head compact"><div><h3 class="card-title">${ICON('route')}路由控制</h3><p class="card-sub">修改只影响新建立的连接，已有连接保持原线路</p></div></div>
        <div class="route-controls">
          <div class="mode-switch" role="group" aria-label="路由模式">
            <button type="button" class="mode-btn${settings.mode === 'auto' ? ' active' : ''}" data-action="set-mode" data-mode="auto">${ICON('zap')}自动选路</button>
            <button type="button" class="mode-btn${settings.mode === 'manual' ? ' active' : ''}" data-action="set-mode" data-mode="manual">${ICON('shield')}手动指定</button>
          </div>
          <div class="route-knob-row">
            <div class="rk-label">手动出口<small>选择“手动指定”时生效</small></div>
            <select id="route-manual-source" class="filter-select" aria-label="手动出口" ${settings.mode === 'auto' ? 'disabled' : ''}>${manualOptions}</select>
          </div>
          <div class="route-knob-row">
            <div class="rk-label">自动选路策略<small>优先顺序或在健康线路中取最低延迟</small></div>
            <select id="route-strategy" class="filter-select" aria-label="自动选路策略" ${settings.mode === 'manual' ? 'disabled' : ''}>
              <option value="priority"${settings.strategy === 'priority' ? ' selected' : ''}>按优先级</option>
              <option value="lowest_latency"${settings.strategy === 'lowest_latency' ? ' selected' : ''}>按最低延迟</option>
            </select>
          </div>
          <div class="route-knob-row">
            <div class="rk-label">直连兜底<small>所有上游不可用时允许直连出口</small></div>
            <label class="switch" title="直连兜底"><input id="route-direct-fallback" type="checkbox" aria-label="直连兜底" ${settings.directFallback ? 'checked' : ''}><span class="track"></span></label>
          </div>
        </div>
      </div>`;

    return `
      <div class="overview-grid">
        <div class="stack">
          ${hero}
          ${stats}
          ${chartCard}
          <div class="grid-2">
            ${trafficCard}
            ${eventsCard}
          </div>
        </div>
        <div class="side-col stack">
          ${endpointCard}
          ${healthCard}
          ${routingCard}
        </div>
      </div>`;
  }

  function renderUpstreams(s) {
    const upstreams = (s.upstreams || []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const healthMap = s.health || {};
    const route = s.route || {};
    const head = `
      <div class="section-title-row">
        <div><h2>代理源</h2><p>自动模式按优先级从上到下探测；故障连续达到阈值后会被摘除，恢复后重新参与选路。</p></div>
        <button type="button" class="btn btn-primary" data-action="add-upstream">${ICON('plus')}<span>添加代理源</span></button>
      </div>
      <div class="upstream-rank-note">${ICON('info')}<span>排序越靠前优先级越高。修改优先级、启用状态或节点参数会触发一次新的健康探测；已经建立的连接不会切到别的线路。</span></div>`;
    if (!upstreams.length) {
      return `${head}<div id="upstreams-live"><div class="card">${emptyState('server', '还没有代理源', '添加 HTTP 或 SOCKS5 上游代理，RouteBeacon 会立即检测它是否可用。', false, `<button type="button" class="btn btn-primary" data-action="add-upstream">${ICON('plus')}<span>添加第一个代理源</span></button>`)}</div></div>`;
    }
    const cards = upstreams.map((u, index) => {
      const h = healthMap[u.id] || {};
      let status = ['status-warn', '待检测'];
      if (!u.enabled) status = ['status-idle', '已停用'];
      else if (h.healthy === true) status = ['status-ok', '正常'];
      else if (h.healthy === false) status = ['status-bad', '异常'];
      const isActive = route.sourceId === u.id;
      const typeBadge = u.type === 'socks5' ? 'badge-socks5' : 'badge-http';
      const authText = u.username ? `${u.username}${u.hasPassword ? ' · 已设密码' : ' · 无密码'}` : '无需认证';
      const lastProbe = h.lastProbeAt ? fmtTime(h.lastProbeAt) : '尚未探测';
      const lastOk = h.lastOkAt ? fmtTime(h.lastOkAt) : '—';
      return `
        <article class="upstream-card${u.enabled ? '' : ' disabled'}${isActive ? ' active-route' : ''}" data-key="${esc(u.id)}">
          <div class="up-head">
            <span class="priority-badge" title="优先级 ${index + 1}">P${index + 1}</span>
            <div class="up-title-wrap">
              <h3 class="up-title"><span>${esc(u.name)}</span>${isActive ? '<span class="badge badge-direct">当前出口</span>' : ''}</h3>
              <p class="up-address">${esc(hostPort(u.host, u.port))}</p>
            </div>
            <label class="switch" title="${u.enabled ? '已启用，点击停用' : '已停用，点击启用'}"><input type="checkbox" data-upstream-enabled="${esc(u.id)}" aria-label="启用或停用 ${esc(u.name)}" ${u.enabled ? 'checked' : ''}><span class="track"></span></label>
          </div>
          <div class="up-badges">
            <span class="badge ${typeBadge}">${u.type === 'socks5' ? 'SOCKS5' : 'HTTP'}</span>
            <span class="status-pill ${status[0]}"><span class="dot"></span>${status[1]}</span>
            <span class="badge badge-auto">P${index + 1}</span>
          </div>
          <div class="up-detail-grid">
            <div class="up-detail"><small>最近延迟</small><strong>${Number.isFinite(h.lastLatencyMs) ? fmtMs(h.lastLatencyMs) : '—'}</strong></div>
            <div class="up-detail"><small>认证方式</small><strong title="${esc(authText)}">${esc(authText)}</strong></div>
            <div class="up-detail"><small>最近探测</small><strong title="${esc(fmtDateTime(h.lastProbeAt))}">${esc(lastProbe)}</strong></div>
            <div class="up-detail"><small>最近成功</small><strong title="${esc(fmtDateTime(h.lastOkAt))}">${esc(lastOk)}</strong></div>
          </div>
          ${h.lastError && u.enabled ? `<div class="up-error">${ICON('alert')}<span>${esc(h.lastError)}</span></div>` : ''}
          <div class="up-foot">
            <div class="up-foot-left">
              <span class="status-pill ${status[0]}"><span class="dot"></span>${status[1]}</span>
              <span class="hint">${u.enabled ? '参与自动选路' : '已停用'}</span>
            </div>
            <div class="up-actions">
              <button type="button" class="icon-btn" data-action="test-upstream" data-id="${esc(u.id)}" title="立即探测" aria-label="立即探测 ${esc(u.name)}">${ICON('play')}</button>
              <button type="button" class="icon-btn" data-action="edit-upstream" data-id="${esc(u.id)}" title="编辑" aria-label="编辑 ${esc(u.name)}">${ICON('edit')}</button>
              <button type="button" class="icon-btn" data-action="move-upstream" data-id="${esc(u.id)}" data-direction="-1" title="提高优先级" aria-label="提高 ${esc(u.name)} 的优先级" ${index === 0 ? 'disabled' : ''}>${ICON('arrow-up')}</button>
              <button type="button" class="icon-btn" data-action="move-upstream" data-id="${esc(u.id)}" data-direction="1" title="降低优先级" aria-label="降低 ${esc(u.name)} 的优先级" ${index === upstreams.length - 1 ? 'disabled' : ''}>${ICON('arrow-down')}</button>
              <button type="button" class="icon-btn btn-icon-danger" data-action="delete-upstream" data-id="${esc(u.id)}" title="删除" aria-label="删除 ${esc(u.name)}">${ICON('trash')}</button>
            </div>
          </div>
        </article>`;
    }).join('');
    return `${head}<div id="upstreams-live"><div class="upstream-grid">${cards}</div></div>`;
  }

  function renderConnections(s) {
    const protocols = [['all', '全部协议'], ['http', 'HTTP'], ['socks5', 'SOCKS5']];
    const statuses = [['all', '全部状态'], ['open', '进行中'], ['closed', '已完成'], ['failed', '失败']];
    const options = (items, selected) => items.map(([value, label]) => `<option value="${value}"${value === selected ? ' selected' : ''}>${label}</option>`).join('');
    return `
      <div class="card flush">
        <div class="form-section">
          <div class="section-title-row">
            <div><h2>连接明细</h2><p>展示最近 80 条连接记录；实时刷新，可搜索客户端、目标主机、线路或错误信息。</p></div>
          </div>
          <div class="toolbar">
            <div class="search-box">${ICON('search')}<input id="connections-search" type="search" placeholder="搜索 IP、目标、线路或错误…" value="${esc(state.connSearch)}" aria-label="搜索连接记录" maxlength="120"></div>
            <select id="connections-protocol" class="filter-select" aria-label="按协议筛选">${options(protocols, state.connProtocol)}</select>
            <select id="connections-status" class="filter-select" aria-label="按状态筛选">${options(statuses, state.connStatus)}</select>
            <div class="spacer"></div>
            <span class="hint" id="connections-count"></span>
          </div>
        </div>
        <div id="connections-table-wrap" class="table-wrap">
          <table class="data-table">
            <thead><tr><th>开始时间</th><th>协议</th><th>客户端</th><th>目标</th><th>线路</th><th>状态</th><th>上行</th><th>下行</th><th>耗时</th><th>错误</th></tr></thead>
            <tbody id="connections-tbody"></tbody>
          </table>
        </div>
        <div id="connections-empty"></div>
      </div>`;
  }

  function renderConnectionsRows() {
    const tbody = $('#connections-tbody');
    if (!tbody || !state.snapshot) return;
    const wrap = $('#connections-table-wrap');
    const empty = $('#connections-empty');
    const counter = $('#connections-count');
    const all = state.snapshot.connections || [];
    const nameMap = sourceNameMap();
    const q = state.connSearch.trim().toLowerCase();
    const rows = all.filter((c) => {
      if (state.connProtocol !== 'all' && c.protocol !== state.connProtocol) return false;
      if (state.connStatus === 'open' && !['active', 'connecting'].includes(c.status)) return false;
      if (state.connStatus === 'closed' && c.status !== 'closed') return false;
      if (state.connStatus === 'failed' && c.status !== 'failed') return false;
      if (!q) return true;
      const sourceName = nameMap.get(c.sourceId) || c.sourceId || '';
      const haystack = `${c.clientIp || ''} ${c.targetHost || ''} ${c.targetPort ?? ''} ${sourceName} ${c.status || ''} ${c.error || ''}`.toLowerCase();
      return haystack.includes(q);
    });
    if (counter) counter.textContent = `显示 ${rows.length} / ${all.length} 条`;
    wrap.hidden = rows.length === 0;
    if (!rows.length) {
      if (tbody.childElementCount) tbody.replaceChildren();
      setMarkup(empty, all.length
        ? emptyState('search', '没有符合条件的连接', '换一个关键词，或放宽协议与状态筛选条件。', true)
        : emptyState('activity', '暂无连接记录', '当设备通过 HTTP 或 SOCKS5 入口发起连接后，会在这里出现。', true));
      return;
    }
    setMarkup(empty, '');
    const rowsHtml = rows.map((c) => {
      const [statusText, statusClass] = statusInfo(c.status);
      const sourceName = nameMap.get(c.sourceId) || c.sourceId || '未知线路';
      const target = c.targetHost ? hostPort(c.targetHost, c.targetPort ?? '') : '—';
      return `<tr data-key="${esc(c.id)}">
        <td title="${esc(fmtDateTime(c.startedAt))}">${esc(fmtTime(c.startedAt))}</td>
        <td><span class="protocol-tag ${c.protocol === 'socks5' ? 'proto-socks5' : 'proto-http'}">${c.protocol === 'socks5' ? 'SOCKS5' : 'HTTP'}</span></td>
        <td class="mono">${esc(c.clientIp || '—')}</td>
        <td><span class="mono ellipsis" title="${esc(target)}">${esc(target)}</span></td>
        <td title="${esc(sourceName)}"><span class="ellipsis">${esc(sourceName)}</span></td>
        <td><span class="status-pill ${statusClass}"><span class="dot"></span>${esc(statusText)}</span></td>
        <td class="bytes-cell bytes-up">${esc(fmtBytes(c.bytesUp))}</td>
        <td class="bytes-cell bytes-down">${esc(fmtBytes(c.bytesDown))}</td>
        <td class="mono">${esc(fmtDuration(c.durationMs))}</td>
        <td>${c.error ? `<span class="error-text" title="${esc(c.error)}">${esc(c.error)}</span>` : '<span class="cell-dim">—</span>'}</td>
      </tr>`;
    }).join('');
    syncKeyedChildren(tbody, fragmentFromHtml(rowsHtml));
  }

  function renderClients(s) {
    return `
      <div class="card flush">
        <div class="form-section">
          <div class="section-title-row">
            <div><h2>客户端</h2><p>按来源 IP 汇总局域网设备流量。首次出现会自动登记，可以给设备起一个好记的名称。</p></div>
          </div>
          <div class="toolbar">
            <div class="search-box">${ICON('search')}<input id="clients-search" type="search" placeholder="搜索设备名称或 IP…" value="${esc(state.clientSearch)}" aria-label="搜索客户端" maxlength="120"></div>
            <div class="spacer"></div>
            <span class="hint" id="clients-count"></span>
          </div>
        </div>
        <div id="clients-table-wrap" class="table-wrap">
          <table class="data-table">
            <thead><tr><th>设备名称</th><th>IP 地址</th><th>首次出现</th><th>最近活跃</th><th>连接次数</th><th>上行流量</th><th>下行流量</th><th>最近协议</th><th>最近目标</th></tr></thead>
            <tbody id="clients-tbody"></tbody>
          </table>
        </div>
        <div id="clients-empty"></div>
      </div>`;
  }

  function renderClientsRows() {
    const tbody = $('#clients-tbody');
    if (!tbody || !state.snapshot) return;
    const wrap = $('#clients-table-wrap');
    const empty = $('#clients-empty');
    const counter = $('#clients-count');
    const all = state.snapshot.clients || [];
    const q = state.clientSearch.trim().toLowerCase();
    const rows = all.filter((c) => !q || `${c.ip || ''} ${c.label || ''}`.toLowerCase().includes(q));
    if (counter) counter.textContent = `显示 ${rows.length} / ${all.length} 台设备`;
    wrap.hidden = rows.length === 0;
    if (!rows.length) {
      if (tbody.childElementCount) tbody.replaceChildren();
      setMarkup(empty, all.length
        ? emptyState('search', '没有匹配的设备', '尝试输入更短的设备名称或 IP 片段。', true)
        : emptyState('users', '还没有客户端记录', '局域网设备通过代理入口建立连接后，会按来源 IP 自动登记在这里。', true));
      return;
    }
    setMarkup(empty, '');
    const rowsHtml = rows.map((c) => {
      const label = c.label
        ? `<span class="label-name" title="${esc(c.label)}">${esc(c.label)}</span>`
        : '<span class="cell-dim">未命名设备</span>';
      const target = c.lastTarget || '—';
      const proto = c.lastProtocol === 'socks5'
        ? '<span class="protocol-tag proto-socks5">SOCKS5</span>'
        : c.lastProtocol === 'http'
          ? '<span class="protocol-tag proto-http">HTTP</span>'
          : '<span class="cell-dim">—</span>';
      return `<tr data-key="${esc(c.ip)}">
        <td><span class="client-label">${label}<button type="button" class="mini-icon-btn label-edit" data-action="edit-client" data-ip="${esc(c.ip)}" title="编辑设备名称" aria-label="编辑 ${esc(c.ip)} 的设备名称">${ICON('edit')}</button></span></td>
        <td class="mono cell-strong">${esc(c.ip || '—')}</td>
        <td title="${esc(fmtDateTime(c.firstSeen))}">${esc(fmtTime(c.firstSeen))}</td>
        <td title="${esc(fmtDateTime(c.lastSeen))}">${esc(fmtAgo(c.lastSeen))}</td>
        <td class="mono">${Number(c.connections) || 0}</td>
        <td class="bytes-cell bytes-up">${esc(fmtBytes(c.bytesUp))}</td>
        <td class="bytes-cell bytes-down">${esc(fmtBytes(c.bytesDown))}</td>
        <td>${proto}</td>
        <td><span class="mono ellipsis" title="${esc(target)}">${esc(target)}</span></td>
      </tr>`;
    }).join('');
    syncKeyedChildren(tbody, fragmentFromHtml(rowsHtml));
  }

  function renderEventItem(event) {
    const [typeLabel, iconName] = eventMeta(event.type);
    return `<div class="event-item event-full" data-key="${esc(event.id ?? `${event.ts}-${event.type}`)}">
      <span class="event-type-icon ${esc(event.type || '')}">${ICON(iconName)}</span>
      <div class="event-main">
        <div class="event-message">${esc(event.message || '')}</div>
        <div class="event-time"><span class="event-type-label">${esc(typeLabel)}</span><span title="${esc(fmtDateTime(event.ts))}">${esc(fmtTime(event.ts))}</span></div>
      </div>
    </div>`;
  }

  function renderEvents(s) {
    const types = ['all', 'route', 'fallback', 'config', 'auth', 'startup', 'shutdown'];
    const options = types.map((value) => `<option value="${value}"${state.eventFilter === value ? ' selected' : ''}>${value === 'all' ? '全部事件类型' : esc(eventMeta(value)[0])}</option>`).join('');
    return `
      <div class="card flush">
        <div class="form-section">
          <div class="section-title-row">
            <div><h2>事件日志</h2><p>保留最近的系统动态，用于回溯路由切换、配置调整和认证操作。</p></div>
          </div>
          <div class="toolbar">
            <select id="events-filter" class="filter-select" aria-label="按事件类型筛选">${options}</select>
            <div class="spacer"></div>
            <span class="hint" id="events-count"></span>
          </div>
        </div>
        <div id="events-list" class="event-list" style="padding: 4px 20px 14px;"></div>
        <div id="events-empty"></div>
      </div>`;
  }

  function renderEventRows() {
    const list = $('#events-list');
    if (!list || !state.snapshot) return;
    const empty = $('#events-empty');
    const counter = $('#events-count');
    const all = state.snapshot.events || [];
    const rows = all.filter((event) => state.eventFilter === 'all' || event.type === state.eventFilter);
    if (counter) counter.textContent = `显示 ${rows.length} / ${all.length} 条`;
    if (!rows.length) {
      if (list.childElementCount) list.replaceChildren();
      list.hidden = true;
      setMarkup(empty, all.length
        ? emptyState('search', '没有此类型的事件', '切换事件类型查看其他系统动态。', true)
        : emptyState('list', '暂无事件', '路由切换、上游故障与配置变更会记录在这里。', true));
      return;
    }
    list.hidden = false;
    setMarkup(empty, '');
    syncKeyedChildren(list, fragmentFromHtml(rows.map(renderEventItem).join('')));
  }

  function renderSettings(s) {
    const settings = { ...CLIENT_DEFAULTS, ...(s.settings || {}) };
    const upstreams = (s.upstreams || []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const manualOptions = [`<option value="direct"${settings.manualSourceId === 'direct' ? ' selected' : ''}>直连出口</option>`]
      .concat(upstreams.filter((u) => u.enabled || u.id === settings.manualSourceId).map((u) => `<option value="${esc(u.id)}"${settings.manualSourceId === u.id ? ' selected' : ''}>${esc(u.name)}${u.enabled ? '' : '（已停用）'}</option>`))
      .join('');
    const authState = settings.proxyAuthConfigured ? '已保存代理密码，留空则保持不变' : '尚未设置代理密码，启用认证前请同时填写用户名和密码';
    const num = (name, value, min, max, step = 1) => `<input type="number" name="${name}" min="${min}" max="${max}" step="${step}" value="${esc(value)}" inputmode="numeric" required>`;
    const info = s.info || {};
    return `
      <div class="settings-layout">
        <form id="settings-form" novalidate>
          <div class="card flush">
            <div class="form-section">
              <div class="section-head"><span class="sec-icon">${ICON('route')}</span><div><h3>路由策略</h3><p>选择出口线路的决策方式。保存后新连接立即按新策略处理，已有连接不受影响。</p></div></div>
              <div id="settings-error" class="form-error modal-error" role="alert" hidden></div>
              <div class="form-grid">
                <label class="field"><span>默认路由模式</span><select name="mode" required>
                  <option value="auto"${settings.mode === 'auto' ? ' selected' : ''}>自动选路</option>
                  <option value="manual"${settings.mode === 'manual' ? ' selected' : ''}>手动指定</option>
                </select></label>
                <label class="field"><span>手动指定的出口</span><select name="manualSourceId">${manualOptions}</select></label>
                <label class="field"><span>自动选路策略</span><select name="strategy" required>
                  <option value="priority"${settings.strategy === 'priority' ? ' selected' : ''}>按优先级（从上到下第一个健康线路）</option>
                  <option value="lowest_latency"${settings.strategy === 'lowest_latency' ? ' selected' : ''}>最低延迟（仅在线路健康时比较）</option>
                </select></label>
                <div class="field"><span>直连兜底</span><label class="checkbox-line" style="min-height:38px;"><input type="checkbox" name="directFallback" ${settings.directFallback ? 'checked' : ''}><span>所有上游不可用时允许回退直连出口</span></label></div>
              </div>
            </div>

            <div class="form-section">
              <div class="section-head"><span class="sec-icon">${ICON('shield')}</span><div><h3>健康探测</h3><p>后台按间隔探测每条线路与直连出口；连续失败达到阈值后判定为异常，连续成功达到阈值后恢复。</p></div></div>
              <div class="form-grid">
                <label class="field span-2"><span>探测地址 <em>仅支持 http / https</em></span><input type="url" name="probeUrl" value="${esc(settings.probeUrl)}" placeholder="https://www.gstatic.com/generate_204" required></label>
                <label class="field"><span>探测间隔 <em>秒</em></span>${num('probeIntervalSec', settings.probeIntervalSec, 2, 3600)}</label>
                <label class="field"><span>探测超时 <em>毫秒</em></span>${num('probeTimeoutMs', settings.probeTimeoutMs, 500, 30000, 100)}</label>
                <label class="field"><span>判定异常所需连续失败次数</span>${num('failuresToDown', settings.failuresToDown, 1, 20)}</label>
                <label class="field"><span>恢复健康所需连续成功次数</span>${num('successesToUp', settings.successesToUp, 1, 20)}</label>
              </div>
              <p class="hint" style="margin-top:12px;">探测超时必须小于探测间隔；调整探测地址、超时或连续次数会重置线路的健康统计并立即重新探测。</p>
            </div>

            <div class="form-section">
              <div class="section-head"><span class="sec-icon">${ICON('clock')}</span><div><h3>连接行为</h3><p>控制上游连接建立等待时间，以及无流量长连接的回收时间。</p></div></div>
              <div class="form-grid">
                <label class="field"><span>上游连接超时 <em>毫秒</em></span>${num('connectTimeoutMs', settings.connectTimeoutMs, 500, 30000, 100)}</label>
                <label class="field"><span>空闲连接超时 <em>秒</em></span>${num('idleTimeoutSec', settings.idleTimeoutSec, 10, 86400, 10)}</label>
              </div>
            </div>

            <div class="form-section">
              <div class="section-head"><span class="sec-icon">${ICON('lock')}</span><div><h3>代理入口认证</h3><p>开启后，局域网设备连接 HTTP / SOCKS5 代理入口时需要提供这里的用户名和密码。它与控制台管理员登录相互独立。</p></div></div>
              <div class="auth-grid">
                <label class="checkbox-line"><input type="checkbox" name="proxyAuthRequired" ${settings.proxyAuthRequired ? 'checked' : ''}><span>要求代理入口认证</span></label>
                <span class="hint">${authState}</span>
                <label class="field"><span>代理用户名 <em>最长 100 个字符</em></span><input type="text" name="proxyUsername" value="${esc(settings.proxyUsername)}" maxlength="100" autocomplete="off" placeholder="例如 lanuser"></label>
                <label class="field"><span>设置新代理密码 <em>最长 200 个字符</em></span><input type="password" name="proxyPassword" value="" maxlength="200" autocomplete="new-password" placeholder="${settings.proxyAuthConfigured ? '留空则保持现有密码' : '输入代理密码'}"></label>
              </div>
              <div class="callout">${ICON('info')}<span>保存新密码后立即对新建立的代理认证生效。浏览器和客户端需要更新已缓存的代理凭据；若关闭认证，客户端无需用户名密码即可使用入口。</span></div>
            </div>

            <div class="form-section">
              <div class="form-actions" style="margin-top:0;padding-top:0;border-top:0;">
                <button type="button" class="btn btn-ghost" data-action="reload-settings">${ICON('refresh')}<span>放弃更改</span></button>
                <button type="submit" id="settings-save" class="btn btn-primary">${ICON('check')}<span>保存系统设置</span></button>
              </div>
            </div>
          </div>
        </form>

        <div class="card">
          <div class="card-head compact"><div><h3 class="card-title">${ICON('lock')}管理员访问密码</h3><p class="card-sub">修改登录本控制台所用的密码。当前会话会在修改成功后退出。</p></div></div>
          <form id="password-form" novalidate>
            <div id="password-error" class="form-error modal-error" role="alert" hidden></div>
            <div class="form-grid cols-3">
              <label class="field"><span>当前密码</span><input type="password" id="current-password" name="currentPassword" autocomplete="current-password" maxlength="200" required></label>
              <label class="field"><span>新密码 <em>8–200 个字符</em></span><input type="password" id="new-password" name="newPassword" autocomplete="new-password" maxlength="200" required></label>
              <label class="field"><span>确认新密码</span><input type="password" id="confirm-password" name="confirmPassword" autocomplete="new-password" maxlength="200" required></label>
            </div>
            <div class="form-actions">
              <button type="submit" id="password-save" class="btn btn-primary">${ICON('shield')}<span>修改管理员密码</span></button>
            </div>
          </form>
        </div>

        <div class="card">
          <div class="card-head compact"><div><h3 class="card-title">${ICON('info')}运行信息</h3><p class="card-sub">当前服务实例与数据保存位置</p></div></div>
          <div class="up-detail-grid">
            <div class="up-detail"><small>服务版本</small><strong>${esc(info.name || 'RouteBeacon')} · v${esc(info.version || '0.0.0')}</strong></div>
            <div class="up-detail"><small>启动时间</small><strong>${esc(fmtDateTime(info.startedAt))}</strong></div>
            <div class="up-detail"><small>数据目录</small><strong title="${esc(info.dataDir || '')}">${esc(info.dataDir || '—')}</strong></div>
            <div class="up-detail"><small>管理入口监听</small><strong>${esc(hostPort(info.bindings?.adminHost || '0.0.0.0', info.bindings?.adminPort || '—'))}</strong></div>
            <div class="up-detail"><small>HTTP 代理监听</small><strong>${esc(hostPort(info.bindings?.httpHost || '0.0.0.0', info.bindings?.httpPort || '—'))}</strong></div>
            <div class="up-detail"><small>SOCKS5 监听</small><strong>${esc(hostPort(info.bindings?.socksHost || '0.0.0.0', info.bindings?.socksPort || '—'))}</strong></div>
          </div>
          <p class="hint" style="margin-top:12px;">上述监听地址由容器的环境变量决定，不能在控制台里直接修改。</p>
        </div>
      </div>`;
  }

  /* ---------------- Settings actions ---------------- */
  function collectSettingsPayload(form) {
    const fd = new FormData(form);
    const text = (key) => String(fd.get(key) ?? '').trim();
    const payload = {
      mode: text('mode'),
      manualSourceId: text('manualSourceId') || 'direct',
      strategy: text('strategy'),
      directFallback: fd.get('directFallback') === 'on',
      probeUrl: text('probeUrl'),
      probeIntervalSec: Number(text('probeIntervalSec')),
      probeTimeoutMs: Number(text('probeTimeoutMs')),
      failuresToDown: Number(text('failuresToDown')),
      successesToUp: Number(text('successesToUp')),
      connectTimeoutMs: Number(text('connectTimeoutMs')),
      idleTimeoutSec: Number(text('idleTimeoutSec')),
      proxyAuthRequired: fd.get('proxyAuthRequired') === 'on',
      proxyUsername: text('proxyUsername'),
    };
    const proxyPassword = String(fd.get('proxyPassword') ?? '');
    if (proxyPassword) payload.proxyPassword = proxyPassword;
    return payload;
  }

  async function handleSettingsSubmit(event) {
    event.preventDefault();
    // The submit listener is delegated on document, so currentTarget is the
    // document; the form itself is the event target.
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const btn = $('#settings-save');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>正在保存…</span>';
    showFormError('#settings-error', '');
    try {
      const result = await api('/api/settings', { method: 'PATCH', body: collectSettingsPayload(form) });
      if (state.snapshot) {
        state.snapshot.settings = result.settings;
        state.snapshot.route = result.route;
      }
      state.settingsDirty = false;
      toast('系统设置已保存并生效', 'success');
      await refreshSnapshot(false);
      if (state.authenticated) renderView();
    } catch (err) {
      if (err.status !== 401) showFormError('#settings-error', err.message || '保存失败，请检查输入。');
      btn.disabled = false;
      btn.innerHTML = `${ICON('check')}<span>保存系统设置</span>`;
    }
  }

  async function handlePasswordSubmit(event) {
    event.preventDefault();
    const currentPassword = $('#current-password').value;
    const newPassword = $('#new-password').value;
    const confirmPassword = $('#confirm-password').value;
    showFormError('#password-error', '');
    if (!currentPassword || !newPassword) {
      showFormError('#password-error', '请填写当前密码和新密码。');
      return;
    }
    if (newPassword.length < 8 || newPassword.length > 200) {
      showFormError('#password-error', '新密码长度需为 8–200 个字符。');
      return;
    }
    if (newPassword !== confirmPassword) {
      showFormError('#password-error', '两次输入的新密码不一致。');
      return;
    }
    const btn = $('#password-save');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>正在修改…</span>';
    try {
      await api('/api/auth/password', { method: 'POST', body: { currentPassword, newPassword } });
      toast('管理员密码已修改，请重新登录', 'success', 4200);
      endSession(false);
    } catch (err) {
      if (err.status !== 401) showFormError('#password-error', err.message || '修改密码失败。');
      btn.disabled = false;
      btn.innerHTML = `${ICON('shield')}<span>修改管理员密码</span>`;
    }
  }

  async function patchSettings(patch, successMessage) {
    try {
      const result = await api('/api/settings', { method: 'PATCH', body: patch });
      if (state.snapshot) {
        state.snapshot.settings = result.settings;
        state.snapshot.route = result.route;
      }
      state.settingsDirty = false;
      if (successMessage) toast(successMessage, 'success', 2400);
      await refreshSnapshot(false);
    } catch (err) {
      if (err.status !== 401) toast(err.message || '设置更新失败', 'error');
      await refreshSnapshot(false);
    }
  }

  /* ---------------- UI actions ---------------- */
  async function execute(element, task) {
    if (element && element.dataset.busy === '1') return;
    let spin = false;
    if (element) {
      element.dataset.busy = '1';
      if ('disabled' in element) element.disabled = true;
      if (element.classList.contains('icon-btn')) { element.classList.add('is-spinning'); spin = true; }
      element.setAttribute('aria-busy', 'true');
    }
    try {
      return await task();
    } catch (err) {
      if (err?.status === 401) return;
      toast(err?.message || '操作失败，请稍后重试。', 'error');
      if (state.authenticated) await refreshSnapshot(false);
    } finally {
      if (element && element.isConnected) {
        delete element.dataset.busy;
        if ('disabled' in element) element.disabled = false;
        if (spin) element.classList.remove('is-spinning');
        element.removeAttribute('aria-busy');
      }
    }
  }

  async function copyText(text) {
    if (!text) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.left = '-9999px';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        if (!ok) throw new Error('copy failed');
      }
      toast(`已复制 ${text}`, 'success', 2000);
    } catch {
      toast('复制失败，请手动选择地址复制。', 'error');
    }
  }

  async function testUpstream(element, id) {
    await execute(element, async () => {
      const result = await api(`/api/upstreams/${encodeURIComponent(id)}/test`, { method: 'POST' });
      const healthy = result?.health?.healthy ?? result?.result?.ok;
      const latency = result?.health?.lastLatencyMs;
      const name = state.snapshot?.upstreams?.find((u) => u.id === id)?.name || '线路';
      if (healthy) toast(`${name} 探测通过${Number.isFinite(latency) ? ` · ${fmtMs(latency)}` : ''}`, 'success');
      else toast(`${name} 探测未通过${result?.health?.lastError ? `：${result.health.lastError}` : ''}`, 'error', 5000);
      await refreshSnapshot(false);
    });
  }

  async function toggleUpstream(element, id, enabled) {
    await execute(element, async () => {
      await api(`/api/upstreams/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled } });
      toast(enabled ? '代理源已启用，正在探测' : '代理源已停用', 'success', 2400);
      await refreshSnapshot(false);
    });
  }

  async function moveUpstream(element, id, direction) {
    const upstreams = (state.snapshot?.upstreams || []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const index = upstreams.findIndex((u) => u.id === id);
    const target = index + Number(direction);
    if (index < 0 || target < 0 || target >= upstreams.length) return;
    [upstreams[index], upstreams[target]] = [upstreams[target], upstreams[index]];
    await execute(element, async () => {
      await api('/api/upstreams/reorder', { method: 'POST', body: { ids: upstreams.map((u) => u.id) } });
      toast('优先级已更新', 'success', 2200);
      await refreshSnapshot(false);
    });
  }

  function openUpstreamModal(upstream = null) {
    const isEdit = Boolean(upstream);
    const u = upstream || { name: '', type: 'http', host: '', port: '', username: '', hasPassword: false, enabled: true };
    const body = `
      <div id="upstream-form-error" class="form-error modal-error" role="alert" hidden></div>
      <form id="upstream-form" novalidate autocomplete="off">
        <div class="form-grid">
          <label class="field span-2"><span>线路名称 <em>最长 60 个字符</em></span><input type="text" name="name" value="${esc(u.name)}" maxlength="60" placeholder="例如：公司出口 / 香港节点" required></label>
          <label class="field"><span>代理协议</span><select name="type" required>
            <option value="http"${u.type === 'http' ? ' selected' : ''}>HTTP 代理</option>
            <option value="socks5"${u.type === 'socks5' ? ' selected' : ''}>SOCKS5 代理</option>
          </select></label>
          <label class="field"><span>端口</span><input type="number" name="port" value="${esc(u.port)}" min="1" max="65535" step="1" inputmode="numeric" placeholder="8080" required></label>
          <label class="field span-2"><span>主机地址 <em>域名或 IP，无需带协议前缀</em></span><input type="text" name="host" value="${esc(u.host)}" maxlength="255" placeholder="192.168.1.10 或 proxy.example.com" required></label>
          <div class="field span-2"><label class="checkbox-line"><input type="checkbox" name="enabled" ${u.enabled ? 'checked' : ''}><span>启用此线路，加入健康探测与自动选路</span></label></div>
          <label class="field"><span>代理用户名 <em>可选</em></span><input type="text" name="username" value="${esc(u.username)}" maxlength="100" autocomplete="off" placeholder="上游代理认证用户名"></label>
          <label class="field"><span>代理密码 <em>${isEdit && u.hasPassword ? '留空保持现有密码' : '可选'}</em></span><input type="password" name="password" value="" maxlength="200" autocomplete="new-password" placeholder="${isEdit && u.hasPassword ? '已保存，不修改请留空' : '上游代理认证密码'}"></label>
          ${isEdit && u.hasPassword ? `<div class="field span-2"><label class="checkbox-line"><input type="checkbox" name="clearPassword"><span>清除已保存的代理密码</span></label></div>` : ''}
        </div>
        <p class="hint" style="margin-top:12px;">保存后线路会立即接受一次健康探测。上游节点的认证信息仅保存在你的 RouteBeacon 实例中，不会回传到控制台。</p>
      </form>`;
    const footer = `
      <button type="button" class="btn btn-ghost" data-action="modal-close">取消</button>
      <button type="submit" form="upstream-form" id="upstream-save" class="btn btn-primary">${ICON(isEdit ? 'check' : 'plus')}<span>${isEdit ? '保存修改' : '添加并探测'}</span></button>`;
    openModal({ title: isEdit ? '编辑代理源' : '添加代理源', subtitle: isEdit ? `修改「${u.name}」的连接信息与认证凭据。` : '配置一条 HTTP 或 SOCKS5 上游代理。', body, footer, wide: true });

    const form = $('#upstream-form');
    const clearBox = form.querySelector('input[name="clearPassword"]');
    const passInput = form.querySelector('input[name="password"]');
    if (clearBox && passInput) {
      clearBox.addEventListener('change', () => {
        if (clearBox.checked) { passInput.value = ''; passInput.disabled = true; }
        else passInput.disabled = false;
      });
    }
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(form);
      const name = String(fd.get('name') ?? '').trim();
      const host = String(fd.get('host') ?? '').trim();
      const portRaw = String(fd.get('port') ?? '').trim();
      const port = Number(portRaw);
      showFormError('#upstream-form-error', '');
      if (!name) { showFormError('#upstream-form-error', '请填写线路名称。'); form.elements.name.focus(); return; }
      if (!host) { showFormError('#upstream-form-error', '请填写主机地址。'); form.elements.host.focus(); return; }
      if (!/^\d+$/.test(portRaw) || !Number.isInteger(port) || port < 1 || port > 65535) { showFormError('#upstream-form-error', '端口必须是 1–65535 的整数。'); form.elements.port.focus(); return; }
      const payload = {
        name,
        type: String(fd.get('type') ?? 'http'),
        host,
        port,
        enabled: fd.get('enabled') === 'on',
        username: String(fd.get('username') ?? '').trim(),
      };
      const password = String(fd.get('password') ?? '');
      const clearPassword = Boolean(clearBox && clearBox.checked);
      if (clearPassword) {
        payload.password = '';
        payload.clearPassword = true;
      } else if (password) {
        payload.password = password;
      }
      const saveBtn = $('#upstream-save');
      saveBtn.disabled = true;
      saveBtn.innerHTML = '<span class="spinner"></span><span>正在保存…</span>';
      try {
        if (isEdit) {
          await api(`/api/upstreams/${encodeURIComponent(u.id)}`, { method: 'PATCH', body: payload });
        } else {
          await api('/api/upstreams', { method: 'POST', body: payload });
        }
        closeModal();
        toast(isEdit ? '代理源已更新，正在重新探测' : '代理源已添加，正在探测线路', 'success');
        await refreshSnapshot(false);
      } catch (err) {
        if (err.status === 401) return;
        showFormError('#upstream-form-error', err.message || '保存失败，请检查填写内容。');
        saveBtn.disabled = false;
        saveBtn.innerHTML = `${ICON(isEdit ? 'check' : 'plus')}<span>${isEdit ? '保存修改' : '添加并探测'}</span>`;
      }
    });
  }

  function openDeleteUpstreamModal(upstream) {
    const isActive = state.snapshot?.route?.sourceId === upstream.id;
    openModal({
      title: '删除代理源',
      subtitle: '此操作不可撤销。',
      body: `<p class="confirm-message">确定要删除代理源 <strong>${esc(upstream.name)}</strong>（${esc(hostPort(upstream.host, upstream.port))}）吗？${isActive ? '它当前是正在使用的出口，删除后新连接会立即重新选路。' : '删除后它的健康记录与配置将不再保留，历史流量统计仍会保留。'}</p>`,
      footer: `<button type="button" class="btn btn-ghost" data-action="modal-close">取消</button><button type="button" id="confirm-delete-upstream" class="btn btn-danger-solid">${ICON('trash')}<span>确认删除</span></button>`,
    });
    const btn = $('#confirm-delete-upstream');
    btn.addEventListener('click', () => execute(btn, async () => {
      await api(`/api/upstreams/${encodeURIComponent(upstream.id)}`, { method: 'DELETE' });
      closeModal();
      toast(`已删除代理源「${upstream.name}」`, 'success');
      await refreshSnapshot(false);
    }));
  }

  function openClientLabelModal(ip) {
    const client = (state.snapshot?.clients || []).find((c) => c.ip === ip) || { ip, label: '' };
    const body = `
      <div id="client-label-error" class="form-error modal-error" role="alert" hidden></div>
      <form id="client-label-form" novalidate>
        <div class="field"><span>设备名称 <em>最长 60 个字符，留空可清除</em></span><input type="text" name="label" value="${esc(client.label || '')}" maxlength="60" placeholder="例如：书房台式机 / NAS" autocomplete="off"></div>
        <p class="hint" style="margin-top:10px;">来源 IP：<span class="mono">${esc(ip)}</span></p>
      </form>`;
    openModal({
      title: '命名设备',
      subtitle: '名称只用于控制台展示，不会影响设备的网络访问。',
      body,
      footer: `<button type="button" class="btn btn-ghost" data-action="modal-close">取消</button><button type="submit" form="client-label-form" id="client-label-save" class="btn btn-primary">${ICON('check')}<span>保存名称</span></button>`,
    });
    $('#client-label-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = event.currentTarget.elements.label;
      const label = input.value.trim();
      const btn = $('#client-label-save');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span><span>正在保存…</span>';
      try {
        await api('/api/clients/label', { method: 'POST', body: { ip, label } });
        closeModal();
        toast(label ? '设备名称已保存' : '设备名称已清除', 'success');
        await refreshSnapshot(false);
      } catch (err) {
        if (err.status === 401) return;
        showFormError('#client-label-error', err.message || '保存设备名称失败。');
        btn.disabled = false;
        btn.innerHTML = `${ICON('check')}<span>保存名称</span>`;
      }
    });
  }

  /* ---------------- Delegated events ---------------- */
  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    switch (action) {
      case 'modal-close':
        closeModal();
        break;
      case 'copy':
        copyText(target.dataset.copy || '');
        break;
      case 'refresh-now':
        refreshSnapshot(true);
        break;
      case 'navigate':
        closeModal();
        setView(target.dataset.view || 'overview');
        break;
      case 'set-window': {
        const win = target.dataset.window;
        if (!WINDOWS.some(([key]) => key === win) || win === state.window) return;
        state.window = win;
        execute(target, async () => {
          renderView({ animate: false });
          await refreshSnapshot(false);
        });
        break;
      }
      case 'set-mode': {
        const mode = target.dataset.mode;
        if (!['auto', 'manual'].includes(mode) || mode === state.snapshot?.settings?.mode) return;
        execute(target, () => patchSettings({ mode }, mode === 'auto' ? '已切换为自动选路' : '已切换为手动指定出口'));
        break;
      }
      case 'add-upstream':
        openUpstreamModal(null);
        break;
      case 'edit-upstream': {
        const upstream = (state.snapshot?.upstreams || []).find((u) => u.id === target.dataset.id);
        if (upstream) openUpstreamModal(upstream);
        break;
      }
      case 'delete-upstream': {
        const upstream = (state.snapshot?.upstreams || []).find((u) => u.id === target.dataset.id);
        if (upstream) openDeleteUpstreamModal(upstream);
        break;
      }
      case 'test-upstream':
        testUpstream(target, target.dataset.id);
        break;
      case 'move-upstream':
        moveUpstream(target, target.dataset.id, target.dataset.direction);
        break;
      case 'edit-client':
        openClientLabelModal(target.dataset.ip || '');
        break;
      case 'reload-settings':
        state.settingsDirty = false;
        renderView();
        toast('已恢复为服务器当前的设置', 'info', 2000);
        break;
      default:
        break;
    }
  });

  $('#modal-root').addEventListener('click', (event) => {
    if (event.target.classList.contains('modal-backdrop')) closeModal();
  });

  $('#view').addEventListener('input', (event) => {
    const el = event.target;
    if (el.id === 'connections-search') {
      state.connSearch = el.value;
      renderConnectionsRows();
    } else if (el.id === 'clients-search') {
      state.clientSearch = el.value;
      renderClientsRows();
    } else if (el.closest('#settings-form')) {
      state.settingsDirty = true;
    }
  });

  $('#view').addEventListener('change', (event) => {
    const el = event.target;
    if (el.id === 'connections-protocol') {
      state.connProtocol = el.value;
      renderConnectionsRows();
    } else if (el.id === 'connections-status') {
      state.connStatus = el.value;
      renderConnectionsRows();
    } else if (el.id === 'events-filter') {
      state.eventFilter = el.value;
      renderEventRows();
    } else if (el.dataset.upstreamEnabled) {
      toggleUpstream(el, el.dataset.upstreamEnabled, el.checked);
    } else if (el.id === 'route-manual-source') {
      execute(el, () => patchSettings({ mode: 'manual', manualSourceId: el.value }, '已切换手动出口'));
    } else if (el.id === 'route-strategy') {
      execute(el, () => patchSettings({ strategy: el.value }, '自动选路策略已更新'));
    } else if (el.id === 'route-direct-fallback') {
      execute(el, () => patchSettings({ directFallback: el.checked }, el.checked ? '已开启直连兜底' : '已关闭直连兜底'));
    } else if (el.closest('#settings-form')) {
      state.settingsDirty = true;
    }
  });

  document.addEventListener('submit', (event) => {
    if (event.target.id === 'settings-form') handleSettingsSubmit(event);
    else if (event.target.id === 'password-form') handlePasswordSubmit(event);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modalIsOpen()) {
      closeModal();
    } else if (event.key === 'Escape') {
      closeSidebar();
    }
  });

  /* ---------------- Static bindings & boot ---------------- */
  function bindStatic() {
    $('#login-form').addEventListener('submit', handleLogin);
    $('#login-username').value = state.username || 'admin';

    $('#nav-list').addEventListener('click', (event) => {
      const btn = event.target.closest('.nav-item[data-view]');
      if (btn) setView(btn.dataset.view);
    });

    $('#sidebar-close').addEventListener('click', closeSidebar);
    $('#sidebar-backdrop').addEventListener('click', closeSidebar);
    $('#menu-btn').addEventListener('click', openSidebar);
    $('#sidebar-logout').addEventListener('click', () => execute($('#sidebar-logout'), handleLogout));

    $('#refresh-btn').addEventListener('click', () => refreshSnapshot(true));
    $('#live-toggle').addEventListener('click', () => {
      state.live = !state.live;
      updateLiveChip();
      if (state.live && state.authenticated) refreshSnapshot(false);
    });
    $('#probe-btn').addEventListener('click', () => execute($('#probe-btn'), async () => {
      await api('/api/probe/run', { method: 'POST' });
      toast('探测已触发，线路健康状态已更新', 'success');
      await refreshSnapshot(false);
    }));

    window.addEventListener('hashchange', () => {
      if (!state.authenticated) return;
      const next = parseViewFromHash();
      if (next !== state.view) setView(next, { updateHash: false });
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.authenticated && state.live) refreshSnapshot(false);
    });
  }

  async function boot() {
    bindStatic();
    try {
      const [session] = await Promise.all([api('/api/auth/session'), loadVersion()]);
      if (session?.authenticated) {
        state.authenticated = true;
        state.username = session.username || 'admin';
        state.view = parseViewFromHash();
        state.health = 'online';
        showApp();
        updateNav();
        updateSidebar();
        renderView();
        await refreshSnapshot(false);
        if (state.authenticated) startPolling();
      } else {
        showLogin('');
      }
    } catch (err) {
      showLogin(err.message || '无法连接管理服务，请稍后重试。');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
