import net from 'node:net';
import { SocketReader, ipv6ToBuffer } from './dialer.js';
import { relaySockets } from './relay.js';
import { verifyPassword } from './auth.js';

function clientIpOf(socket) {
  return String(socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function socksReply(code, socket) {
  let atyp = 0x01;
  let address = Buffer.from([0, 0, 0, 0]);
  let port = 0;
  const local = String(socket.localAddress || '').replace(/^::ffff:/, '');
  if (net.isIPv4(local)) {
    address = Buffer.from(local.split('.').map(Number));
    port = socket.localPort || 0;
  } else if (net.isIPv6(local)) {
    try {
      atyp = 0x04;
      address = ipv6ToBuffer(local);
      port = socket.localPort || 0;
    } catch {
      // Fall back to 0.0.0.0:0 below.
    }
  }
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port, 0);
  return Buffer.concat([Buffer.from([0x05, code, 0x00, atyp]), address, portBytes]);
}

function errorReplyCode(error) {
  const message = String(error?.message || '');
  if (/ECONNREFUSED/.test(message)) return 0x05;
  if (/ENETUNREACH/.test(message)) return 0x03;
  if (/EHOSTUNREACH|ENOTFOUND|EAI_AGAIN/.test(message)) return 0x04;
  if (/超时|timed out/i.test(message)) return 0x04;
  return 0x01;
}

function ipv6ToString(buffer) {
  const groups = [];
  for (let offset = 0; offset < 16; offset += 2) groups.push(buffer.readUInt16BE(offset).toString(16));
  return groups.join(':');
}

export function createSocks5Server({ store, router, tracker, logger = () => {} }) {
  const server = net.createServer((clientSocket) => {
    void handleClient(clientSocket);
  });
  server.on('error', (error) => logger(`socks5 server error: ${error.message}`));

  async function handleClient(clientSocket) {
    clientSocket.on('error', () => {});
    const reader = new SocketReader(clientSocket);
    let conn = null;
    let remote = null;
    const settings = store.getSettings();
    const handshakeTimer = setTimeout(() => {
      clientSocket.destroy(new Error('SOCKS5 握手超时'));
    }, Math.max(5000, settings.connectTimeoutMs * 2));
    handshakeTimer.unref?.();

    const endHandshake = () => {
      clearTimeout(handshakeTimer);
      clientSocket.setTimeout(0);
    };

    try {
      const greeting = await reader.read(2);
      if (greeting[0] !== 0x05) throw new Error('SOCKS5 版本号不正确');
      const methodCount = greeting[1];
      const methods = await reader.read(methodCount);
      const current = store.getSettings();
      const wantsAuth = current.proxyAuthRequired;
      if (wantsAuth) {
        if (!methods.includes(0x02)) {
          clientSocket.write(Buffer.from([0x05, 0xff]));
          throw new Error('客户端未提供用户名密码认证方式');
        }
        clientSocket.write(Buffer.from([0x05, 0x02]));
        const authVersion = (await reader.read(1))[0];
        const usernameLength = (await reader.read(1))[0];
        const username = (await reader.read(usernameLength)).toString('utf8');
        const passwordLength = (await reader.read(1))[0];
        const password = (await reader.read(passwordLength)).toString('utf8');
        const ok = authVersion === 0x01 && username === current.proxyUsername && verifyPassword(password, current.proxyPasswordHash);
        clientSocket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
        if (!ok) throw new Error('SOCKS5 用户名密码认证失败');
      } else {
        if (!methods.includes(0x00)) {
          clientSocket.write(Buffer.from([0x05, 0xff]));
          throw new Error('客户端未提供无认证方式');
        }
        clientSocket.write(Buffer.from([0x05, 0x00]));
      }

      const requestHead = await reader.read(4);
      if (requestHead[0] !== 0x05) throw new Error('SOCKS5 请求版本号不正确');
      if (requestHead[1] !== 0x01) {
        clientSocket.write(socksReply(0x07, clientSocket));
        throw new Error('仅支持 SOCKS5 CONNECT 命令');
      }
      if (requestHead[2] !== 0x00) throw new Error('SOCKS5 请求保留位不为零');
      let host;
      const atyp = requestHead[3];
      if (atyp === 0x01) {
        const bytes = await reader.read(4);
        host = [...bytes].join('.');
      } else if (atyp === 0x04) {
        host = ipv6ToString(await reader.read(16));
      } else if (atyp === 0x03) {
        const length = (await reader.read(1))[0];
        if (length === 0) throw new Error('SOCKS5 目标域名长度为零');
        host = (await reader.read(length)).toString('utf8');
      } else {
        clientSocket.write(socksReply(0x08, clientSocket));
        throw new Error('SOCKS5 地址类型不支持');
      }
      const port = (await reader.read(2)).readUInt16BE(0);
      const earlyClientData = reader.detach();
      endHandshake();

      conn = tracker.begin({
        protocol: 'socks5',
        clientIp: clientIpOf(clientSocket),
        targetHost: host,
        targetPort: port,
      });
      try {
        const tunnel = await router.openTunnel(host, port, {
          timeoutMs: current.connectTimeoutMs,
          onAttempt: (source) => conn?.setSource(source.id),
        });
        remote = tunnel.socket;
        if (clientSocket.destroyed) {
          remote.destroy();
          conn.finish({ status: 'failed', error: new Error('客户端在建立隧道前断开') });
          return;
        }
        conn.setConnected();
        clientSocket.write(socksReply(0x00, remote));
        if (earlyClientData.length) {
          conn.addBytes(earlyClientData.length, 0);
          remote.write(earlyClientData);
        }
        if (tunnel.head?.length) {
          conn.addBytes(0, tunnel.head.length);
          clientSocket.write(tunnel.head);
        }
        relaySockets(clientSocket, remote, {
          idleTimeoutMs: store.getSettings().idleTimeoutSec * 1000,
          onTraffic: (up, down) => conn.addBytes(up, down),
          onFinish: ({ error }) => {
            conn.finish({ status: 'closed', error });
            if (error) logger(`socks5 tunnel ${host}:${port} ended: ${error.message}`);
          },
        });
      } catch (error) {
        if (!clientSocket.destroyed) clientSocket.end(socksReply(errorReplyCode(error), clientSocket));
        conn.finish({ status: 'failed', error });
        logger(`socks5 connect ${host}:${port} failed: ${error.message}`);
      }
    } catch (error) {
      endHandshake();
      if (conn) conn.finish({ status: 'failed', error });
      if (!clientSocket.destroyed) clientSocket.end();
      // Do not log ordinary client-aborted handshakes as server faults.
      if (!/版本号不正确|未提供|保留位|长度为零|地址类型不支持|仅支持 SOCKS5 CONNECT|握手超时/.test(error.message) || process.env.ROUTEBEACON_DEBUG === '1') {
        logger(`socks5 handshake: ${error.message}`);
      }
    }
  }

  return server;
}
