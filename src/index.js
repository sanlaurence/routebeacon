import path from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Store } from './db.js';
import { Router } from './router.js';
import { ConnectionTracker } from './tracker.js';
import { HealthMonitor } from './probe.js';
import { createHttpProxyServer } from './proxy-http.js';
import { createSocks5Server } from './proxy-socks5.js';
import { createManagementServer } from './server.js';
import { generatePassword } from './auth.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function envInt(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`环境变量 ${name} 必须是 0–65535 的整数`);
  return value;
}

function envBool(env, name, fallback = false) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

export function readConfig(env = process.env) {
  const bindHost = env.BIND_HOST || '0.0.0.0';
  return {
    bindHost,
    adminHost: env.ADMIN_HOST || bindHost,
    adminPort: envInt(env, 'ADMIN_PORT', 8787),
    httpHost: env.HTTP_PROXY_HOST || bindHost,
    httpPort: envInt(env, 'HTTP_PROXY_PORT', 8080),
    socksHost: env.SOCKS5_HOST || bindHost,
    socksPort: envInt(env, 'SOCKS5_PORT', 1080),
    dataDir: path.resolve(env.DATA_DIR || path.join(ROOT, 'data')),
    adminUsername: String(env.ADMIN_USERNAME || 'admin').trim() || 'admin',
    adminPassword: env.ADMIN_PASSWORD || '',
    cookieSecure: envBool(env, 'COOKIE_SECURE', false),
    retentionDays: envInt(env, 'RETENTION_DAYS', 14) || 14,
  };
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server.address());
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function readVersion() {
  try {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export async function startRouteBeacon({ config = readConfig(), logger = console.log, quiet = false } = {}) {
  await mkdir(config.dataDir, { recursive: true });
  const store = new Store(path.join(config.dataDir, 'routebeacon.db'));
  const router = new Router(store);
  const tracker = new ConnectionTracker(store);
  const log = (...args) => { if (!quiet) logger(...args); };
  const monitor = new HealthMonitor(store, router, { logger: (...args) => log('[probe]', ...args) });
  const version = await readVersion();
  const runtime = {
    version,
    startedAt: Date.now(),
    dataDir: config.dataDir,
    bindings: { adminHost: config.adminHost, adminPort: config.adminPort, httpHost: config.httpHost, httpPort: config.httpPort, socksHost: config.socksHost, socksPort: config.socksPort },
  };

  let initialPassword = null;
  if (!store.hasUsers()) {
    initialPassword = config.adminPassword || generatePassword(20);
    store.createUser(config.adminUsername, initialPassword);
    if (config.adminPassword) {
      log(`[auth] 已根据 ADMIN_PASSWORD 创建初始管理员 ${config.adminUsername}`);
    }
  }

  const httpProxy = createHttpProxyServer({ store, router, tracker, logger: (...args) => log('[http-proxy]', ...args) });
  const socksProxy = createSocks5Server({ store, router, tracker, logger: (...args) => log('[socks5]', ...args) });
  const adminServer = createManagementServer({
    store, router, monitor, tracker, runtime,
    logger: (...args) => log('[admin]', ...args),
    cookieSecure: config.cookieSecure,
  });

  const servers = [];
  let pruneTimer = null;
  try {
    const adminAddr = await listen(adminServer, config.adminHost, config.adminPort);
    servers.push(adminServer);
    runtime.bindings.adminPort = adminAddr.port;
    const httpAddr = await listen(httpProxy, config.httpHost, config.httpPort);
    servers.push(httpProxy);
    runtime.bindings.httpPort = httpAddr.port;
    const socksAddr = await listen(socksProxy, config.socksHost, config.socksPort);
    servers.push(socksProxy);
    runtime.bindings.socksPort = socksAddr.port;
  } catch (error) {
    await Promise.all(servers.map(closeServer));
    store.close();
    throw error;
  }

  monitor.start();
  pruneTimer = setInterval(() => {
    try { store.prune(config.retentionDays); } catch (error) { log('[prune]', error.message); }
  }, 6 * 3600_000);
  pruneTimer.unref?.();

  const summary = {
    admin: `http://${config.adminHost}:${runtime.bindings.adminPort}`,
    httpProxy: `${config.httpHost}:${runtime.bindings.httpPort}`,
    socks5: `${config.socksHost}:${runtime.bindings.socksPort}`,
    dataDir: config.dataDir,
    username: config.adminUsername,
    initialPassword,
  };
  if (!quiet) {
    log(`RouteBeacon v${version}`);
    log(`  管理控制台 : ${summary.admin}`);
    log(`  HTTP 代理  : ${summary.httpProxy}`);
    log(`  SOCKS5 代理: ${summary.socks5}`);
    log(`  数据目录   : ${summary.dataDir}`);
    if (initialPassword) {
      log('  ────────────────────────────────────────────────');
      log(`  初始管理员 : ${summary.username}`);
      log(`  初始密码   : ${initialPassword}`);
      log('  该密码只显示这一次。登录后请在「系统设置」中修改。');
      log('  ────────────────────────────────────────────────');
    }
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    monitor.stop();
    if (pruneTimer) clearInterval(pruneTimer);
    await Promise.all([closeServer(adminServer), closeServer(httpProxy), closeServer(socksProxy)]);
    store.close();
  }

  return { store, router, tracker, monitor, servers: { adminServer, httpProxy, socksProxy }, runtime, summary, close };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startRouteBeacon().then((app) => {
    let shuttingDown = false;
    const shutdown = async (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\n[routebeacon] 收到 ${signal}，正在停止…`);
      await app.close();
      process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }).catch((error) => {
    console.error('[routebeacon] 启动失败：', error.message);
    process.exit(1);
  });
}
