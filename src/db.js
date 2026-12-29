import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS, publicSettings, publicUpstream, ValidationError } from './models.js';
import { hashPassword, newId, verifyPassword } from './auth.js';

export class Store {
  constructor(dbPath, { now = () => Date.now() } = {}) {
    this.now = now;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS upstreams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        password TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS probe_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        ok INTEGER NOT NULL,
        latency_ms REAL,
        status_code INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_probe_ts ON probe_samples(ts);
      CREATE INDEX IF NOT EXISTS idx_probe_source_ts ON probe_samples(source_id, ts);
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        client_ip TEXT NOT NULL,
        protocol TEXT NOT NULL,
        target_host TEXT NOT NULL,
        target_port INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        bytes_up INTEGER NOT NULL DEFAULT 0,
        bytes_down INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_connections_started ON connections(started_at);
      CREATE TABLE IF NOT EXISTS clients (
        ip TEXT PRIMARY KEY,
        label TEXT NOT NULL DEFAULT '',
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        connections INTEGER NOT NULL DEFAULT 0,
        bytes_up INTEGER NOT NULL DEFAULT 0,
        bytes_down INTEGER NOT NULL DEFAULT 0,
        last_protocol TEXT,
        last_target TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        data TEXT
      );
    `);
  }

  close() {
    this.db.close();
  }

  // ---------- settings ----------
  getSettings() {
    const settings = { ...DEFAULT_SETTINGS, proxyPasswordHash: '' };
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    for (const row of rows) {
      try {
        settings[row.key] = JSON.parse(row.value);
      } catch {
        // Ignore malformed legacy values instead of breaking boot.
      }
    }
    return settings;
  }

  getPublicSettings() {
    return publicSettings(this.getSettings());
  }

  saveSettings(patch) {
    const upsert = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    this.db.exec('BEGIN');
    try {
      for (const [key, value] of Object.entries(patch)) {
        upsert.run(key, JSON.stringify(value));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---------- users & sessions ----------
  hasUsers() {
    return Boolean(this.db.prepare('SELECT 1 FROM users LIMIT 1').get());
  }

  createUser(username, password) {
    const now = this.now();
    this.db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run(username, hashPassword(password), now);
  }

  verifyUser(username, password) {
    const row = this.db.prepare('SELECT username, password_hash FROM users WHERE username = ?').get(username);
    return row && verifyPassword(password, row.password_hash) ? row.username : null;
  }

  setPassword(username, password) {
    const result = this.db.prepare('UPDATE users SET password_hash = ? WHERE username = ?').run(hashPassword(password), username);
    if (result.changes === 0) throw new ValidationError('用户不存在', 'username');
    this.db.prepare('DELETE FROM sessions WHERE username = ?').run(username);
  }

  createSession(tokenHash, username, ttlMs) {
    const now = this.now();
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    this.db.prepare('INSERT INTO sessions (token_hash, username, created_at, expires_at) VALUES (?, ?, ?, ?)').run(tokenHash, username, now, now + ttlMs);
  }

  getSession(tokenHash) {
    const row = this.db.prepare('SELECT username, expires_at FROM sessions WHERE token_hash = ?').get(tokenHash);
    if (!row) return null;
    if (row.expires_at <= this.now()) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    return row.username;
  }

  deleteSession(tokenHash) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  // ---------- upstreams ----------
  listUpstreams() {
    return this.db.prepare('SELECT * FROM upstreams ORDER BY position ASC, created_at ASC').all().map(publicUpstream);
  }

  listUpstreamsWithSecrets() {
    return this.db.prepare('SELECT * FROM upstreams ORDER BY position ASC, created_at ASC').all();
  }

  getUpstream(id, { withSecret = false } = {}) {
    const row = this.db.prepare('SELECT * FROM upstreams WHERE id = ?').get(id);
    if (!row) return null;
    return withSecret ? row : publicUpstream(row);
  }

  createUpstream(input) {
    const now = this.now();
    const id = newId('src');
    const next = this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM upstreams').get().pos;
    this.db.prepare(`
      INSERT INTO upstreams (id, name, type, host, port, username, password, enabled, position, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.name, input.type, input.host, input.port, input.username ?? '', input.password ?? '', input.enabled ? 1 : 0, next, now, now);
    return this.getUpstream(id);
  }

  updateUpstream(id, patch) {
    const existing = this.db.prepare('SELECT * FROM upstreams WHERE id = ?').get(id);
    if (!existing) return null;
    const next = { ...existing };
    for (const key of ['name', 'type', 'host', 'port', 'username', 'password', 'enabled']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = key === 'enabled' ? (patch[key] ? 1 : 0) : patch[key];
    }
    this.db.prepare(`
      UPDATE upstreams SET name = ?, type = ?, host = ?, port = ?, username = ?, password = ?, enabled = ?, updated_at = ? WHERE id = ?
    `).run(next.name, next.type, next.host, next.port, next.username, next.password, next.enabled, this.now(), id);
    return this.getUpstream(id);
  }

  deleteUpstream(id) {
    return this.db.prepare('DELETE FROM upstreams WHERE id = ?').run(id).changes > 0;
  }

  reorderUpstreams(ids) {
    const existing = this.listUpstreams().map((row) => row.id);
    if (ids.length !== existing.length || new Set(ids).size !== ids.length || ids.some((id) => !existing.includes(id))) {
      throw new ValidationError('排序列表必须恰好包含所有现有代理源', 'ids');
    }
    const update = this.db.prepare('UPDATE upstreams SET position = ?, updated_at = ? WHERE id = ?');
    this.db.exec('BEGIN');
    try {
      const now = this.now();
      ids.forEach((id, index) => update.run(index, now, id));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.listUpstreams();
  }

  // ---------- telemetry ----------
  addProbeSample({ ts, sourceId, ok, latencyMs = null, statusCode = null, error = null }) {
    this.db.prepare('INSERT INTO probe_samples (ts, source_id, ok, latency_ms, status_code, error) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ts, sourceId, ok ? 1 : 0, latencyMs, statusCode, error);
  }

  listProbeSamples(since) {
    return this.db.prepare('SELECT ts, source_id AS sourceId, ok, latency_ms AS latencyMs, status_code AS statusCode, error FROM probe_samples WHERE ts >= ? ORDER BY ts ASC').all(since);
  }

  addConnection(record) {
    this.db.prepare(`
      INSERT INTO connections (id, started_at, ended_at, client_ip, protocol, target_host, target_port, source_id, status, error, bytes_up, bytes_down, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.id, record.startedAt, record.endedAt ?? null, record.clientIp, record.protocol, record.targetHost, record.targetPort, record.sourceId, record.status, record.error ?? null, record.bytesUp ?? 0, record.bytesDown ?? 0, record.durationMs ?? 0);
  }

  listConnections(limit = 80) {
    return this.db.prepare(`
      SELECT id, started_at AS startedAt, ended_at AS endedAt, client_ip AS clientIp, protocol, target_host AS targetHost,
             target_port AS targetPort, source_id AS sourceId, status, error, bytes_up AS bytesUp, bytes_down AS bytesDown, duration_ms AS durationMs
      FROM connections ORDER BY started_at DESC LIMIT ?
    `).all(limit);
  }

  sourceTrafficTotals(since = 0) {
    return this.db.prepare(`
      SELECT source_id AS sourceId, COUNT(*) AS connections, COALESCE(SUM(bytes_up), 0) AS bytesUp, COALESCE(SUM(bytes_down), 0) AS bytesDown,
             COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
      FROM connections WHERE started_at >= ? GROUP BY source_id
    `).all(since);
  }

  touchClient({ ip, protocol, target, ts }) {
    this.db.prepare(`
      INSERT INTO clients (ip, first_seen, last_seen, connections, last_protocol, last_target)
      VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET last_seen = excluded.last_seen, connections = clients.connections + 1,
        last_protocol = excluded.last_protocol, last_target = excluded.last_target
    `).run(ip, ts, ts, protocol, target);
  }

  addClientTraffic(ip, up, down) {
    this.db.prepare('UPDATE clients SET bytes_up = bytes_up + ?, bytes_down = bytes_down + ? WHERE ip = ?').run(up, down, ip);
  }

  listClients() {
    return this.db.prepare(`
      SELECT ip, label, first_seen AS firstSeen, last_seen AS lastSeen, connections, bytes_up AS bytesUp, bytes_down AS bytesDown,
             last_protocol AS lastProtocol, last_target AS lastTarget
      FROM clients ORDER BY last_seen DESC LIMIT 200
    `).all();
  }

  labelClient(ip, label) {
    const clean = String(label ?? '').trim().slice(0, 60);
    const result = this.db.prepare('UPDATE clients SET label = ? WHERE ip = ?').run(clean, ip);
    return result.changes > 0;
  }

  addEvent(type, message, data = null, ts = this.now()) {
    this.db.prepare('INSERT INTO events (ts, type, message, data) VALUES (?, ?, ?, ?)').run(ts, type, message, data ? JSON.stringify(data) : null);
    this.db.prepare('DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 1000)').run();
  }

  listEvents(limit = 60) {
    return this.db.prepare('SELECT id, ts, type, message, data FROM events ORDER BY id DESC LIMIT ?').all(limit).map((row) => ({
      ...row,
      data: row.data ? safeJson(row.data) : null,
    }));
  }

  prune(retentionDays = 14) {
    const cutoff = this.now() - retentionDays * 86400_000;
    this.db.prepare('DELETE FROM probe_samples WHERE ts < ?').run(cutoff);
    this.db.prepare('DELETE FROM connections WHERE started_at < ?').run(cutoff);
  }
}

function safeJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
