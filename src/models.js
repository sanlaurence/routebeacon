export const DEFAULT_SETTINGS = Object.freeze({
  mode: 'auto',
  manualSourceId: 'direct',
  strategy: 'priority',
  directFallback: true,
  probeUrl: 'https://www.gstatic.com/generate_204',
  probeIntervalSec: 10,
  probeTimeoutMs: 4000,
  connectTimeoutMs: 6000,
  failuresToDown: 2,
  successesToUp: 2,
  idleTimeoutSec: 300,
  proxyAuthRequired: false,
  proxyUsername: '',
});

const INTEGER_RULES = {
  probeIntervalSec: [2, 3600],
  probeTimeoutMs: [500, 30000],
  connectTimeoutMs: [500, 30000],
  failuresToDown: [1, 20],
  successesToUp: [1, 20],
  idleTimeoutSec: [10, 86400],
};

export class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
    this.field = field;
  }
}

export function validateUpstreamInput(input, { partial = false } = {}) {
  const data = input && typeof input === 'object' ? input : {};
  const out = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(data, key);

  if (!partial || has('name')) {
    const name = String(data.name ?? '').trim();
    if (!name) throw new ValidationError('请填写代理源名称', 'name');
    if (name.length > 60) throw new ValidationError('代理源名称不能超过 60 个字符', 'name');
    out.name = name;
  }
  if (!partial || has('type')) {
    if (!['http', 'socks5'].includes(data.type)) {
      throw new ValidationError('代理源类型只能是 http 或 socks5', 'type');
    }
    out.type = data.type;
  }
  if (!partial || has('host')) {
    const host = String(data.host ?? '').trim();
    if (!host || host.length > 253 || /[\s/@]/.test(host)) {
      throw new ValidationError('请填写合法的代理主机名或 IP（不要包含协议和端口）', 'host');
    }
    out.host = host;
  }
  if (!partial || has('port')) {
    const port = Number(data.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ValidationError('代理端口必须是 1–65535 的整数', 'port');
    }
    out.port = port;
  }
  if (!partial || has('enabled')) {
    out.enabled = data.enabled === undefined ? true : Boolean(data.enabled);
  }
  if (!partial || has('username')) {
    const username = String(data.username ?? '');
    if (username.length > 200) throw new ValidationError('代理用户名过长', 'username');
    out.username = username;
  }
  if (!partial || has('password')) {
    const password = String(data.password ?? '');
    if (password.length > 500) throw new ValidationError('代理密码过长', 'password');
    out.password = password;
  }
  return out;
}

export function validateSettingsPatch(input, current) {
  const data = input && typeof input === 'object' ? input : {};
  const patch = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(data, key);

  if (has('mode')) {
    if (!['auto', 'manual'].includes(data.mode)) throw new ValidationError('路由模式只能是 auto 或 manual', 'mode');
    patch.mode = data.mode;
  }
  if (has('manualSourceId')) {
    const value = String(data.manualSourceId ?? '');
    if (!value) throw new ValidationError('手动路由必须选择一个出口源', 'manualSourceId');
    patch.manualSourceId = value;
  }
  if (has('strategy')) {
    if (!['priority', 'lowest_latency'].includes(data.strategy)) {
      throw new ValidationError('自动选路策略只能是 priority 或 lowest_latency', 'strategy');
    }
    patch.strategy = data.strategy;
  }
  if (has('directFallback')) patch.directFallback = Boolean(data.directFallback);
  if (has('proxyAuthRequired')) patch.proxyAuthRequired = Boolean(data.proxyAuthRequired);

  if (has('probeUrl')) {
    const value = String(data.probeUrl ?? '').trim();
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new ValidationError('探测地址不是合法 URL', 'probeUrl');
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new ValidationError('探测地址只支持 http/https', 'probeUrl');
    patch.probeUrl = url.href;
  }
  for (const [key, [min, max]] of Object.entries(INTEGER_RULES)) {
    if (!has(key)) continue;
    const value = Number(data[key]);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new ValidationError(`${key} 必须是 ${min}–${max} 的整数`, key);
    }
    patch[key] = value;
  }

  if (has('proxyUsername')) {
    const value = String(data.proxyUsername ?? '').trim();
    if (value.length > 100) throw new ValidationError('代理用户名过长', 'proxyUsername');
    patch.proxyUsername = value;
  }
  if (has('proxyPassword')) {
    const value = String(data.proxyPassword ?? '');
    if (value.length > 200) throw new ValidationError('代理密码过长', 'proxyPassword');
    if (value.length > 0) patch.__newProxyPassword = value;
  }

  // Validate the effective result, not just each field in isolation.
  const effective = { ...current, ...patch };
  delete effective.__newProxyPassword;
  if (effective.probeTimeoutMs >= effective.probeIntervalSec * 1000) {
    throw new ValidationError('探测超时应小于探测间隔', 'probeTimeoutMs');
  }
  if (effective.mode === 'manual' && !effective.manualSourceId) {
    throw new ValidationError('手动路由必须选择一个出口源', 'manualSourceId');
  }
  if (effective.proxyAuthRequired && (!effective.proxyUsername || (!effective.proxyPasswordHash && !patch.__newProxyPassword))) {
    throw new ValidationError('启用代理鉴权前请先设置代理用户名和密码', 'proxyAuthRequired');
  }
  return patch;
}

export function publicUpstream(row) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    host: row.host,
    port: row.port,
    username: row.username || '',
    hasPassword: Boolean(row.password),
    enabled: Boolean(row.enabled),
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function publicSettings(settings) {
  const { proxyPasswordHash, ...rest } = settings;
  return { ...rest, proxyAuthConfigured: Boolean(proxyPasswordHash) };
}
