import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { Router } from '../src/router.js';
import {
  ValidationError, validateSettingsPatch, validateUpstreamInput, publicUpstream, publicSettings,
} from '../src/models.js';
import { hashPassword, verifyPassword, hashToken, newSessionToken, generatePassword } from '../src/auth.js';
import { ipv6ToBuffer, parseAuthority, authorityFor } from '../src/dialer.js';
import { buildMetrics } from '../src/metrics.js';

function memoryStore(now = () => Date.now()) {
  const store = new Store(':memory:', { now });
  return store;
}

test('password hashing verifies the right password and rejects wrong ones', () => {
  const encoded = hashPassword('s3cret-密码');
  assert.match(encoded, /^scrypt\$[0-9a-f]+\$[0-9a-f]+$/);
  assert.equal(verifyPassword('s3cret-密码', encoded), true);
  assert.equal(verifyPassword('wrong', encoded), false);
  assert.equal(verifyPassword('x', 'invalid'), false);
  assert.notEqual(hashPassword('same'), hashPassword('same'));
  assert.equal(generatePassword(20).length, 20);
  assert.notEqual(newSessionToken(), newSessionToken());
  assert.equal(hashToken('x').length, 64);
});

test('upstream input validation normalizes and rejects invalid values', () => {
  assert.deepEqual(validateUpstreamInput({ name: ' 家里的PC ', type: 'http', host: ' 192.168.1.10 ', port: '7890', enabled: true }), {
    name: '家里的PC', type: 'http', host: '192.168.1.10', port: 7890, enabled: true, username: '', password: '',
  });
  assert.throws(() => validateUpstreamInput({ name: 'x', type: 'ftp', host: 'a', port: 1 }), /只能是 http 或 socks5/);
  assert.throws(() => validateUpstreamInput({ name: 'x', type: 'http', host: 'http://a', port: 1 }), /不要包含协议和端口/);
  assert.throws(() => validateUpstreamInput({ name: 'x', type: 'http', host: 'a', port: 70000 }), /1–65535/);
  assert.throws(() => validateUpstreamInput({}, { partial: false }), ValidationError);
  assert.deepEqual(validateUpstreamInput({ enabled: false }, { partial: true }), { enabled: false });
});

test('settings validation enforces probe ordering and proxy auth prerequisites', () => {
  const current = { mode: 'auto', manualSourceId: 'direct', strategy: 'priority', directFallback: true, probeUrl: 'https://example.com/', probeIntervalSec: 10, probeTimeoutMs: 4000, connectTimeoutMs: 6000, failuresToDown: 2, successesToUp: 2, idleTimeoutSec: 300, proxyAuthRequired: false, proxyUsername: '', proxyPasswordHash: '' };
  assert.deepEqual(validateSettingsPatch({ mode: 'manual', manualSourceId: 'direct', strategy: 'lowest_latency' }, current), { mode: 'manual', manualSourceId: 'direct', strategy: 'lowest_latency' });
  assert.throws(() => validateSettingsPatch({ probeIntervalSec: 2, probeTimeoutMs: 2000 }, current), /探测超时应小于探测间隔/);
  assert.throws(() => validateSettingsPatch({ mode: 'manual', manualSourceId: '' }, current), /必须选择一个出口源/);
  assert.throws(() => validateSettingsPatch({ probeUrl: 'ftp://example.com' }, current), /只支持 http\/https/);
  assert.throws(() => validateSettingsPatch({ failuresToDown: 0 }, current), /1–20/);
  assert.throws(() => validateSettingsPatch({ proxyAuthRequired: true }, current), /请先设置代理用户名和密码/);
  const withNewPassword = validateSettingsPatch({ proxyAuthRequired: true, proxyUsername: 'lan', proxyPassword: 'pw' }, current);
  assert.equal(withNewPassword.__newProxyPassword, 'pw');
  assert.equal(validateSettingsPatch({ proxyUsername: 'lan', proxyAuthRequired: true }, { ...current, proxyPasswordHash: 'hash' }).proxyAuthRequired, true);
  const pub = publicSettings({ ...current, proxyPasswordHash: 'secret-hash' });
  assert.equal('proxyPasswordHash' in pub, false);
  assert.equal(pub.proxyAuthConfigured, true);
  assert.equal('password' in publicUpstream({ id: 'a', name: 'a', type: 'http', host: 'h', port: 1, password: 'secret', enabled: 1 }), false);
});

test('dialer helpers handle IPv6, authorities and embedded IPv4', () => {
  assert.equal(ipv6ToBuffer('2001:db8::1').toString('hex'), '20010db8000000000000000000000001');
  assert.equal(ipv6ToBuffer('::1').toString('hex'), '00000000000000000000000000000001');
  assert.equal(ipv6ToBuffer('::ffff:192.0.2.128').toString('hex'), '00000000000000000000ffffc0000280');
  assert.throws(() => ipv6ToBuffer('1::2::3'));
  assert.deepEqual(parseAuthority('example.com:443'), { host: 'example.com', port: 443 });
  assert.deepEqual(parseAuthority('[2001:db8::1]:8443'), { host: '2001:db8::1', port: 8443 });
  assert.deepEqual(parseAuthority('example.com'), { host: 'example.com', port: 443 });
  assert.throws(() => parseAuthority('2001:db8::1'));
  assert.equal(authorityFor('::1', 8080), '[::1]:8080');
});

test('router requires consecutive probe successes and failures before changing health and route', () => {
  let now = 1_000_000;
  const store = memoryStore(() => now);
  store.saveSettings({ probeIntervalSec: 30, probeTimeoutMs: 1000, successesToUp: 2, failuresToDown: 2, directFallback: true });
  const row = store.createUpstream({ name: 'PC代理', type: 'http', host: '127.0.0.1', port: 7890, enabled: true });
  const router = new Router(store, { now: () => now });
  assert.equal(router.healthSnapshot()[row.id].healthy, false);
  assert.equal(router.getRouteState().sourceId, 'direct');

  router.recordProbe(row.id, { ok: true, latencyMs: 30.5, statusCode: 204, ts: now });
  assert.equal(router.healthSnapshot()[row.id].healthy, false);
  assert.equal(router.healthSnapshot()[row.id].lastLatencyMs, 30.5);
  assert.equal(router.getRouteState().sourceId, 'direct');

  now += 30_000;
  router.recordProbe(row.id, { ok: true, latencyMs: 20, statusCode: 204, ts: now });
  assert.equal(router.healthSnapshot()[row.id].healthy, true);
  assert.equal(router.getRouteState().sourceId, row.id);
  assert.equal(router.getRouteState().name, 'PC代理');

  now += 30_000;
  router.recordProbe(row.id, { ok: false, error: '连接超时', ts: now });
  assert.equal(router.healthSnapshot()[row.id].healthy, true);
  assert.equal(router.getRouteState().sourceId, row.id);

  now += 30_000;
  router.recordProbe(row.id, { ok: false, error: '连接超时', ts: now });
  assert.equal(router.healthSnapshot()[row.id].healthy, false);
  assert.equal(router.getRouteState().sourceId, 'direct');
  assert.equal(router.healthSnapshot()[row.id].lastLatencyMs, null);
  const routeEvents = store.listEvents(20).filter((event) => event.type === 'route');
  assert.ok(routeEvents.length >= 3);
});

test('route strategies, manual mode and direct fallback policy', () => {
  const store = memoryStore();
  store.saveSettings({ successesToUp: 1, failuresToDown: 1, directFallback: false });
  const a = store.createUpstream({ name: 'A', type: 'socks5', host: '127.0.0.1', port: 1080, enabled: true });
  const b = store.createUpstream({ name: 'B', type: 'http', host: '127.0.0.1', port: 8080, enabled: true });
  const disabled = store.createUpstream({ name: 'C', type: 'http', host: '127.0.0.1', port: 8081, enabled: false });
  const router = new Router(store);
  router.recordProbe(a.id, { ok: true, latencyMs: 80 });
  router.recordProbe(b.id, { ok: true, latencyMs: 20 });
  router.recordProbe(disabled.id, { ok: true, latencyMs: 5 });
  assert.equal(router.getRouteState().sourceId, a.id);
  store.saveSettings({ strategy: 'lowest_latency' });
  assert.equal(router.getRouteState().sourceId, b.id);
  // With no-direct fallback, an outage of all upstreams yields no candidate rather than leaking direct traffic.
  store.saveSettings({ directFallback: false });
  router.recordProbe(a.id, { ok: false, error: 'down' });
  router.recordProbe(b.id, { ok: false, error: 'down' });
  assert.equal(router.getRouteState().sourceId, 'none');
  assert.deepEqual(router.buildCandidates(), []);
  store.saveSettings({ directFallback: true });
  assert.equal(router.getRouteState().sourceId, 'direct');
  // Manual mode never silently falls back.
  store.saveSettings({ mode: 'manual', manualSourceId: a.id });
  assert.deepEqual(router.buildCandidates().map((s) => s.id), [a.id]);
  router.recordProbe(a.id, { ok: false, error: 'down' });
  assert.equal(router.getRouteState().sourceId, a.id);
  store.deleteUpstream(a.id);
  router.forgetSource(a.id);
  assert.equal(router.getRouteState().sourceId, 'none');
});

test('metrics aggregate samples into aligned buckets with success rate and latency', () => {
  const bucketMs = 15_000;
  const aligned = 999_990_000;
  const now = aligned + 10_000;
  const store = memoryStore(() => now);
  const sources = [{ sourceId: 'direct', name: '直连' }, { sourceId: 'u1', name: '上游' }];
  store.addProbeSample({ ts: aligned + 1000, sourceId: 'direct', ok: true, latencyMs: 10, statusCode: 204 });
  store.addProbeSample({ ts: aligned + 2000, sourceId: 'direct', ok: true, latencyMs: 30, statusCode: 204 });
  store.addProbeSample({ ts: aligned + 3000, sourceId: 'direct', ok: false, latencyMs: null, statusCode: null, error: 'x' });
  store.addProbeSample({ ts: aligned + 4000, sourceId: 'u1', ok: true, latencyMs: 100, statusCode: 204 });
  store.addProbeSample({ ts: aligned - 3 * 86400_000, sourceId: 'direct', ok: false, latencyMs: null, statusCode: null, error: 'old' });
  const metrics = buildMetrics(store, sources, '15m', now);
  assert.equal(metrics.window, '15m');
  assert.equal(metrics.sources.length, 2);
  const direct = metrics.sources.find((item) => item.sourceId === 'direct');
  assert.equal(direct.samples, 3);
  assert.equal(direct.okSamples, 2);
  assert.equal(direct.successRate, 66.7);
  assert.equal(direct.avgLatencyMs, 20);
  assert.equal(direct.minLatencyMs, 10);
  assert.equal(direct.maxLatencyMs, 30);
  const lastPoint = direct.points.at(-1);
  assert.equal(lastPoint.samples, 3);
  assert.equal(lastPoint.successRate, 66.7);
  assert.equal(direct.points.length, 60);
  const u1 = metrics.sources.find((item) => item.sourceId === 'u1');
  assert.equal(u1.samples, 1);
  assert.equal(u1.points.at(-1).avgLatencyMs, 100);
  assert.equal(buildMetrics(store, sources, 'nope', now), null);
});

test('store persists sessions, upstream secrets and client labels', () => {
  const store = memoryStore();
  assert.equal(store.hasUsers(), false);
  store.createUser('admin', 'password-123');
  assert.equal(store.hasUsers(), true);
  assert.equal(store.verifyUser('admin', 'password-123'), 'admin');
  assert.equal(store.verifyUser('admin', 'bad'), null);
  assert.equal(store.verifyUser('ghost', 'password-123'), null);
  store.createSession(hashToken('tok'), 'admin', 60_000);
  assert.equal(store.getSession(hashToken('tok')), 'admin');
  store.deleteSession(hashToken('tok'));
  assert.equal(store.getSession(hashToken('tok')), null);
  const row = store.createUpstream({ name: 'X', type: 'socks5', host: '10.0.0.2', port: 1080, username: 'u', password: 'top-secret', enabled: true });
  assert.equal(store.getUpstream(row.id).hasPassword, true);
  assert.equal('password' in store.getUpstream(row.id), false);
  assert.equal(store.getUpstream(row.id, { withSecret: true }).password, 'top-secret');
  store.touchClient({ ip: '::ffff:192.168.1.9', protocol: 'http', target: 'a:80', ts: 1 });
  store.touchClient({ ip: '::ffff:192.168.1.9', protocol: 'socks5', target: 'b:443', ts: 2 });
  store.addClientTraffic('::ffff:192.168.1.9', 10, 20);
  assert.equal(store.labelClient('::ffff:192.168.1.9', '手机'), true);
  const client = store.listClients()[0];
  assert.equal(client.label, '手机');
  assert.equal(client.connections, 2);
  assert.equal(client.bytesDown, 20);
  store.addEvent('test', 'hello', { a: 1 });
  assert.deepEqual(store.listEvents()[0].data, { a: 1 });
  store.close();
});
