import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  ValidationError, publicSettings, validateSettingsPatch, validateUpstreamInput,
} from './models.js';
import {
  hashPassword, hashToken, newSessionToken, parseCookies, verifyPassword,
} from './auth.js';
import { buildMetrics, WINDOWS } from './metrics.js';

const DEFAULT_PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const COOKIE_NAME = 'rb_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const STATIC_FILES = new Set(['/index.html', '/app.js', '/styles.css', '/favicon.svg']);

class HttpError extends Error {
  constructor(statusCode, message, field) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.field = field;
  }
}

function sendJson(res, status, payload, headers = {}) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const body = payload === undefined ? '' : JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(new HttpError(413, '请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, '请求体必须是 JSON 对象'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', (error) => {
      if (!failed) reject(error);
    });
  });
}

function normalizeIp(ip = '') {
  return String(ip).replace(/^::ffff:/, '') || 'unknown';
}

function lanAddresses() {
  const result = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) result.push(entry.address);
    }
  }
  return result;
}

function isContainerized() {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv') || Boolean(process.env.KUBERNETES_SERVICE_HOST);
}

function cookieHeader(token, maxAgeSec) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
}

export function createManagementServer({
  store, router, monitor, tracker, runtime,
  publicDir = DEFAULT_PUBLIC_DIR,
  now = () => Date.now(),
  logger = () => {},
  cookieSecure = false,
}) {
  const loginFailures = new Map();

  function clientIp(req) {
    return normalizeIp(req.socket.remoteAddress);
  }

  function sessionOf(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (!token) return null;
    const username = store.getSession(hashToken(token));
    return username ? { username, token } : null;
  }

  function authResponse(username = null) {
    return { authenticated: Boolean(username), username };
  }

  function assertSameOrigin(req) {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return;
    if (String(req.headers['x-requested-with'] || '') !== 'RouteBeacon') {
      throw new HttpError(403, '缺少同源请求校验头 X-Requested-With');
    }
    const origin = req.headers.origin;
    if (origin) {
      let parsed;
      try {
        parsed = new URL(origin);
      } catch {
        throw new HttpError(403, 'Origin 不合法');
      }
      if (parsed.host !== req.headers.host) throw new HttpError(403, '拒绝跨站请求');
    }
  }

  function sourceList(rows) {
    return [
      { sourceId: 'direct', name: '直连', type: 'direct', enabled: true },
      ...rows.map((row) => ({ sourceId: row.id, name: row.name, type: row.type, enabled: Boolean(row.enabled) })),
    ];
  }

  function snapshot(windowKey = '15m') {
    const settings = store.getSettings();
    const rows = store.listUpstreams();
    const health = router.healthSnapshot(rows);
    const route = router.getRouteState(settings);
    const active = tracker.activeConnections();
    const metricSources = sourceList(rows);
    const metrics = buildMetrics(store, metricSources, windowKey, now());
    return {
      now: now(),
      route,
      settings: publicSettings(settings),
      upstreams: rows,
      health,
      metrics,
      live: active,
      connections: store.listConnections(80),
      clients: store.listClients(),
      traffic: Object.fromEntries(store.sourceTrafficTotals(0).map((row) => [row.sourceId, row])),
      events: store.listEvents(60),
      info: {
        name: 'RouteBeacon',
        version: runtime.version,
        startedAt: runtime.startedAt,
        bindings: runtime.bindings,
        lanAddresses: lanAddresses(),
        containerized: isContainerized(),
        dataDir: runtime.dataDir,
      },
    };
  }

  function validateManualSource(id) {
    if (!id || id === 'direct') return;
    if (!store.getUpstream(id)) throw new ValidationError('所选出口源不存在', 'manualSourceId');
  }

  async function handleApi(req, res, url) {
    const { method } = req;
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, name: 'RouteBeacon', version: runtime.version, time: now() });
      return;
    }
    if (method === 'GET' && pathname === '/api/auth/session') {
      const session = sessionOf(req);
      sendJson(res, 200, authResponse(session?.username ?? null));
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/login') {
      assertSameOrigin(req);
      const body = await readJson(req);
      const username = String(body.username ?? '');
      const password = String(body.password ?? '');
      const ip = clientIp(req);
      const nowMs = now();
      const record = loginFailures.get(ip);
      if (record?.lockedUntil && record.lockedUntil > nowMs) {
        const retry = Math.ceil((record.lockedUntil - nowMs) / 1000);
        throw new HttpError(429, `登录尝试过于频繁，请 ${retry} 秒后再试`);
      }
      const verified = username && password ? store.verifyUser(username, password) : null;
      if (!verified) {
        const next = record && nowMs - record.firstAt < 5 * 60_000 ? record : { failures: 0, firstAt: nowMs, lockedUntil: 0 };
        next.failures += 1;
        if (next.failures >= 8) next.lockedUntil = nowMs + 5 * 60_000;
        loginFailures.set(ip, next);
        throw new HttpError(401, '用户名或密码错误');
      }
      loginFailures.delete(ip);
      const token = newSessionToken();
      store.createSession(hashToken(token), verified, SESSION_TTL_MS);
      store.addEvent('auth', `管理员 ${verified} 登录`, { ip }, now());
      sendJson(res, 200, authResponse(verified), {
        'Set-Cookie': cookieHeader(token, Math.floor(SESSION_TTL_MS / 1000)) + (cookieSecure ? '; Secure' : ''),
      });
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      assertSameOrigin(req);
      const session = sessionOf(req);
      if (session) store.deleteSession(hashToken(session.token));
      sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${cookieSecure ? '; Secure' : ''}`,
      });
      return;
    }

    const session = sessionOf(req);
    if (!session) throw new HttpError(401, '请先登录');
    assertSameOrigin(req);

    if (method === 'GET' && pathname === '/api/snapshot') {
      const windowKey = url.searchParams.get('window') || '15m';
      if (!WINDOWS[windowKey]) throw new ValidationError('不支持的统计时间窗口', 'window');
      sendJson(res, 200, snapshot(windowKey));
      return;
    }
    if (method === 'GET' && pathname === '/api/route') {
      sendJson(res, 200, { route: router.getRouteState(), health: router.healthSnapshot() });
      return;
    }
    if (method === 'GET' && pathname === '/api/metrics') {
      const windowKey = url.searchParams.get('window') || '15m';
      if (!WINDOWS[windowKey]) throw new ValidationError('不支持的统计时间窗口', 'window');
      const rows = store.listUpstreams();
      sendJson(res, 200, buildMetrics(store, sourceList(rows), windowKey, now()));
      return;
    }
    if (method === 'POST' && pathname === '/api/probe/run') {
      monitor.trigger();
      sendJson(res, 200, { ok: true, message: '已触发一轮探测' });
      return;
    }
    if (method === 'GET' && pathname === '/api/upstreams') {
      sendJson(res, 200, { upstreams: store.listUpstreams() });
      return;
    }
    if (method === 'POST' && pathname === '/api/upstreams') {
      const input = validateUpstreamInput(await readJson(req));
      const upstream = store.createUpstream(input);
      router.resetSourceHealth(upstream.id);
      store.addEvent('config', `新增代理源「${upstream.name}」（${upstream.type.toUpperCase()} ${upstream.host}:${upstream.port}）`, { id: upstream.id }, now());
      monitor.reschedule();
      monitor.trigger();
      sendJson(res, 201, { upstream });
      return;
    }
    if (method === 'POST' && pathname === '/api/upstreams/reorder') {
      const body = await readJson(req);
      if (!Array.isArray(body.ids)) throw new ValidationError('ids 必须是数组', 'ids');
      const upstreams = store.reorderUpstreams(body.ids.map(String));
      store.addEvent('config', '已调整代理源优先级', null, now());
      monitor.reschedule();
      sendJson(res, 200, { upstreams });
      return;
    }
    const upstreamMatch = /^\/api\/upstreams\/([^/]+)(?:\/(test))?$/.exec(pathname);
    if (upstreamMatch) {
      const id = decodeURIComponent(upstreamMatch[1]);
      const isTest = upstreamMatch[2] === 'test';
      const existing = store.getUpstream(id, { withSecret: true });
      if (!existing) throw new HttpError(404, '代理源不存在');

      if (isTest && method === 'POST') {
        const result = await monitor.probeSourceNow(id);
        sendJson(res, 200, {
          result,
          health: router.healthSnapshot()[id] ?? null,
          route: router.getRouteState(),
        });
        return;
      }
      if (!isTest && method === 'PATCH') {
        const body = await readJson(req);
        const patch = validateUpstreamInput(body, { partial: true });
        if (Object.prototype.hasOwnProperty.call(patch, 'password')) {
          if (body.clearPassword === true) patch.password = '';
          else if (!patch.password) delete patch.password;
        }
        const upstream = store.updateUpstream(id, patch);
        const operationalChange = ['type', 'host', 'port', 'username', 'password', 'enabled']
          .some((key) => Object.prototype.hasOwnProperty.call(patch, key));
        if (operationalChange) router.resetSourceHealth(id);
        if (patch.enabled === false) {
          const current = store.getSettings();
          if (current.mode === 'manual' && current.manualSourceId === id) {
            store.saveSettings({ manualSourceId: 'direct' });
            store.addEvent('route', `代理源「${upstream.name}」已停用，手动路由切回直连`, null, now());
          }
        }
        store.addEvent('config', `更新代理源「${upstream.name}」`, { id, fields: Object.keys(patch) }, now());
        monitor.reschedule();
        if (operationalChange) monitor.trigger();
        sendJson(res, 200, { upstream });
        return;
      }
      if (!isTest && method === 'DELETE') {
        store.deleteUpstream(id);
        router.forgetSource(id);
        const current = store.getSettings();
        if (current.mode === 'manual' && current.manualSourceId === id) {
          store.saveSettings({ manualSourceId: 'direct' });
          store.addEvent('route', `代理源「${existing.name}」已删除，手动路由切回直连`, null, now());
        }
        store.addEvent('config', `删除代理源「${existing.name}」`, { id }, now());
        monitor.reschedule();
        sendJson(res, 200, { ok: true });
        return;
      }
    }
    if (method === 'PATCH' && pathname === '/api/settings') {
      const body = await readJson(req);
      const current = store.getSettings();
      const patch = validateSettingsPatch(body, current);
      if (Object.prototype.hasOwnProperty.call(patch, 'manualSourceId')) validateManualSource(patch.manualSourceId);
      const savePatch = { ...patch };
      delete savePatch.proxyPassword;
      if (patch.__newProxyPassword) savePatch.proxyPasswordHash = hashPassword(patch.__newProxyPassword);
      delete savePatch.__newProxyPassword;
      store.saveSettings(savePatch);
      const probeReset = ['probeUrl', 'probeTimeoutMs', 'failuresToDown', 'successesToUp'].some((key) => key in savePatch);
      if (probeReset) {
        router.resetSourceHealth('direct');
        for (const row of store.listUpstreams()) router.resetSourceHealth(row.id);
      }
      monitor.reschedule();
      if (probeReset || 'probeIntervalSec' in savePatch) monitor.trigger();
      store.addEvent('config', '系统设置已更新', { keys: Object.keys(savePatch).filter((key) => key !== 'proxyPasswordHash') }, now());
      sendJson(res, 200, { settings: store.getPublicSettings(), route: router.getRouteState() });
      return;
    }
    if (method === 'POST' && pathname === '/api/clients/label') {
      const body = await readJson(req);
      const ip = String(body.ip ?? '').trim();
      if (!ip) throw new ValidationError('缺少客户端 IP', 'ip');
      if (!store.labelClient(ip, String(body.label ?? ''))) throw new HttpError(404, '客户端不存在');
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/password') {
      const body = await readJson(req);
      const currentPassword = String(body.currentPassword ?? '');
      const newPassword = String(body.newPassword ?? '');
      if (newPassword.length < 8 || newPassword.length > 200) {
        throw new ValidationError('新密码长度需为 8–200 个字符', 'newPassword');
      }
      if (!store.verifyUser(session.username, currentPassword)) {
        throw new ValidationError('当前密码不正确', 'currentPassword');
      }
      store.setPassword(session.username, newPassword);
      store.addEvent('auth', `管理员 ${session.username} 修改了密码`, null, now());
      sendJson(res, 200, { ok: true, reloginRequired: true }, {
        'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${cookieSecure ? '; Secure' : ''}`,
      });
      return;
    }

    throw new HttpError(404, '接口不存在');
  }

  async function serveStatic(req, res, url) {
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      pathname = '';
    }
    if (pathname === '/') pathname = '/index.html';
    if (!STATIC_FILES.has(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const filePath = path.join(publicDir, pathname.slice(1));
    try {
      const info = await stat(filePath);
      if (!info.isFile()) throw new Error('not a file');
      const data = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://routebeacon.local');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await serveStatic(req, res, url);
      }
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      if (status >= 500) logger(`api ${req.method} ${url.pathname} failed: ${error?.stack || error}`);
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      const payload = { error: status >= 500 ? '服务器内部错误' : error.message };
      if (error?.field) payload.field = error.field;
      sendJson(res, status, payload);
    }
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 10_000;
  return server;
}
