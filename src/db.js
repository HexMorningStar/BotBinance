/**
 * Capa de persistencia atomica SQLite usando node:sqlite nativo (Node 22+).
 * Migraciones seguras idempotentes (CREATE TABLE IF NOT EXISTS / ALTER TABLE controlado).
 * Si el entorno no soporta node:sqlite, degrada sin errores a memoria/CSV.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'bot.sqlite');

let db = null;
let enabled = false;

function initDb() {
  if (db) return enabled;
  try {
    const { DatabaseSync } = require('node:sqlite');
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    db = new DatabaseSync(DB_PATH);
    db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fecha TEXT NOT NULL,
        par TEXT,
        order_id TEXT,
        tipo TEXT,
        lado TEXT,
        precio TEXT,
        cantidad TEXT,
        total_usdt TEXT,
        comision TEXT,
        activo_comision TEXT,
        estado TEXT,
        pnl_estimado TEXT,
        nota TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_par ON events(par);
      CREATE INDEX IF NOT EXISTS idx_events_fecha ON events(fecha);

      CREATE TABLE IF NOT EXISTS state_kv (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS revoked_sessions (
        jti TEXT PRIMARY KEY,
        exp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ip_rate_limits (
        ip TEXT PRIMARY KEY,
        failures_json TEXT NOT NULL,
        locked_until INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS dust_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fecha TEXT NOT NULL,
        par TEXT NOT NULL,
        base_asset TEXT NOT NULL,
        dust_delta TEXT NOT NULL,
        source_order_id TEXT,
        nota TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_dust_par ON dust_ledger(par);

      CREATE TABLE IF NOT EXISTS alerts_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        titulo TEXT NOT NULL,
        categoria TEXT,
        symbol TEXT,
        status TEXT NOT NULL,
        http_status INTEGER,
        attempts INTEGER NOT NULL DEFAULT 1,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_alerts_log_ts ON alerts_log(ts);

      CREATE TABLE IF NOT EXISTS price_alerts (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        target_price REAL NOT NULL,
        direction TEXT NOT NULL,
        note TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        triggered_at TEXT,
        triggered_price REAL
      );

      CREATE TABLE IF NOT EXISTS context_outcomes (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        score INTEGER NOT NULL,
        interval TEXT,
        alert_price REAL NOT NULL,
        created_at TEXT NOT NULL,
        ts INTEGER NOT NULL,
        pct_4h REAL,
        pct_24h REAL
      );
      CREATE INDEX IF NOT EXISTS idx_outcomes_ts ON context_outcomes(ts);

      CREATE TABLE IF NOT EXISTS futures_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        leverage INTEGER NOT NULL,
        margin_usdt REAL,
        notional_usdt REAL,
        qty TEXT,
        entry_price REAL,
        tp_price REAL,
        sl_price REAL,
        liq_price REAL,
        status TEXT NOT NULL,
        env TEXT NOT NULL,
        nota TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_futures_events_ts ON futures_events(ts);
    `);

    // Migracion controlada: columnas adicionales en futures_events
    const fCols = db.prepare('PRAGMA table_info(futures_events)').all();
    const ensureFutCol = (name, def) => {
      if (!fCols.some((c) => c.name === name)) {
        db.exec(`ALTER TABLE futures_events ADD COLUMN ${name} ${def}`);
      }
    };
    ensureFutCol('entry_tag', 'TEXT');
    ensureFutCol('order_type', "TEXT DEFAULT 'MARKET'");
    ensureFutCol('closed_at', 'TEXT');
    ensureFutCol('exit_price', 'REAL');
    ensureFutCol('close_reason', 'TEXT');

    // Migracion controlada: columna event_key para idempotencia de executionReport
    const cols = db.prepare('PRAGMA table_info(events)').all();
    if (!cols.some((c) => c.name === 'event_key')) {
      db.exec('ALTER TABLE events ADD COLUMN event_key TEXT');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_events_key ON events(event_key) WHERE event_key IS NOT NULL');

    enabled = true;
  } catch (_) {
    enabled = false;
  }
  return enabled;
}

function insertEvent(row, eventKey = null) {
  if (!initDb()) return false;
  try {
    const sql = eventKey
      ? `INSERT OR IGNORE INTO events (fecha, par, order_id, tipo, lado, precio, cantidad, total_usdt, comision, activo_comision, estado, pnl_estimado, nota, event_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      : `INSERT INTO events (fecha, par, order_id, tipo, lado, precio, cantidad, total_usdt, comision, activo_comision, estado, pnl_estimado, nota, event_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const stmt = db.prepare(sql);
    const info = stmt.run(
      row.fecha || '',
      row.par || '',
      String(row.order_id ?? ''),
      row.tipo || '',
      row.lado || '',
      String(row.precio ?? ''),
      String(row.cantidad ?? ''),
      String(row.total_usdt ?? ''),
      String(row.comision ?? '0'),
      row.activo_comision || '',
      row.estado || '',
      row.pnl_estimado || '',
      row.nota || '',
      eventKey
    );
    return info.changes > 0;
  } catch (_) {
    return false;
  }
}

function getRecentEvents(limit = 100) {
  if (!initDb()) return null;
  try {
    const stmt = db.prepare(`
      SELECT fecha, par, order_id, tipo, lado, precio, cantidad, total_usdt, comision, activo_comision, estado, pnl_estimado, nota
      FROM events ORDER BY id DESC LIMIT ?
    `);
    return stmt.all(Math.max(1, Math.min(2000, Number(limit) || 100)));
  } catch (_) {
    return null;
  }
}

// --- Key-Value persistente (kill_switch, last_reconciled_ts, etc.) ---
function getState(key, fallback = null) {
  if (!initDb()) return fallback;
  try {
    const row = db.prepare('SELECT value FROM state_kv WHERE key = ?').get(String(key));
    return row ? row.value : fallback;
  } catch (_) {
    return fallback;
  }
}

function getJsonState(key, fallback = null) {
  const raw = getState(key, null);
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function setState(key, value) {
  if (!initDb()) return false;
  try {
    const serialized = value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
    db.prepare(`
      INSERT INTO state_kv (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(key), serialized, new Date().toISOString());
    return true;
  } catch (_) {
    return false;
  }
}

function setJsonState(key, value) {
  return setState(key, value !== null && value !== undefined ? JSON.stringify(value) : '');
}

// --- Sesiones revocadas persistentes ---
function addRevokedSession(jti, exp) {
  if (!initDb()) return false;
  try {
    db.prepare('INSERT OR REPLACE INTO revoked_sessions (jti, exp) VALUES (?, ?)').run(String(jti), Number(exp));
    db.prepare('DELETE FROM revoked_sessions WHERE exp < ?').run(Date.now());
    return true;
  } catch (_) {
    return false;
  }
}

function isSessionRevoked(jti) {
  if (!initDb()) return false;
  try {
    const row = db.prepare('SELECT exp FROM revoked_sessions WHERE jti = ?').get(String(jti));
    return Boolean(row && Number(row.exp) >= Date.now());
  } catch (_) {
    return false;
  }
}

// --- Rate limit por IP persistente ---
function getIpRateLimit(ip) {
  if (!initDb()) return null;
  try {
    const row = db.prepare('SELECT failures_json, locked_until FROM ip_rate_limits WHERE ip = ?').get(String(ip));
    if (!row) return null;
    return {
      failures: JSON.parse(row.failures_json || '[]'),
      lockedUntil: Number(row.locked_until || 0),
    };
  } catch (_) {
    return null;
  }
}

function setIpRateLimit(ip, failures, lockedUntil) {
  if (!initDb()) return false;
  try {
    db.prepare(`
      INSERT INTO ip_rate_limits (ip, failures_json, locked_until)
      VALUES (?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET failures_json = excluded.failures_json, locked_until = excluded.locked_until
    `).run(String(ip), JSON.stringify(failures || []), Number(lockedUntil || 0));
    return true;
  } catch (_) {
    return false;
  }
}

function clearIpRateLimit(ip) {
  if (!initDb()) return false;
  try {
    db.prepare('DELETE FROM ip_rate_limits WHERE ip = ?').run(String(ip));
    return true;
  } catch (_) {
    return false;
  }
}

// --- Registro de remanente residual (dust_delta / DUST_CARRYOVER) ---
function recordDust({ par, baseAsset, dustDelta, sourceOrderId = '', nota = '' }) {
  if (!initDb()) return false;
  try {
    db.prepare(`
      INSERT INTO dust_ledger (fecha, par, base_asset, dust_delta, source_order_id, nota)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(),
      String(par || ''),
      String(baseAsset || ''),
      String(dustDelta ?? '0'),
      String(sourceOrderId ?? ''),
      String(nota || 'DUST_CARRYOVER')
    );
    return true;
  } catch (_) {
    return false;
  }
}

function getDustSummary() {
  if (!initDb()) return [];
  try {
    return db.prepare(`
      SELECT id, fecha, par, base_asset, dust_delta, source_order_id, nota
      FROM dust_ledger ORDER BY id DESC LIMIT 50
    `).all();
  } catch (_) {
    return [];
  }
}

function logAlertDelivery({ titulo, categoria = 'info', symbol = '', status, httpStatus = null, attempts = 1, error = '' }) {
  if (!initDb()) return false;
  try {
    db.prepare(`
      INSERT INTO alerts_log (ts, titulo, categoria, symbol, status, http_status, attempts, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(),
      String(titulo || '').slice(0, 200),
      String(categoria || 'info').slice(0, 40),
      String(symbol || '').slice(0, 20),
      String(status || 'UNKNOWN'),
      httpStatus !== null && httpStatus !== undefined ? Number(httpStatus) : null,
      Number(attempts || 1),
      String(error || '').slice(0, 300)
    );
    // Mantener tabla acotada (ultimos 500 registros)
    db.exec('DELETE FROM alerts_log WHERE id NOT IN (SELECT id FROM alerts_log ORDER BY id DESC LIMIT 500)');
    return true;
  } catch (_) {
    return false;
  }
}

function getAlertLogs(limit = 50) {
  if (!initDb()) return [];
  try {
    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    return db.prepare(`
      SELECT id, ts, titulo, categoria, symbol, status, http_status, attempts, error
      FROM alerts_log ORDER BY id DESC LIMIT ?
    `).all(safeLimit);
  } catch (_) {
    return [];
  }
}

function getAlertLogSummary() {
  if (!initDb()) return { sent: 0, failed: 0, silenced: 0, total: 0 };
  try {
    const rows = db.prepare('SELECT status, COUNT(*) as c FROM alerts_log GROUP BY status').all();
    const out = { sent: 0, failed: 0, silenced: 0, total: 0 };
    for (const r of rows) {
      const c = Number(r.c || 0);
      out.total += c;
      if (r.status === 'SENT') out.sent += c;
      else if (r.status === 'FAILED') out.failed += c;
      else if (r.status === 'SILENCED') out.silenced += c;
    }
    return out;
  } catch (_) {
    return { sent: 0, failed: 0, silenced: 0, total: 0 };
  }
}

function isEnabled() {
  return initDb();
}

function recordFuturesEvent(ev) {
  if (!initDb()) return false;
  try {
    db.prepare(`
      INSERT INTO futures_events (ts, symbol, side, leverage, margin_usdt, notional_usdt, qty, entry_price, tp_price, sl_price, liq_price, status, env, nota, entry_tag, order_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(),
      String(ev.symbol || ''),
      String(ev.side || ''),
      Number(ev.leverage || 1),
      Number(ev.marginUsdt || 0),
      Number(ev.notionalUsdt || 0),
      String(ev.qty || ''),
      Number(ev.entryPrice || 0),
      Number(ev.tpPrice || 0),
      Number(ev.slPrice || 0),
      Number(ev.liqPrice || 0),
      String(ev.status || ''),
      String(ev.env || 'TESTNET'),
      String(ev.nota || '').slice(0, 240),
      String(ev.entryTag || '').slice(0, 50),
      String(ev.orderType || 'MARKET').slice(0, 20)
    );
    return true;
  } catch (_) {
    return false;
  }
}

function closeFuturesSimulation(id, { exitPrice, closeReason = 'MANUAL' }) {
  if (!initDb()) return false;
  try {
    const info = db.prepare(`
      UPDATE futures_events
      SET status = 'CLOSED_MANUAL', exit_price = ?, closed_at = ?, close_reason = ?
      WHERE id = ? AND status = 'SIMULACION'
    `).run(Number(exitPrice || 0), new Date().toISOString(), String(closeReason || 'MANUAL'), Number(id));
    return Number(info.changes || 0) > 0;
  } catch (_) {
    return false;
  }
}

function getFuturesEvents(limit = 50) {
  if (!initDb()) return [];
  try {
    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    return db.prepare(`
      SELECT id, ts, symbol, side, leverage, margin_usdt, notional_usdt, qty, entry_price, tp_price, sl_price, liq_price, status, env, nota, entry_tag, order_type, closed_at, exit_price, close_reason
      FROM futures_events ORDER BY id DESC LIMIT ?
    `).all(safeLimit);
  } catch (_) {
    return [];
  }
}

module.exports = {
  initDb,
  getRawDb: () => (initDb() ? db : null),
  insertEvent,
  getRecentEvents,
  getState,
  getJsonState,
  setState,
  setJsonState,
  addRevokedSession,
  isSessionRevoked,
  getIpRateLimit,
  setIpRateLimit,
  clearIpRateLimit,
  recordDust,
  getDustSummary,
  logAlertDelivery,
  getAlertLogs,
  getAlertLogSummary,
  recordFuturesEvent,
  closeFuturesSimulation,
  getFuturesEvents,
  isEnabled,
  DB_PATH,
};
