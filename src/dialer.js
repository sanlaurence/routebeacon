import net from 'node:net';
import { Buffer } from 'node:buffer';

const HANDSHAKE_LIMIT = 64 * 1024;

export class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.error = null;
    this.ended = false;
    this.detached = false;
    this.onData = (chunk) => {
      if (this.detached) return;
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.flush();
    };
    this.onError = (error) => {
      this.error = error;
      this.flush();
    };
    this.onClose = () => {
      this.ended = true;
      this.flush();
    };
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  flush() {
    while (this.waiters.length) {
      const waiter = this.waiters[0];
      if (waiter.kind === 'bytes') {
        if (this.buffer.length >= waiter.value) {
          this.waiters.shift();
          const result = this.buffer.subarray(0, waiter.value);
          this.buffer = this.buffer.subarray(waiter.value);
          waiter.resolve(result);
          continue;
        }
      } else if (this.buffer.indexOf(waiter.value) >= 0) {
        const index = this.buffer.indexOf(waiter.value);
        this.waiters.shift();
        const result = this.buffer.subarray(0, index);
        this.buffer = this.buffer.subarray(index + waiter.value.length);
        waiter.resolve(result);
        continue;
      }
      if (this.error) {
        this.waiters.shift();
        waiter.reject(this.error);
        continue;
      }
      if (this.ended) {
        this.waiters.shift();
        waiter.reject(new Error('连接在握手完成前关闭'));
        continue;
      }
      break;
    }
  }

  read(n) {
    if (this.buffer.length >= n) {
      const result = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return Promise.resolve(result);
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ kind: 'bytes', value: n, resolve, reject });
      this.flush();
    });
  }

  readUntil(delimiter) {
    const index = this.buffer.indexOf(delimiter);
    if (index >= 0) {
      const result = this.buffer.subarray(0, index);
      this.buffer = this.buffer.subarray(index + delimiter.length);
      return Promise.resolve(result);
    }
    if (this.buffer.length > HANDSHAKE_LIMIT) return Promise.reject(new Error('握手响应头过大'));
    return new Promise((resolve, reject) => {
      this.waiters.push({ kind: 'until', value: delimiter, resolve, reject });
      this.flush();
    });
  }

  detach() {
    this.detached = true;
    this.socket.pause();
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
    const leftover = this.buffer;
    this.buffer = Buffer.alloc(0);
    return leftover;
  }
}

export function authorityFor(host, port) {
  return `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
}

export function encodeBasicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

export function parseAuthority(value, defaultPort = 443) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('缺少目标地址');
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end < 0) throw new Error('目标 IPv6 地址格式不正确');
    const host = text.slice(1, end);
    const rest = text.slice(end + 1);
    if (rest && !rest.startsWith(':')) throw new Error('目标地址格式不正确');
    const port = rest ? Number(rest.slice(1)) : defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('目标端口不合法');
    return { host, port };
  }
  const lastColon = text.lastIndexOf(':');
  if (lastColon < 0) return { host: text, port: defaultPort };
  if (text.indexOf(':') !== lastColon) throw new Error('IPv6 目标地址需要使用方括号');
  const host = text.slice(0, lastColon);
  const port = Number(text.slice(lastColon + 1));
  if (!host) throw new Error('目标主机不合法');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('目标端口不合法');
  return { host, port };
}

export function ipv6ToBuffer(address) {
  let text = address.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    const ipv4 = text.slice(lastColon + 1).split('.').map(Number);
    if (ipv4.length !== 4 || ipv4.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) throw new Error('IPv6 内嵌 IPv4 地址不合法');
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    text = `${text.slice(0, lastColon)}:${high}:${low}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) throw new Error('IPv6 地址不合法');
  const parseGroups = (part) => (part ? part.split(':').map((group) => Number.parseInt(group, 16)) : []);
  let left = parseGroups(halves[0]);
  let right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (halves.length === 1) {
    if (left.length !== 8) throw new Error('IPv6 地址不合法');
    right = [];
  } else {
    const missing = 8 - left.length - right.length;
    if (missing < 1) throw new Error('IPv6 地址不合法');
    right = [...new Array(missing).fill(0), ...right];
  }
  const groups = [...left, ...right];
  if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) {
    throw new Error('IPv6 地址不合法');
  }
  const out = Buffer.alloc(16);
  groups.forEach((group, index) => out.writeUInt16BE(group, index * 2));
  return out;
}

function encodeSocksAddress(host, port) {
  let address;
  if (net.isIPv4(host)) {
    address = Buffer.from([0x01, ...host.split('.').map(Number)]);
  } else if (net.isIPv6(host)) {
    address = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(host)]);
  } else {
    const name = Buffer.from(host, 'utf8');
    if (name.length === 0 || name.length > 255) throw new Error('目标域名长度不合法');
    address = Buffer.concat([Buffer.from([0x03, name.length]), name]);
  }
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port, 0);
  return Buffer.concat([address, portBytes]);
}

export function connectDirect(host, port, { timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`连接 ${authorityFor(host, port)} 超时`));
    }, timeoutMs);
    timer.unref?.();
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

function beginHandshake(socket, timeoutMs) {
  let timedOut = false;
  socket.setTimeout(timeoutMs, () => {
    timedOut = true;
    socket.destroy(new Error('上游握手超时'));
  });
  return () => {
    socket.setTimeout(0);
    if (timedOut) socket.destroy();
  };
}

export async function connectViaHttpProxy(upstream, host, port, { timeoutMs = 6000 } = {}) {
  const socket = await connectDirect(upstream.host, upstream.port, { timeoutMs });
  const endHandshake = beginHandshake(socket, timeoutMs);
  const reader = new SocketReader(socket);
  try {
    const authority = authorityFor(host, port);
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, 'Proxy-Connection: Keep-Alive'];
    if (upstream.username || upstream.password) {
      lines.push(`Proxy-Authorization: ${encodeBasicAuth(upstream.username || '', upstream.password || '')}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    const headerText = (await reader.readUntil(Buffer.from('\r\n\r\n'))).toString('latin1');
    const statusLine = headerText.split('\r\n', 1)[0];
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
    if (!match) throw new Error('上游 HTTP 代理返回了无法识别的响应');
    const status = Number(match[1]);
    if (status < 200 || status >= 300) throw new Error(`上游 HTTP 代理 CONNECT 返回 ${status}`);
    const head = reader.detach();
    endHandshake();
    return { socket, head };
  } catch (error) {
    reader.detach();
    endHandshake();
    socket.destroy();
    throw error;
  }
}

export async function connectViaSocks5(upstream, host, port, { timeoutMs = 6000 } = {}) {
  const socket = await connectDirect(upstream.host, upstream.port, { timeoutMs });
  const endHandshake = beginHandshake(socket, timeoutMs);
  const reader = new SocketReader(socket);
  try {
    const hasCredentials = Boolean(upstream.username || upstream.password);
    socket.write(Buffer.from(hasCredentials ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
    const greeting = await reader.read(2);
    if (greeting[0] !== 0x05) throw new Error('上游 SOCKS5 响应版本不正确');
    if (greeting[1] === 0xff) throw new Error('上游 SOCKS5 拒绝了认证方式');
    if (greeting[1] === 0x02) {
      if (!hasCredentials) throw new Error('上游 SOCKS5 要求用户名密码认证');
      const user = Buffer.from(upstream.username || '', 'utf8');
      const pass = Buffer.from(upstream.password || '', 'utf8');
      if (user.length > 255 || pass.length > 255) throw new Error('上游 SOCKS5 凭据过长');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const authReply = await reader.read(2);
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw new Error('上游 SOCKS5 用户名密码认证失败');
    } else if (greeting[1] !== 0x00) {
      throw new Error(`上游 SOCKS5 选择了不支持的认证方式 ${greeting[1]}`);
    }
    const request = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), encodeSocksAddress(host, port)]);
    socket.write(request);
    const replyHead = await reader.read(4);
    if (replyHead[0] !== 0x05) throw new Error('上游 SOCKS5 连接响应版本不正确');
    if (replyHead[1] !== 0x00) throw new Error(`上游 SOCKS5 连接失败（代码 ${replyHead[1]}）`);
    if (replyHead[2] !== 0x00) throw new Error('上游 SOCKS5 响应保留位不为零');
    const atyp = replyHead[3];
    if (atyp === 0x01) await reader.read(4 + 2);
    else if (atyp === 0x04) await reader.read(16 + 2);
    else if (atyp === 0x03) {
      const length = (await reader.read(1))[0];
      await reader.read(length + 2);
    } else throw new Error('上游 SOCKS5 返回了未知地址类型');
    const head = reader.detach();
    endHandshake();
    return { socket, head };
  } catch (error) {
    reader.detach();
    endHandshake();
    socket.destroy();
    throw error;
  }
}

/**
 * Opens a TCP tunnel to (host, port) through a resolved source description:
 * { type: 'direct' | 'http' | 'socks5', host?, port?, username?, password? }
 */
export async function dialThroughSource(source, host, port, { timeoutMs = 6000 } = {}) {
  if (source.type === 'direct') {
    return { socket: await connectDirect(host, port, { timeoutMs }), head: Buffer.alloc(0) };
  }
  if (source.type === 'http') return connectViaHttpProxy(source, host, port, { timeoutMs });
  if (source.type === 'socks5') return connectViaSocks5(source, host, port, { timeoutMs });
  throw new Error(`不支持的出口类型：${source.type}`);
}
