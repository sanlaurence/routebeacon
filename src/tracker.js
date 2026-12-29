import { randomUUID } from 'node:crypto';

export class ConnectionTracker {
  constructor(store, { now = () => Date.now() } = {}) {
    this.store = store;
    this.now = now;
    this.active = new Map();
  }

  begin({ protocol, clientIp, targetHost, targetPort, initialSourceId = null }) {
    const id = `c_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const startedAt = this.now();
    const record = {
      id,
      startedAt,
      clientIp: normalizeIp(clientIp),
      protocol,
      targetHost,
      targetPort,
      sourceId: initialSourceId ?? 'pending',
      status: 'connecting',
      bytesUp: 0,
      bytesDown: 0,
    };
    this.active.set(id, record);
    try {
      this.store.touchClient({ ip: record.clientIp, protocol, target: `${targetHost}:${targetPort}`, ts: startedAt });
    } catch {
      // Stats persistence must never take down the proxy data path.
    }
    return {
      id,
      setSource: (sourceId) => {
        record.sourceId = sourceId;
      },
      setConnected: () => {
        record.status = 'active';
      },
      addBytes: (up = 0, down = 0) => {
        record.bytesUp += up;
        record.bytesDown += down;
      },
      finish: ({ status = 'closed', error = null } = {}) => {
        if (!this.active.has(id)) return;
        this.active.delete(id);
        const endedAt = this.now();
        const finalStatus = error ? 'failed' : status === 'active' ? 'closed' : status;
        const payload = {
          ...record,
          endedAt,
          status: finalStatus,
          error: error ? String(error.message ?? error) : null,
          durationMs: Math.max(0, endedAt - startedAt),
        };
        try {
          this.store.addConnection(payload);
          if (record.bytesUp || record.bytesDown) this.store.addClientTraffic(record.clientIp, record.bytesUp, record.bytesDown);
        } catch {
          // Keep proxy availability independent from analytics persistence.
        }
      },
      snapshot: () => ({ ...record, startedAt, connected: record.status === 'active' }),
    };
  }

  activeConnections() {
    return [...this.active.values()].map((record) => ({
      ...record,
      startedAt: record.startedAt,
      durationMs: Math.max(0, this.now() - record.startedAt),
    })).sort((a, b) => b.startedAt - a.startedAt);
  }
}

function normalizeIp(ip = '') {
  return String(ip).replace(/^::ffff:/, '') || 'unknown';
}
