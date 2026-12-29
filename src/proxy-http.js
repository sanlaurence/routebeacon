import http from 'node:http';
import net from 'node:net';
import { authorityFor, connectDirect, dialThroughSource, encodeBasicAuth, parseAuthority } from './dialer.js';
import { relaySockets } from './relay.js';
import { verifyPassword } from './auth.js';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function clientIpOf(socket) {
  return String(socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function checkProxyAuth(req, settings) {
  if (!settings.proxyAuthRequired) return true;
  const header = String(req.headers['proxy-authorization'] || '');
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!match) return false;
  let decoded;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return false;
  }
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  const username = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);
  return username === settings.proxyUsername && verifyPassword(password, settings.proxyPasswordHash);
}

function cleanHostname(url) {
  const host = url.hostname;
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function rawResponse(socket, status, statusText, body, extraHeaders = '') {
  if (socket.destroyed) return;
  const payload = Buffer.from(body, 'utf8');
  socket.end(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${payload.length}\r\n` +
    `Connection: close\r\n${extraHeaders}\r\n${body}`,
  );
}

function sanitizeRequestHeaders(req, host, port, source, isForwardProxy) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase()) || key.toLowerCase().startsWith('proxy-')) continue;
    headers[key] = value;
  }
  headers.host = req.headers.host || authorityFor(host, port);
  headers.connection = 'close';
  if (isForwardProxy && (source.username || source.password)) {
    headers['proxy-authorization'] = encodeBasicAuth(source.username || '', source.password || '');
  }
  return headers;
}

function filterResponseHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

async function tryCandidates(router, timeoutMs, attempt) {
  const settings = router.getSettings();
  const candidates = router.buildCandidates(settings);
  if (!candidates.length) {
    const error = new Error(settings.mode === 'manual' ? '手动指定的出口源不可用' : '没有可用的出口源');
    error.attempts = [];
    throw error;
  }
  const attempts = [];
  for (const source of candidates) {
    try {
      return await attempt(source);
    } catch (error) {
      attempts.push({ sourceId: source.id, name: source.name, error: error.message });
      if (settings.mode === 'auto' && attempts.length < candidates.length) {
        router.store.addEvent('fallback', `${source.name} 建连失败，自动尝试下一个出口：${error.message}`, { sourceId: source.id }, router.now());
      }
    }
  }
  const error = new Error(attempts.map((item) => `${item.name}: ${item.error}`).join('；'));
  error.attempts = attempts;
  throw error;
}

export function createHttpProxyServer({ store, router, tracker, logger = () => {} }) {
  const server = http.createServer();
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 15_000;

  server.on('request', (req, res) => handleRequest(req, res));
  server.on('checkContinue', (req, res) => {
    res.writeContinue();
    handleRequest(req, res);
  });
  server.on('connect', (req, clientSocket, head) => {
    void handleConnect(req, clientSocket, head);
  });
  server.on('upgrade', (req, socket) => {
    rawResponse(socket, 502, 'Bad Gateway', '明文 WebSocket 升级暂不支持；请通过 HTTPS/WSS 或 CONNECT 隧道访问。\r\n');
  });
  server.on('clientError', (error, socket) => {
    if (socket.writable && !socket.destroyed) {
      rawResponse(socket, 400, 'Bad Request', '请求格式错误。\r\n');
    } else {
      socket.destroy();
    }
  });

  function sendAuthRequired(res) {
    res.writeHead(407, {
      'Proxy-Authenticate': 'Basic realm="RouteBeacon", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Connection': 'close',
    });
    res.end('需要代理用户名和密码。\r\n');
  }

  async function handleConnect(req, clientSocket, head) {
    clientSocket.on('error', () => {});
    const settings = router.getSettings();
    if (!checkProxyAuth(req, settings)) {
      rawResponse(clientSocket, 407, 'Proxy Authentication Required', '需要代理用户名和密码。\r\n', 'Proxy-Authenticate: Basic realm="RouteBeacon", charset="UTF-8"\r\n');
      return;
    }
    let target;
    try {
      target = parseAuthority(req.url, 443);
      if (!target.host) throw new Error('目标主机不能为空');
    } catch (error) {
      rawResponse(clientSocket, 400, 'Bad Request', `目标地址不合法：${error.message}\r\n`);
      return;
    }

    const conn = tracker.begin({
      protocol: 'http',
      clientIp: clientIpOf(clientSocket),
      targetHost: target.host,
      targetPort: target.port,
    });
    let tunnel = null;
    try {
      tunnel = await router.openTunnel(target.host, target.port, {
        timeoutMs: settings.connectTimeoutMs,
        onAttempt: (source) => conn.setSource(source.id),
      });
      if (clientSocket.destroyed) {
        tunnel.socket.destroy();
        conn.finish({ status: 'failed', error: new Error('客户端在建立隧道前断开') });
        return;
      }
      conn.setConnected();
      clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: RouteBeacon\r\n\r\n');
      if (tunnel.head?.length) {
        conn.addBytes(0, tunnel.head.length);
        clientSocket.write(tunnel.head);
      }
      if (head?.length) {
        conn.addBytes(head.length, 0);
        tunnel.socket.write(head);
      }
      relaySockets(clientSocket, tunnel.socket, {
        idleTimeoutMs: store.getSettings().idleTimeoutSec * 1000,
        onTraffic: (up, down) => conn.addBytes(up, down),
        onFinish: ({ error }) => {
          conn.finish({ status: 'closed', error });
          if (error) logger(`http tunnel ${target.host}:${target.port} ended: ${error.message}`);
        },
      });
    } catch (error) {
      if (tunnel?.socket && !tunnel.socket.destroyed) tunnel.socket.destroy();
      conn.finish({ status: 'failed', error });
      rawResponse(clientSocket, 502, 'Bad Gateway', `无法建立隧道：${error.message}\r\n`);
    }
  }

  function handleRequest(req, res) {
    const settings = router.getSettings();
    if (!checkProxyAuth(req, settings)) {
      sendAuthRequired(res);
      return;
    }
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end('HTTP 代理请求需要绝对 URL。\r\n');
      return;
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end('非 CONNECT 请求只支持 http:// 绝对地址。\r\n');
      return;
    }

    const targetHost = cleanHostname(url);
    const targetPort = url.port ? Number(url.port) : 80;
    const originPath = `${url.pathname || '/'}${url.search || ''}`;
    const absolutePath = `http://${url.host}${originPath}`;
    const conn = tracker.begin({
      protocol: 'http',
      clientIp: clientIpOf(req.socket),
      targetHost,
      targetPort,
    });

    void (async () => {
      try {
        const acquired = await tryCandidates(router, settings.connectTimeoutMs, async (source) => {
          conn.setSource(source.id);
          if (source.type === 'http') {
            const socket = await connectDirect(source.host, source.port, { timeoutMs: settings.connectTimeoutMs });
            return { source, socket, mode: 'forward' };
          }
          const tunnel = await dialThroughSource(source, targetHost, targetPort, { timeoutMs: settings.connectTimeoutMs });
          return { source, socket: tunnel.socket, head: tunnel.head, mode: 'origin' };
        });
        if (res.destroyed) {
          acquired.socket.destroy();
          conn.finish({ status: 'failed', error: new Error('客户端已断开') });
          return;
        }
        conn.setConnected();
        const socket = acquired.socket;
        if (acquired.head?.length) {
          conn.addBytes(0, acquired.head.length);
          socket.unshift(acquired.head);
        }
        // SOCKS5 handshakes leave the detached socket paused; the HTTP client needs it flowing.
        socket.resume();
        const outgoingHeaders = sanitizeRequestHeaders(req, targetHost, targetPort, acquired.source, acquired.mode === 'forward');
        const outReq = http.request({
          host: targetHost,
          port: targetPort,
          method: req.method,
          path: acquired.mode === 'forward' ? absolutePath : originPath,
          headers: outgoingHeaders,
          setHost: false,
          createConnection: () => socket,
        });
        let settled = false;
        let failure = null;
        const finish = (error = null) => {
          if (settled) return;
          settled = true;
          conn.finish({ status: 'closed', error: failure || error });
        };
        req.on('data', (chunk) => conn.addBytes(chunk.length, 0));
        req.on('error', (error) => outReq.destroy(error));
        res.on('close', () => {
          if (!res.writableFinished) {
            outReq.destroy();
            failure = failure || new Error('客户端提前断开');
            finish();
          }
        });
        outReq.on('response', (upstreamRes) => {
          if (acquired.mode === 'forward' && upstreamRes.statusCode === 407) {
            failure = new Error('上游 HTTP 代理认证失败');
            upstreamRes.resume();
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
            res.end('上游 HTTP 代理拒绝了认证，请检查代理源用户名和密码。\r\n');
            finish();
            return;
          }
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage, filterResponseHeaders(upstreamRes.headers));
          upstreamRes.on('data', (chunk) => conn.addBytes(0, chunk.length));
          upstreamRes.on('error', (error) => {
            failure = failure || error;
            res.destroy();
          });
          upstreamRes.pipe(res);
          upstreamRes.on('end', () => finish());
        });
        outReq.on('error', (error) => {
          failure = failure || error;
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
            res.end(`请求目标失败：${error.message}\r\n`);
          } else if (!res.destroyed) {
            res.destroy();
          }
          finish();
        });
        res.on('finish', () => finish());
        req.pipe(outReq);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
          res.end(`没有可用的出口：${error.message}\r\n`);
        }
        conn.finish({ status: 'failed', error });
        if (error.attempts?.length) logger(`http forward failed: ${error.message}`);
      }
    })();
  }

  return server;
}
