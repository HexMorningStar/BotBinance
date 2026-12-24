/**
 * Capa de persistencia atomica SQLite usando node:sqlite nativo (Node 22+).
 * Si el entorno no soporta node:sqlite, degrada sin errores a CSV.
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
    `);
    enabled = true;
  } catch (_) {
    enabled = false;
  }
  return enabled;
}

function insertEvent(row) {
  if (!initDb()) return false;
  try {
    const stmt = db.prepare(`
      INSERT INTO events (fecha, par, order_id, tipo, lado, precio, cantidad, total_usdt, comision, activo_comision, estado, pnl_estimado, nota)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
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
      row.nota || ''
    );
    return true;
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

function isEnabled() {
  return initDb();
}

module.exports = {
  initDb,
  insertEvent,
  getRecentEvents,
  isEnabled,
  DB_PATH,
};
