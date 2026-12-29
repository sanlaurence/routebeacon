import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { startRouteBeacon } from '../src/index.js';
import { Store } from '../src/db.js';
import {
  sleep, waitFor, createTarget, createFakeHttpProxy, createFakeSocksProxy, makeTempDir, removeTempDir,
  proxyRequest, socksConnect, openConnectTunnel, readSocketAll, login, apiClient,
} from './helpers.js';

const packageVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

function parseRawHttp(raw) {
  const split = raw.indexOf('\r\n\r\n');
  const head = split >= 0 ? raw.slice(0, split) : raw;
  const body = split >= 0 ? raw.slice(split + 4) : '';
  const status = Number(head.split('\r\n', 1)[0].split(' ')[1]);
  return { status, head, body };
}

async function socksHttpRequest(proxyPort, target, pathname, auth = {}) {
  const { socket } = await socksConnect(proxyPort, target.host, target.port, auth);
  const reading = readSocketAll(socket);
  socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${target.host}:${target.port}\r\nConnection: close\r\n\r\n`);
  const raw = await reading;
  socket.destroy();
  return parseRawHttp(raw);
}

test('RouteBeacon end-to-end: auth, API, HTTP/SOCKS5 proxies, routing, failover, stats', { timeout: 120_000 }, async () => {
  const targetA = await createTarget('A');
  const targetB = await createTarget('B');
  const httpUpstream = await createFakeHttpProxy('fake-http', { auth: { username: 'u1', password: 'p1' } });
  const socksUpstream = await createFakeSocksProxy('fake-socks', { auth: { username: 'u2', password: 'p2' } });
  const dataDir = await makeTempDir();
  const dbPath = path.join(dataDir, 'routebeacon.db');
  const seed = new Store(dbPath);
  seed.saveSettings({
    probeUrl: `${targetA.url}/health`,
    probeIntervalSec: 2,
    probeTimeoutMs: 600,
    connectTimeoutMs: 1200,
    failuresToDown: 1,
    successesToUp: 1,
    idleTimeoutSec: 30,
    proxyAuthRequired: false,
    mode: 'auto',
    strategy: 'priority',
    directFallback: true,
  });
  seed.close();

  let app;
  const adminPassword = 'test-password-123';
  try {
    app = await startRouteBeacon({
      config: {
        bindHost: '127.0.0.1', adminHost: '127.0.0.1', httpHost: '127.0.0.1', socksHost: '127.0.0.1',
        adminPort: 0, httpPort: 0, socksPort: 0, dataDir, adminUsername: 'admin',
        adminPassword, cookieSecure: false, retentionDays: 14,
      },
      quiet: true,
    });
    const adminPort = app.runtime.bindings.adminPort;
    const httpPort = app.runtime.bindings.httpPort;
    const socksPort = app.runtime.bindings.socksPort;
    assert.ok(adminPort > 0 && httpPort > 0 && socksPort > 0);
    const baseUrl = `http://127.0.0.1:${adminPort}`;
    await waitFor(() => {
      const route = app.router.getRouteState();
      return app.router.healthSnapshot().direct?.healthy && route.sourceId === 'direct';
    }, { label: 'initial direct health and route', timeoutMs: 5000 });

    // ---- Public/API authentication and CSRF basics ----
    let response = await fetch(`${baseUrl}/api/snapshot`);
    assert.equal(response.status, 401);
    response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: adminPassword }),
    });
    assert.equal(response.status, 403, 'login requires the same-origin header');
    const badLogin = await login(baseUrl, 'admin', 'wrong-password');
    assert.equal(badLogin.response.status, 401);
    const goodLogin = await login(baseUrl, 'admin', adminPassword);
    assert.equal(goodLogin.response.status, 200);
    assert.equal(goodLogin.data.authenticated, true);
    assert.match(goodLogin.cookie, /^rb_session=/);
    let api = apiClient(baseUrl, goodLogin.cookie);

    response = await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: goodLogin.cookie } });
    assert.equal((await response.json()).username, 'admin');

    const snap0 = await api('/api/snapshot');
    assert.equal(snap0.status, 200);
    assert.equal(snap0.data.settings.mode, 'auto');
    assert.equal('proxyPasswordHash' in snap0.data.settings, false);
    assert.equal(snap0.data.route.sourceId, 'direct');
    assert.equal(snap0.data.upstreams.length, 0);
    assert.equal(snap0.data.info.version, packageVersion);
        assert.ok(Array.isArray(snap0.data.info.lanAddresses));
        assert.equal(typeof snap0.data.info.containerized, 'boolean');
    assert.equal((await api('/api/snapshot?window=bogus')).status, 400);
    assert.equal((await api('/api/auth/password', { method: 'POST', body: { currentPassword: 'x', newPassword: '123' } })).status, 400);

    // ---- Upstream CRUD and validation ----
    const invalid = await api('/api/upstreams', { method: 'POST', body: { name: '坏', type: 'http', host: '127.0.0.1', port: 70000 } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.field, 'port');

    const created1 = await api('/api/upstreams', {
      method: 'POST',
      body: { name: '电脑 HTTP 代理', type: 'http', host: httpUpstream.host, port: httpUpstream.port, username: 'u1', password: 'p1', enabled: true },
    });
    assert.equal(created1.status, 201);
    const u1 = created1.data.upstream;
    assert.equal(u1.hasPassword, true);
    assert.equal('password' in u1, false);

    const created2 = await api('/api/upstreams', {
      method: 'POST',
      body: { name: '路由器 SOCKS5', type: 'socks5', host: socksUpstream.host, port: socksUpstream.port, username: 'u2', password: 'p2', enabled: true },
    });
    assert.equal(created2.status, 201);
    const u2 = created2.data.upstream;

    try {
      await waitFor(() => {
        const health = app.router.healthSnapshot();
        return health[u1.id]?.healthy && health[u2.id]?.healthy && app.router.getRouteState().sourceId === u1.id;
      }, { label: 'both upstreams healthy and priority route on HTTP upstream' });
    } catch (error) {
      console.error('DEBUG health', JSON.stringify(app.router.healthSnapshot()), 'route', JSON.stringify(app.router.getRouteState()), 'httpState', JSON.stringify(httpUpstream.state), 'socksState', JSON.stringify(socksUpstream.state));
      throw error;
    }

    // Upstream credentials must be sealed from normal GET responses.
    const list = await api('/api/upstreams');
    assert.equal(list.status, 200);
    assert.equal(list.data.upstreams.length, 2);
    assert.equal(JSON.stringify(list.data).includes('"p1"'), false);
    assert.equal(JSON.stringify(list.data).includes('"p2"'), false);

    // A CSRF header/origin mismatch is rejected even with a valid cookie.
    response = await fetch(`${baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { Cookie: goodLogin.cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'RouteBeacon', Origin: 'http://evil.example' },
      body: JSON.stringify({ strategy: 'lowest_latency' }),
    });
    assert.equal(response.status, 403);

    // ---- HTTP proxy through an authenticated HTTP upstream (absolute-form forwarding) ----
    const targetAHitsBefore = targetA.state.hits;
    const plain = await proxyRequest({
      proxyPort: httpPort,
      targetUrl: `${targetA.url}/echo?from=gateway`,
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'Proxy-Connection': 'keep-alive', 'X-Custom': 'kept' },
      body: 'hello-routebeacon',
    });
    assert.equal(plain.status, 200);
    const plainJson = JSON.parse(plain.body);
    assert.equal(plainJson.target, 'A');
    assert.equal(plainJson.method, 'POST');
    assert.equal(plainJson.url, '/echo?from=gateway');
    assert.equal(plainJson.body, 'hello-routebeacon');
    assert.equal(plainJson.headers['x-custom'], 'kept');
    assert.equal(plainJson.headers['x-via-upstream'], 'fake-http');
    assert.equal(plain.headers['x-target'], 'A');
    assert.equal(httpUpstream.state.forwardHits, 1);
    assert.equal(httpUpstream.state.unauthorized, 0);
    assert.equal(targetA.state.hits, targetAHitsBefore + 1);

    // ---- HTTP CONNECT through the same HTTP upstream ----
    const connectBefore = httpUpstream.state.connectHits;
    const tunnel = await openConnectTunnel(httpPort, `${targetA.host}:${targetA.port}`);
    assert.match(tunnel.response, /^HTTP\/1\.1 200/);
    const tunnelReading = readSocketAll(tunnel.socket);
    tunnel.socket.write(`GET /connect-tunnel HTTP/1.1\r\nHost: ${targetA.host}:${targetA.port}\r\nConnection: close\r\n\r\n`);
    const tunnelParsed = parseRawHttp(await tunnelReading);
    tunnel.socket.destroy();
    assert.equal(tunnelParsed.status, 200);
    assert.equal(JSON.parse(tunnelParsed.body).url, '/connect-tunnel');
    assert.equal(httpUpstream.state.connectHits, connectBefore + 1);

    // ---- SOCKS5 inbound through the active HTTP upstream ----
    const socksConnectBefore = httpUpstream.state.connectHits;
    const throughSocks = await socksHttpRequest(socksPort, targetA, '/from-socks5-inbound');
    assert.equal(throughSocks.status, 200);
    assert.equal(JSON.parse(throughSocks.body).url, '/from-socks5-inbound');
    assert.equal(httpUpstream.state.connectHits, socksConnectBefore + 1);

    // ---- Manual SOCKS5 upstream routing with inbound HTTP and inbound SOCKS5 ----
    const manual2 = await api('/api/settings', { method: 'PATCH', body: { mode: 'manual', manualSourceId: u2.id } });
    assert.equal(manual2.status, 200);
    assert.equal(manual2.data.route.sourceId, u2.id);
    const socksBefore = socksUpstream.state.connectHits;
    const viaSocksUp = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetB.url}/via-socks-upstream` });
    assert.equal(viaSocksUp.status, 200);
    const viaSocksJson = JSON.parse(viaSocksUp.body);
    assert.equal(viaSocksJson.target, 'B');
    assert.equal(viaSocksJson.headers['x-via-upstream'], undefined);
    assert.equal(socksUpstream.state.connectHits, socksBefore + 1);
    const inboundOutboundSocks = await socksHttpRequest(socksPort, targetB, '/socks5-double');
    assert.equal(inboundOutboundSocks.status, 200);
    assert.equal(JSON.parse(inboundOutboundSocks.body).target, 'B');
    assert.equal(socksUpstream.state.connectHits, socksBefore + 2);

    // ---- Manual direct routing bypasses upstreams ----
    const manualDirect = await api('/api/settings', { method: 'PATCH', body: { mode: 'manual', manualSourceId: 'direct' } });
    assert.equal(manualDirect.status, 200);
    assert.equal(manualDirect.data.route.sourceId, 'direct');
    const socksBeforeDirect = socksUpstream.state.connectHits;
    const directResponse = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetB.url}/direct-manual` });
    assert.equal(directResponse.status, 200);
    assert.equal(JSON.parse(directResponse.body).target, 'B');
    assert.equal(socksUpstream.state.connectHits, socksBeforeDirect);
    assert.equal((await api('/api/settings', { method: 'PATCH', body: { manualSourceId: 'does-not-exist' } })).status, 400);

    // ---- Manual upstream probe endpoint and bad-upstream handling ----
    const probeOk = await api(`/api/upstreams/${u1.id}/test`, { method: 'POST' });
    assert.equal(probeOk.status, 200);
    assert.equal(probeOk.data.result.ok, true);
    assert.equal(probeOk.data.health.healthy, true);
    const badCreated = await api('/api/upstreams', {
      method: 'POST',
      body: { name: '离线源', type: 'http', host: '127.0.0.1', port: 1, enabled: false },
    });
    assert.equal(badCreated.status, 201);
    const badId = badCreated.data.upstream.id;
    const probeBad = await api(`/api/upstreams/${badId}/test`, { method: 'POST' });
    assert.equal(probeBad.status, 200);
    assert.equal(probeBad.data.result.ok, false);
    assert.equal(probeBad.data.health.healthy, false);
    assert.ok(probeBad.data.result.latencyMs >= 0);
    assert.equal((await api(`/api/upstreams/${badId}`, { method: 'PATCH', body: { enabled: false } })).status, 200);
    assert.equal((await api(`/api/upstreams/${badId}`, { method: 'DELETE' })).status, 200);
    assert.equal((await api('/api/upstreams/nope/test', { method: 'POST' })).status, 404);

    // ---- Reorder + disable falls back from manual target; unknown ids rejected ----
    assert.equal((await api('/api/upstreams/reorder', { method: 'POST', body: { ids: [u2.id, u1.id] } })).status, 200);
    assert.equal((await api('/api/upstreams/reorder', { method: 'POST', body: { ids: 'bad' } })).status, 400);
    assert.equal((await api('/api/settings', { method: 'PATCH', body: { mode: 'manual', manualSourceId: u1.id } })).status, 200);
    assert.equal((await api(`/api/upstreams/${u1.id}`, { method: 'PATCH', body: { enabled: false } })).status, 200);
    let current = await api('/api/route');
    assert.equal(current.data.route.sourceId, 'direct', 'disabling the manual source switches safely to direct');
    assert.equal((await api(`/api/upstreams/${u1.id}`, { method: 'PATCH', body: { enabled: true } })).status, 200);

    // ---- Automatic failover: priority order u2, then u1; drop to direct when all are down ----
    assert.equal((await api('/api/settings', { method: 'PATCH', body: { mode: 'auto', strategy: 'priority', directFallback: true } })).status, 200);
    await waitFor(() => app.router.healthSnapshot()[u2.id]?.healthy && app.router.healthSnapshot()[u1.id]?.healthy
      && app.router.getRouteState().sourceId === u2.id, { label: 'priority after reorder selects SOCKS5 upstream' });
    const viaReordered = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetA.url}/priority-u2` });
    assert.equal(viaReordered.status, 200);
    assert.equal(JSON.parse(viaReordered.body).target, 'A');

    await socksUpstream.close();
    await waitFor(() => app.router.getRouteState().sourceId === u1.id, { label: 'failover from u2 to u1', timeoutMs: 6000 });
    const fallback1 = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetA.url}/fallback-u1` });
    assert.equal(fallback1.status, 200);
    assert.equal(JSON.parse(fallback1.body).headers['x-via-upstream'], 'fake-http');

    await httpUpstream.close();
    await waitFor(() => app.router.getRouteState().sourceId === 'direct', { label: 'fallback to direct when all upstreams fail', timeoutMs: 6000 });
    const fallbackDirect = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetA.url}/fallback-direct` });
    assert.equal(fallbackDirect.status, 200);
    assert.equal(JSON.parse(fallbackDirect.body).target, 'A');
    let events = app.store.listEvents(80);
    assert.ok(events.some((event) => event.type === 'route' && /→/.test(event.message)), 'route change events recorded');

    // Manual mode never falls back to another source, even when directFallback is enabled.
    assert.equal((await api('/api/settings', { method: 'PATCH', body: { mode: 'manual', manualSourceId: u2.id } })).status, 200);
    const targetBHitsBeforeNoFallback = targetB.state.hits;
    const manualDead = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetB.url}/must-not-hit` });
    assert.equal(manualDead.status, 502);
    assert.equal(targetB.state.hits, targetBHitsBeforeNoFallback);

    // ---- Inbound proxy authentication (HTTP 407 and SOCKS5 user/pass) ----
    assert.equal((await api('/api/settings', { method: 'PATCH', body: { mode: 'manual', manualSourceId: 'direct', proxyAuthRequired: true, proxyUsername: 'lan', proxyPassword: 'lan-secret' } })).status, 200);
    current = await api('/api/snapshot');
    assert.equal(current.data.settings.proxyAuthRequired, true);
    assert.equal(current.data.settings.proxyUsername, 'lan');
    assert.equal('proxyPasswordHash' in current.data.settings, false);

    const noAuth = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetB.url}/auth-required` });
    assert.equal(noAuth.status, 407);
    assert.match(noAuth.headers['proxy-authenticate'], /^Basic /);
    const wrongAuth = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetB.url}/auth-required`, headers: { 'Proxy-Authorization': `Basic ${Buffer.from('lan:wrong').toString('base64')}` } });
    assert.equal(wrongAuth.status, 407);
    const okAuth = await proxyRequest({ proxyPort: httpPort, targetUrl: `${targetB.url}/auth-ok`, headers: { 'Proxy-Authorization': `Basic ${Buffer.from('lan:lan-secret').toString('base64')}` } });
    assert.equal(okAuth.status, 200);
    assert.equal(JSON.parse(okAuth.body).url, '/auth-ok');

    await assert.rejects(() => socksConnect(socksPort, targetB.host, targetB.port, {}), (error) => error.code === 'SOCKS_NO_ACCEPTABLE_METHODS');
    await assert.rejects(() => socksConnect(socksPort, targetB.host, targetB.port, { username: 'lan', password: 'wrong' }), (error) => error.code === 'SOCKS_AUTH_FAILED');
    const socksAuthOk = await socksHttpRequest(socksPort, targetB, '/socks-auth-ok', { username: 'lan', password: 'lan-secret' });
    assert.equal(socksAuthOk.status, 200);
    assert.equal(JSON.parse(socksAuthOk.body).url, '/socks-auth-ok');
    const connectNoAuth = await openConnectTunnel(httpPort, `${targetB.host}:${targetB.port}`);
    assert.match(connectNoAuth.response, /^HTTP\/1\.1 407/);
    connectNoAuth.socket.destroy();
    const connectAuth = await openConnectTunnel(httpPort, `${targetB.host}:${targetB.port}`, { proxyAuth: { username: 'lan', password: 'lan-secret' } });
    assert.match(connectAuth.response, /^HTTP\/1\.1 200/);
    connectAuth.socket.destroy();

    // ---- Observability: metrics, connections, clients, labels ----
    await waitFor(async () => {
      const snap = await api('/api/snapshot?window=15m');
      const m = snap.data.metrics;
      return m && m.sources.some((source) => source.sourceId === u1.id && source.samples > 0)
        && m.sources.some((source) => source.sourceId === u2.id && source.samples > 0)
        && m.sources.find((source) => source.sourceId === 'direct')?.samples > 0;
    }, { label: 'probe samples in metrics' });
    const snapStats = await api('/api/snapshot?window=15m');
    assert.equal(snapStats.status, 200);
    const metricDirect = snapStats.data.metrics.sources.find((source) => source.sourceId === 'direct');
    assert.equal(metricDirect.points.length, 60);
    assert.ok(metricDirect.successRate > 0);
    assert.ok(Array.isArray(snapStats.data.connections) && snapStats.data.connections.length > 0);
    assert.ok(snapStats.data.traffic.direct.connections > 0);
    assert.ok(snapStats.data.traffic[u1.id].connections > 0);
    assert.ok(snapStats.data.traffic[u2.id].connections > 0);
    assert.ok(snapStats.data.clients.some((client) => client.ip === '127.0.0.1' && client.connections > 0));
    assert.equal((await api('/api/clients/label', { method: 'POST', body: { ip: '127.0.0.1', label: '本机测试' } })).status, 200);
    assert.equal((await api('/api/clients/label', { method: 'POST', body: { ip: '203.0.113.99', label: 'x' } })).status, 404);
    assert.equal((await api('/api/clients/label', { method: 'POST', body: { ip: '' } })).status, 400);
    const snapLabeled = await api('/api/snapshot');
    assert.equal(snapLabeled.data.clients.find((client) => client.ip === '127.0.0.1').label, '本机测试');
    assert.ok(snapLabeled.data.events.length > 0);
    assert.ok(snapLabeled.data.health.direct.healthy);
    assert.equal((await api('/api/probe/run', { method: 'POST' })).status, 200);
    assert.equal((await api('/api/metrics?window=1h')).status, 200);
    assert.equal((await api('/api/auth/session')).data.username, 'admin');
    assert.equal((await api('/api/nope')).status, 404);

    // ---- Password change invalidates sessions; old credentials fail, new credentials work ----
    const wrongCurrent = await api('/api/auth/password', { method: 'POST', body: { currentPassword: 'nope', newPassword: 'new-password-456' } });
    assert.equal(wrongCurrent.status, 400);
    assert.equal(wrongCurrent.data.field, 'currentPassword');
    const changed = await api('/api/auth/password', { method: 'POST', body: { currentPassword: adminPassword, newPassword: 'new-password-456' } });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.reloginRequired, true);
    assert.equal((await api('/api/snapshot')).status, 401);
    assert.equal((await login(baseUrl, 'admin', adminPassword)).response.status, 401);
    const relogin = await login(baseUrl, 'admin', 'new-password-456');
    assert.equal(relogin.response.status, 200);
    api = apiClient(baseUrl, relogin.cookie);
    assert.equal((await api('/api/auth/logout', { method: 'POST' })).status, 200);
    assert.equal((await api('/api/snapshot')).status, 401);
    assert.equal((await api('/api/auth/session')).data.authenticated, false);
  } finally {
    if (app) await app.close().catch(() => {});
    await socksUpstream.close().catch(() => {});
    await httpUpstream.close().catch(() => {});
    await targetA.close().catch(() => {});
    await targetB.close().catch(() => {});
    await sleep(50);
    await removeTempDir(dataDir).catch(() => {});
  }
});
