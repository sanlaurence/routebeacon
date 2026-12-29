import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { SocketReader, encodeBasicAuth, parseAuthority } from '../src/dialer.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address());
    });
  });
}

export function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

export async function waitFor(check, { timeoutMs = 8000, intervalMs = 40, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

export async function createTarget(name) {
  const state = { hits: 0, last: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      state.hits += 1;
      if (req.url === '/health') {
        res.writeHead(204);
        res.end();
        return;
      }
      const body = Buffer.concat(chunks).toString('utf8');
      const payload = JSON.stringify({ target: name, method: req.method, url: req.url, headers: req.headers, body });
      state.last = JSON.parse(payload);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'X-Target': name });
      res.end(payload);
    });
  });
  const address = await listen(server);
  return {
    server, state, name, host: '127.0.0.1', port: address.port, url: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}

function sendRaw(socket, status, extra = '') {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n${extra}\r\n`);
}

export async function createFakeHttpProxy(name, { auth = null } = {}) {
  const state = { name, hits: 0, connectHits: 0, forwardHits: 0, unauthorized: 0 };
  const expected = auth ? encodeBasicAuth(auth.username, auth.password) : null;
  const authorized = (req) => !expected || req.headers['proxy-authorization'] === expected;
  const server = http.createServer((req, res) => {
    if (!authorized(req)) {
      state.unauthorized += 1;
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="fake-upstream"' });
      res.end();
      return;
    }
    state.hits += 1;
    state.forwardHits += 1;
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end('absolute URL required');
      return;
    }
    const headers = { ...req.headers };
    for (const key of ['proxy-authorization', 'proxy-connection', 'connection']) delete headers[key];
    headers.connection = 'close';
    headers.host = url.host;
    headers['x-via-upstream'] = name;
    const outReq = http.request({
      hostname: url.hostname,
      port: url.port || 80,
      path: `${url.pathname}${url.search}`,
      method: req.method,
      headers,
    }, (upstreamRes) => {
      const responseHeaders = { ...upstreamRes.headers };
      delete responseHeaders.connection;
      delete responseHeaders['transfer-encoding'];
      res.writeHead(upstreamRes.statusCode, responseHeaders);
      upstreamRes.pipe(res);
    });
    outReq.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(`upstream error: ${error.message}`);
    });
    req.pipe(outReq);
  });
  server.on('connect', (req, clientSocket, head) => {
    clientSocket.on('error', () => {});
    if (!authorized(req)) {
      state.unauthorized += 1;
      sendRaw(clientSocket, '407 Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="fake-upstream"\r\n');
      return;
    }
    let target;
    try {
      target = parseAuthority(req.url, 443);
    } catch {
      sendRaw(clientSocket, '400 Bad Request');
      return;
    }
    state.hits += 1;
    state.connectHits += 1;
    const upstream = net.connect({ host: target.host, port: target.port });
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => sendRaw(clientSocket, '502 Bad Gateway'));
    clientSocket.on('error', () => upstream.destroy());
  });
  const address = await listen(server);
  return {
    state, name, type: 'http', host: '127.0.0.1', port: address.port,
    username: auth?.username ?? '', password: auth?.password ?? '',
    close: () => closeServer(server),
  };
}

function ipv6Text(buffer) {
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(buffer.readUInt16BE(i).toString(16));
  return parts.join(':');
}

export async function createFakeSocksProxy(name, { auth = null } = {}) {
  const state = { name, hits: 0, connectHits: 0, handshakes: 0, unauthorized: 0 };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    const reader = new SocketReader(socket);
    (async () => {
      const greeting = await reader.read(2);
      if (greeting[0] !== 0x05) throw new Error('bad version');
      const methods = await reader.read(greeting[1]);
      let selected = 0x00;
      if (auth) {
        if (!methods.includes(0x02)) {
          socket.write(Buffer.from([0x05, 0xff]));
          throw new Error('no auth method');
        }
        selected = 0x02;
      } else if (!methods.includes(0x00)) {
        socket.write(Buffer.from([0x05, 0xff]));
        throw new Error('no no-auth method');
      }
      state.handshakes += 1;
      socket.write(Buffer.from([0x05, selected]));
      if (selected === 0x02) {
        const version = (await reader.read(1))[0];
        const ulen = (await reader.read(1))[0];
        const username = (await reader.read(ulen)).toString('utf8');
        const plen = (await reader.read(1))[0];
        const password = (await reader.read(plen)).toString('utf8');
        const ok = version === 1 && username === auth.username && password === auth.password;
        socket.write(Buffer.from([0x01, ok ? 0 : 1]));
        if (!ok) {
          state.unauthorized += 1;
          throw new Error('bad auth');
        }
      }
      const head = await reader.read(4);
      if (head[0] !== 0x05 || head[1] !== 0x01) throw new Error('unsupported command');
      let host;
      if (head[3] === 0x01) {
        host = [...(await reader.read(4))].join('.');
      } else if (head[3] === 0x04) {
        host = ipv6Text(await reader.read(16));
      } else if (head[3] === 0x03) {
        const length = (await reader.read(1))[0];
        host = (await reader.read(length)).toString('utf8');
      } else {
        throw new Error('unsupported address type');
      }
      const port = (await reader.read(2)).readUInt16BE(0);
      const leftover = reader.detach();
      state.hits += 1;
      state.connectHits += 1;
      const upstream = net.connect({ host, port });
      upstream.once('connect', () => {
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (leftover.length) upstream.write(leftover);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    })().catch(() => {
      if (!socket.destroyed) socket.end();
    });
  });
  const address = await listen(server);
  return {
    state, name, type: 'socks5', host: '127.0.0.1', port: address.port,
    username: auth?.username ?? '', password: auth?.password ?? '',
    close: () => closeServer(server),
  };
}

export function makeTempDir(prefix = 'routebeacon-test-') {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeTempDir(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

export function httpCall({ host = '127.0.0.1', port, path: reqPath, method = 'GET', headers = {}, body = null, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    const req = http.request({ host, port, path: reqPath, method, headers: { ...headers, ...(payload ? { 'Content-Length': payload.length } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('httpCall timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function proxyRequest({ proxyPort, targetUrl, method = 'GET', headers = {}, body = null }) {
  return httpCall({ port: proxyPort, path: targetUrl, method, headers, body });
}

export function readSocketAll(socket, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const timer = setTimeout(() => reject(new Error('readSocketAll timeout')), timeoutMs);
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.resume();
  });
}

export async function socksConnect(proxyPort, targetHost, targetPort, { username = '', password = '' } = {}) {
  const socket = net.connect({ host: '127.0.0.1', port: proxyPort });
  socket.on('error', () => {});
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const reader = new SocketReader(socket);
  const hasAuth = Boolean(username || password);
  socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
  const greeting = await reader.read(2);
  if (greeting[0] !== 0x05) throw new Error('bad socks version');
  if (greeting[1] === 0xff) {
    reader.detach();
    socket.destroy();
    const error = new Error('socks methods rejected');
    error.code = 'SOCKS_NO_ACCEPTABLE_METHODS';
    throw error;
  }
  if (greeting[1] === 0x02) {
    if (!hasAuth) throw new Error('socks auth required');
    const user = Buffer.from(username);
    const pass = Buffer.from(password);
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    const authReply = await reader.read(2);
    if (authReply[1] !== 0x00) {
      reader.detach();
      socket.destroy();
      const error = new Error('socks auth failed');
      error.code = 'SOCKS_AUTH_FAILED';
      throw error;
    }
  } else if (greeting[1] !== 0x00) {
    throw new Error(`unexpected socks method ${greeting[1]}`);
  }
  const host = Buffer.from(targetHost);
  const port = Buffer.alloc(2);
  port.writeUInt16BE(targetPort, 0);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, port]));
  const reply = await reader.read(4);
  if (reply[0] !== 5) throw new Error('bad socks reply');
  if (reply[1] !== 0) {
    reader.detach();
    socket.destroy();
    const error = new Error(`socks connect failed code ${reply[1]}`);
    error.code = 'SOCKS_CONNECT_FAILED';
    error.replyCode = reply[1];
    throw error;
  }
  if (reply[3] === 1) await reader.read(6);
  else if (reply[3] === 4) await reader.read(18);
  else if (reply[3] === 3) {
    const len = (await reader.read(1))[0];
    await reader.read(len + 2);
  }
  const head = reader.detach();
  return { socket, head };
}

export async function openConnectTunnel(proxyPort, authority, { proxyAuth = null } = {}) {
  const socket = net.connect({ host: '127.0.0.1', port: proxyPort });
  socket.on('error', () => {});
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write(
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n` +
    (proxyAuth ? `Proxy-Authorization: Basic ${Buffer.from(`${proxyAuth.username}:${proxyAuth.password}`).toString('base64')}\r\n` : '') +
    '\r\n',
  );
  const response = await new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error('CONNECT timeout')), 4000);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const index = buffer.indexOf('\r\n\r\n');
      if (index >= 0) {
        clearTimeout(timer);
        socket.removeListener('data', onData);
        resolve({ text: buffer.subarray(0, index).toString('latin1'), rest: buffer.subarray(index + 4) });
      }
    };
    socket.on('data', onData);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  socket.pause();
  return { socket, response: response.text, rest: response.rest };
}

export async function login(baseUrl, username, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RouteBeacon' },
    body: JSON.stringify({ username, password }),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  const cookie = setCookie.map((item) => item.split(';', 1)[0]).join('; ');
  return { response, cookie, data: await response.json().catch(() => ({})) };
}

export function apiClient(baseUrl, cookie) {
  return async function api(pathname, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        Cookie: cookie,
        'X-Requested-With': 'RouteBeacon',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: response.status, headers: response.headers, data };
  };
}
