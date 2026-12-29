import { dialThroughSource } from './dialer.js';

export class Router {
  constructor(store, { now = () => Date.now() } = {}) {
    this.store = store;
    this.now = now;
    this.health = new Map();
    this.lastRoute = null;
    this.lastRouteChangeAt = 0;
  }

  getSettings() {
    return this.store.getSettings();
  }

  ensureHealth(sourceIds = null) {
    const ids = sourceIds ?? ['direct', ...this.store.listUpstreams().map((upstream) => upstream.id)];
    for (const id of ids) {
      if (!this.health.has(id)) {
        this.health.set(id, {
          healthy: id === 'direct',
          consecutiveOk: 0,
          consecutiveFail: 0,
          lastLatencyMs: null,
          lastStatusCode: null,
          lastError: null,
          lastProbeAt: 0,
          lastOkAt: null,
          lastFailAt: null,
        });
      }
    }
    return this.health;
  }

  forgetSource(id) {
    this.health.delete(id);
  }

  resetSourceHealth(id) {
    this.health.set(id, {
      healthy: id === 'direct',
      consecutiveOk: 0,
      consecutiveFail: 0,
      lastLatencyMs: null,
      lastStatusCode: null,
      lastError: null,
      lastProbeAt: 0,
      lastOkAt: null,
      lastFailAt: null,
    });
  }

  /** Applies one probe result and returns the effective route after any health transition. */
  recordProbe(sourceId, result) {
    this.ensureHealth();
    const state = this.health.get(sourceId) ?? {
      healthy: sourceId === 'direct',
      consecutiveOk: 0,
      consecutiveFail: 0,
      lastLatencyMs: null,
      lastStatusCode: null,
      lastError: null,
      lastProbeAt: 0,
      lastOkAt: null,
      lastFailAt: null,
    };
    this.health.set(sourceId, state);
    const settings = this.getSettings();
    const ts = result.ts ?? this.now();
    state.lastProbeAt = ts;
    if (result.ok) {
      state.consecutiveOk += 1;
      state.consecutiveFail = 0;
      state.lastLatencyMs = Math.max(0, Math.round(result.latencyMs * 10) / 10);
      state.lastStatusCode = result.statusCode ?? null;
      state.lastError = null;
      state.lastOkAt = ts;
      if (!state.healthy && state.consecutiveOk >= settings.successesToUp) state.healthy = true;
    } else {
      state.consecutiveFail += 1;
      state.consecutiveOk = 0;
      state.lastError = result.error || '探测失败';
      state.lastStatusCode = result.statusCode ?? null;
      state.lastFailAt = ts;
      if (state.healthy && state.consecutiveFail >= settings.failuresToDown) state.healthy = false;
      // Unknown sources start unhealthy. One failure is enough to keep them out of rotation.
      if (!state.healthy) state.lastLatencyMs = null;
    }
    return this.updateRoute('probe');
  }

  sourceRowsWithSecrets() {
    return this.store.listUpstreamsWithSecrets();
  }

  sourceObject(row) {
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      host: row.host,
      port: row.port,
      username: row.username || '',
      password: row.password || '',
    };
  }

  directSource() {
    return { id: 'direct', name: '直连', type: 'direct' };
  }

  buildCandidates(settings = this.getSettings(), rows = this.sourceRowsWithSecrets()) {
    const byId = new Map(rows.map((row) => [row.id, row]));
    if (settings.mode === 'manual') {
      if (settings.manualSourceId === 'direct') return [this.directSource()];
      const row = byId.get(settings.manualSourceId);
      return row ? [this.sourceObject(row)] : [];
    }
    this.ensureHealth(['direct', ...rows.map((row) => row.id)]);
    let healthy = rows.filter((row) => row.enabled && this.health.get(row.id)?.healthy);
    if (settings.strategy === 'lowest_latency') {
      healthy = healthy
        .map((row, index) => ({ row, index }))
        .sort((a, b) => {
          const la = this.health.get(a.row.id)?.lastLatencyMs ?? Number.POSITIVE_INFINITY;
          const lb = this.health.get(b.row.id)?.lastLatencyMs ?? Number.POSITIVE_INFINITY;
          return la - lb || a.index - b.index;
        })
        .map(({ row }) => row);
    }
    const candidates = healthy.map((row) => this.sourceObject(row));
    if (settings.directFallback) candidates.push(this.directSource());
    return candidates;
  }

  resolveRoute(settings = this.getSettings(), candidates = this.buildCandidates(settings)) {
    if (settings.mode === 'manual') {
      const source = candidates[0] ?? null;
      return {
        sourceId: source?.id ?? 'none',
        name: source?.name ?? '不可用',
        type: source?.type ?? 'none',
        reason: '手动指定',
      };
    }
    const upstream = candidates.find((source) => source.id !== 'direct');
    if (upstream) {
      return {
        sourceId: upstream.id,
        name: upstream.name,
        type: upstream.type,
        reason: settings.strategy === 'lowest_latency' ? '自动 · 最低延迟健康源' : '自动 · 最高优先级健康源',
      };
    }
    if (candidates.some((source) => source.id === 'direct')) {
      return { sourceId: 'direct', name: '直连', type: 'direct', reason: '无健康上游代理，已回退直连' };
    }
    return { sourceId: 'none', name: '不可用', type: 'none', reason: '没有可用出口源' };
  }

  updateRoute(trigger = 'config') {
    const settings = this.getSettings();
    const candidates = this.buildCandidates(settings);
    const next = this.resolveRoute(settings, candidates);
    const previous = this.lastRoute?.sourceId ?? null;
    const changed = previous !== next.sourceId;
    if (changed) {
      this.lastRouteChangeAt = this.now();
      this.lastRoute = next;
      const message = previous
        ? `出口路由：${this.routeDisplayName(previous)} → ${next.name}（${next.reason}）`
        : `出口路由初始化为 ${next.name}（${next.reason}）`;
      this.store.addEvent('route', message, { previous, current: next, trigger }, this.now());
    } else if (!this.lastRoute) {
      this.lastRoute = next;
    } else {
      this.lastRoute = { ...next };
    }
    return this.getRouteState(settings, candidates);
  }

  routeDisplayName(sourceId) {
    if (sourceId === 'direct') return '直连';
    return this.store.getUpstream(sourceId)?.name ?? sourceId;
  }

  getRouteState(settings = this.getSettings(), candidates = null) {
    const resolved = this.resolveRoute(settings, candidates ?? this.buildCandidates(settings));
    return { ...resolved, mode: settings.mode, strategy: settings.strategy, directFallback: settings.directFallback, changedAt: this.lastRouteChangeAt, appliedTo: '新建立的连接' };
  }

  healthSnapshot(rows = this.store.listUpstreams()) {
    this.ensureHealth(['direct', ...rows.map((row) => row.id)]);
    const activeIds = new Set(['direct', ...rows.map((row) => row.id)]);
    for (const id of this.health.keys()) if (!activeIds.has(id)) this.health.delete(id);
    const map = {};
    for (const [id, state] of this.health) map[id] = { ...state };
    return map;
  }

  /**
   * Tries candidates in order. In manual mode there is exactly one candidate.
   * Returns the first usable tunnel; throws an AggregateError-like error with attempts.
   */
  async openTunnel(host, port, { timeoutMs = 6000, onAttempt } = {}) {
    const settings = this.getSettings();
    const candidates = this.buildCandidates(settings);
    if (!candidates.length) {
      const error = new Error(settings.mode === 'manual' ? '手动指定的出口源不可用' : '没有可用的出口源');
      error.attempts = [];
      throw error;
    }
    const attempts = [];
    for (const source of candidates) {
      try {
        onAttempt?.(source);
        const tunnel = await dialThroughSource(source, host, port, { timeoutMs });
        return { ...tunnel, source, attempts };
      } catch (error) {
        attempts.push({ sourceId: source.id, name: source.name, error: error.message });
        if (settings.mode === 'auto' && attempts.length < candidates.length) {
          this.store.addEvent('fallback', `${source.name} 建连失败，自动尝试下一个出口：${error.message}`, { sourceId: source.id, target: `${host}:${port}` }, this.now());
        }
      }
    }
    const error = new Error(attempts.map((attempt) => `${attempt.name}: ${attempt.error}`).join('；'));
    error.attempts = attempts;
    throw error;
  }
}
