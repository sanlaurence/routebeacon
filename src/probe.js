import net from 'node:net';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';
import { dialThroughSource } from './dialer.js';

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`探测超时（${ms}ms）`));
    }, Math.max(1, ms));
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function waitForConnect(socket, isTls, ms) {
  return withTimeout(new Promise((resolve, reject) => {
    const event = isTls ? 'secureConnect' : 'connect';
    // `connect` may already have fired for a raw socket before TLS wrapping only emits secureConnect.
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      socket.removeListener(event, onEvent);
      socket.removeListener('error', onError);
    };
    socket.once(event, onEvent);
    socket.once('error', onError);
  }), ms, () => socket.destroy());
}

/**
 * Executes a single HTTP(S) GET through the provided source and measures time-to-first-response-byte.
 * Any 2xx/3xx response counts as reachable; transport errors, timeouts and 4xx/5xx count as failure.
 */
export async function probeThroughSource(source, probeUrl, { timeoutMs = 4000 } = {}) {
  const started = performance.now();
  let socket = null;
  let timer = null;
  let phase = 'connect';
  try {
    const url = new URL(probeUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('探测地址只支持 http/https');
    let host = url.hostname;
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    const isTls = url.protocol === 'https:';
    const port = url.port ? Number(url.port) : isTls ? 443 : 80;
    const deadline = Date.now() + timeoutMs;
    const remaining = () => deadline - Date.now();

    const tunnel = await dialThroughSource(source, host, port, { timeoutMs });
    socket = tunnel.socket;
    if (isTls) {
      phase = 'tls';
      socket = tls.connect({
        socket: tunnel.socket,
        servername: net.isIP(host) ? undefined : host,
        ALPNProtocols: ['http/1.1'],
        rejectUnauthorized: true,
      });
      await waitForConnect(socket, true, Math.max(1, remaining()));
    } else {
      // dialThroughSource resolves only after TCP connect, so the transport is already established.
      if (tunnel.head?.length) throw new Error('探测连接返回了意外的预读数据');
    }

    phase = 'response';
    const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    const path = `${url.pathname || '/'}${url.search || ''}`;
    const response = await new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const done = (error, value) => {
        cleanup();
        if (error) reject(error);
        else resolve(value);
      };
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n\r\n');
        const firstLineEnd = buffer.indexOf('\r\n');
        if (firstLineEnd >= 0 || buffer.length > 16384) {
          const line = buffer.subarray(0, firstLineEnd >= 0 ? firstLineEnd : buffer.length).toString('latin1').split('\r\n', 1)[0];
          const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(line);
          if (!match) return done(new Error('探测响应不是合法的 HTTP 响应'));
          done(null, { statusCode: Number(match[1]), haveFullHead: end >= 0 });
        } else if (buffer.length > 16384) {
          done(new Error('探测响应头过大'));
        }
      };
      const onEnd = () => done(new Error('探测响应在返回状态行前结束'));
      const onError = (error) => done(error);
      const onTimer = () => done(new Error(`探测超时（${timeoutMs}ms）`));
      const cleanup = () => {
        socket.removeListener('data', onData);
        socket.removeListener('end', onEnd);
        socket.removeListener('error', onError);
        socket.removeListener('close', onEnd);
        clearTimeout(timer);
      };
      socket.on('data', onData);
      socket.once('end', onEnd);
      socket.once('error', onError);
      socket.once('close', onEnd);
      // Handshake readers pause the socket before detaching; resume so the probe response can flow.
      socket.resume();
      timer = setTimeout(onTimer, Math.max(1, remaining()));
      timer.unref?.();
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nUser-Agent: RouteBeacon/${'0.1'}\r\nAccept: */*\r\nConnection: close\r\nCache-Control: no-cache\r\n\r\n`,
      );
    });
    const latencyMs = Math.max(0, performance.now() - started);
    const ok = response.statusCode >= 200 && response.statusCode < 400;
    return {
      ok,
      latencyMs: Math.round(latencyMs * 10) / 10,
      statusCode: response.statusCode,
      error: ok ? null : `HTTP ${response.statusCode}`,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: null,
      statusCode: null,
      error: redactError(error, phase),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (socket && !socket.destroyed) socket.destroy();
  }
}

function redactError(error, phase) {
  const message = String(error?.message ?? error ?? '未知错误');
  if (error?.code === 'ENOTFOUND' || error?.code === 'EAI_AGAIN') return `域名解析失败（${error.code}）`;
  if (error?.code === 'ECONNREFUSED') return '连接被拒绝';
  if (error?.code === 'ECONNRESET') return '连接被重置';
  if (error?.code === 'CERT_HAS_EXPIRED' || error?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || /certificate/i.test(message)) return `TLS 校验失败${error?.code ? `（${error.code}）` : ''}`;
  if (phase === 'tls' && /^TLS|tls/i.test(message)) return `TLS 握手失败：${message}`;
  return message.slice(0, 180);
}

export class HealthMonitor {
  constructor(store, router, { probe = probeThroughSource, now = () => Date.now(), logger = () => {} } = {}) {
    this.store = store;
    this.router = router;
    this.probe = probe;
    this.now = now;
    this.logger = logger;
    this.timer = null;
    this.probing = false;
    this.stopped = true;
    this.generation = 0;
  }

  sourcesForProbe() {
    return [this.router.directSource(), ...this.store.listUpstreamsWithSecrets().filter((row) => row.enabled).map((row) => this.router.sourceObject(row))];
  }

  async probeAll() {
    if (this.probing || this.stopped) return;
    this.probing = true;
    const generation = this.generation;
    try {
      const settings = this.store.getSettings();
      const sources = this.sourcesForProbe();
      await Promise.all(sources.map(async (source) => {
        const ts = this.now();
        const result = await this.probe(source, settings.probeUrl, { timeoutMs: settings.probeTimeoutMs });
        if (this.stopped) return;
        // Drop samples from removed sources when the config changed during a probe.
        const stillExists = source.id === 'direct' || this.store.getUpstream(source.id, { withSecret: true })?.enabled;
        if (!stillExists && settings.mode === 'manual') return;
        this.store.addProbeSample({
          ts,
          sourceId: source.id,
          ok: result.ok,
          latencyMs: result.latencyMs,
          statusCode: result.statusCode,
          error: result.error,
        });
        this.router.recordProbe(source.id, { ...result, ts });
      }));
      if (generation === this.generation) this.router.updateRoute('probe');
    } catch (error) {
      this.logger('probe round failed:', error.message);
    } finally {
      this.probing = false;
    }
  }

  async probeSourceNow(sourceId) {
    const settings = this.store.getSettings();
    let source;
    if (sourceId === 'direct') source = this.router.directSource();
    else {
      const row = this.store.getUpstream(sourceId, { withSecret: true });
      if (!row) return null;
      source = this.router.sourceObject(row);
    }
    const ts = this.now();
    const result = await this.probe(source, settings.probeUrl, { timeoutMs: settings.probeTimeoutMs });
    this.store.addProbeSample({ ts, sourceId, ok: result.ok, latencyMs: result.latencyMs, statusCode: result.statusCode, error: result.error });
    this.router.recordProbe(sourceId, { ...result, ts });
    this.router.updateRoute('probe');
    return { ...result, ts };
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.router.ensureHealth();
    this.router.updateRoute('startup');
    void this.probeAll();
    this.arm();
  }

  arm() {
    if (this.timer) clearInterval(this.timer);
    if (this.stopped) return;
    const settings = this.store.getSettings();
    this.timer = setInterval(() => void this.probeAll(), settings.probeIntervalSec * 1000);
    this.timer.unref?.();
  }

  reschedule() {
    this.generation += 1;
    this.router.updateRoute('config');
    this.arm();
  }

  trigger() {
    void this.probeAll();
  }

  stop() {
    this.stopped = true;
    this.generation += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
