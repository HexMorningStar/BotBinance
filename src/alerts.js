/**
 * Persistencia unificada en SQLite (node:sqlite) para:
 *  - Alertas personalizadas de precio (price_alerts)
 *  - Cooldowns anti-spam e histéresis de confirmación de 2 velas (state_kv)
 *  - Avisos de Break-even enviados (persisten tras reinicios de PM2)
 *  - Resultados posteriores (+4h / +24h) de alertas Favorable (context_outcomes)
 *  - Calibración histórica por rango de umbral (65-69, 70-74, 75+)
 *  - Silencio temporal de alertas informativas (/silenciar)
 *
 * Incluye migración segura automática desde data/alerts_store.json si existe.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const LEGACY_STORE_PATH = path.join(DATA_DIR, 'alerts_store.json');

let migrated = false;

function ensureMigrated() {
  if (migrated) return;
  migrated = true;
  const raw = db.getRawDb();
  if (!raw || !fs.existsSync(LEGACY_STORE_PATH)) return;
  if (db.getState('alerts_json_migrated', false)) return;

  try {
    const parsed = JSON.parse(fs.readFileSync(LEGACY_STORE_PATH, 'utf8'));
    const priceAlerts = Array.isArray(parsed.priceAlerts) ? parsed.priceAlerts : [];
    const outcomes = Array.isArray(parsed.outcomes) ? parsed.outcomes : [];
    const cooldowns = parsed.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {};

    const insAlert = raw.prepare(`
      INSERT OR IGNORE INTO price_alerts (id, symbol, target_price, direction, note, active, created_at, triggered_at, triggered_price)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const a of priceAlerts) {
      insAlert.run(
        String(a.id || crypto.randomBytes(4).toString('hex')),
        String(a.symbol || '').toUpperCase(),
        Number(a.targetPrice || 0),
        a.direction === 'below' ? 'below' : 'above',
        String(a.note || ''),
        a.active ? 1 : 0,
        String(a.createdAt || new Date().toISOString()),
        a.triggeredAt || null,
        a.triggeredPrice !== undefined ? Number(a.triggeredPrice) : null
      );
    }

    const insOut = raw.prepare(`
      INSERT OR IGNORE INTO context_outcomes (id, symbol, score, interval, alert_price, created_at, ts, pct_4h, pct_24h)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const o of outcomes) {
      insOut.run(
        String(o.id || crypto.randomBytes(4).toString('hex')),
        String(o.symbol || '').toUpperCase(),
        Number(o.score || 0),
        String(o.interval || '15m'),
        Number(o.alertPrice || 0),
        String(o.createdAt || new Date().toISOString()),
        Number(o.ts || Date.now()),
        o.pct4h !== null && o.pct4h !== undefined ? Number(o.pct4h) : null,
        o.pct24h !== null && o.pct24h !== undefined ? Number(o.pct24h) : null
      );
    }

    if (Object.keys(cooldowns).length > 0) {
      const existing = db.getJsonState('alert_cooldowns', {}) || {};
      db.setJsonState('alert_cooldowns', { ...cooldowns, ...existing });
    }
    db.setState('alerts_json_migrated', 'true');
  } catch (_) {
    // conservar archivo legacy si fallo
  }
}

// --- Configuracion dinamica de Telegram (modos: off | selectivo | alta) ---
const DEFAULT_TG_SETTINGS = {
  enabled: true,
  mode: 'selectivo',       // 'off' | 'selectivo' | 'alta'
  minScore: 78,            // En modo 'selectivo' solo avisa oportunidades muy fuertes
  cooldownMin: 240,        // Cooldown real persistido en SQLite (min)
  periodicReports: false,  // Reporte periodico cada N min (off en selectivo)
  srAlerts: false,         // Toques de soporte/resistencia (solo en 'alta')
  volSpikeAlerts: true,    // Picos extremos de volumen
};

function getTelegramSettings() {
  const saved = db.getJsonState('telegram_settings', null);
  const merged = { ...DEFAULT_TG_SETTINGS, ...(saved && typeof saved === 'object' ? saved : {}) };
  if (!['off', 'selectivo', 'alta'].includes(merged.mode)) merged.mode = 'selectivo';
  merged.enabled = Boolean(merged.enabled);
  merged.minScore = Math.min(95, Math.max(55, Math.round(Number(merged.minScore) || 78)));
  merged.cooldownMin = Math.min(1440, Math.max(15, Math.round(Number(merged.cooldownMin) || 240)));
  merged.periodicReports = Boolean(merged.periodicReports);
  merged.srAlerts = Boolean(merged.srAlerts);
  merged.volSpikeAlerts = Boolean(merged.volSpikeAlerts);
  return merged;
}

function setTelegramSettings(patch = {}) {
  const cur = getTelegramSettings();
  const next = { ...cur };
  if (patch.mode && ['off', 'selectivo', 'alta'].includes(patch.mode)) {
    next.mode = patch.mode;
    if (patch.mode === 'off') {
      next.enabled = false;
    } else if (patch.mode === 'selectivo') {
      next.enabled = true;
      next.minScore = patch.minScore !== undefined ? Number(patch.minScore) : 78;
      next.cooldownMin = patch.cooldownMin !== undefined ? Number(patch.cooldownMin) : 240;
      next.periodicReports = false;
      next.srAlerts = false;
      next.volSpikeAlerts = true;
    } else if (patch.mode === 'alta') {
      next.enabled = true;
      next.minScore = patch.minScore !== undefined ? Number(patch.minScore) : 68;
      next.cooldownMin = patch.cooldownMin !== undefined ? Number(patch.cooldownMin) : 60;
      next.periodicReports = true;
      next.srAlerts = true;
      next.volSpikeAlerts = true;
    }
  }
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (patch.minScore !== undefined) next.minScore = Math.min(95, Math.max(55, Math.round(Number(patch.minScore) || next.minScore)));
  if (patch.cooldownMin !== undefined) next.cooldownMin = Math.min(1440, Math.max(15, Math.round(Number(patch.cooldownMin) || next.cooldownMin)));
  if (patch.periodicReports !== undefined) next.periodicReports = Boolean(patch.periodicReports);
  if (patch.srAlerts !== undefined) next.srAlerts = Boolean(patch.srAlerts);
  if (patch.volSpikeAlerts !== undefined) next.volSpikeAlerts = Boolean(patch.volSpikeAlerts);

  db.setJsonState('telegram_settings', next);
  return next;
}

// --- Cooldowns anti-spam ---
function canSendEventAlert(key, cooldownMin = 120) {
  ensureMigrated();
  const cooldowns = db.getJsonState('alert_cooldowns', {}) || {};
  const lastMs = Number(cooldowns[key] || 0);
  return Date.now() - lastMs >= cooldownMin * 60 * 1000;
}

function markEventAlertSent(key) {
  ensureMigrated();
  const cooldowns = db.getJsonState('alert_cooldowns', {}) || {};
  cooldowns[key] = Date.now();
  db.setJsonState('alert_cooldowns', cooldowns);
}

// --- Confirmacion por 2 lecturas seguidas + histeresis para evitar spam lateral ---
function evaluateFavorableHysteresis({ symbol, score, statusTone, minScore = 70, cooldownMin = 120 }) {
  ensureMigrated();
  const states = db.getJsonState('fav_hysteresis', {}) || {};
  const cur = states[symbol] || { streak: 0, armed: true };
  const resetFloor = Math.max(40, minScore - 8);
  let shouldAlert = false;

  if (score >= minScore && statusTone === 'ok') {
    cur.streak = Math.min(10, Number(cur.streak || 0) + 1);
    if (cur.armed && cur.streak >= 2 && canSendEventAlert(`fav_${symbol}`, cooldownMin)) {
      shouldAlert = true;
      cur.armed = false;
      markEventAlertSent(`fav_${symbol}`);
    }
  } else {
    cur.streak = 0;
    if (score < resetFloor) {
      cur.armed = true;
    }
  }

  states[symbol] = cur;
  db.setJsonState('fav_hysteresis', states);
  return { shouldAlert, streak: cur.streak, armed: cur.armed };
}

// --- Break-even ya notificado (persistente entre reinicios) ---
function hasBreakEvenNotified(key) {
  ensureMigrated();
  const map = db.getJsonState('notified_be_ids', {}) || {};
  return Boolean(map[String(key)]);
}

function markBreakEvenNotified(key) {
  ensureMigrated();
  const map = db.getJsonState('notified_be_ids', {}) || {};
  map[String(key)] = Date.now();
  // Mantener ultimas 100 claves
  const entries = Object.entries(map);
  if (entries.length > 100) {
    entries.sort((a, b) => Number(b[1]) - Number(a[1]));
    db.setJsonState('notified_be_ids', Object.fromEntries(entries.slice(0, 100)));
  } else {
    db.setJsonState('notified_be_ids', map);
  }
}

// --- Silencio temporal para alertas informativas (/silenciar) ---
function setMuteMinutes(minutes) {
  const mins = Math.max(0, Math.min(1440, Math.floor(Number(minutes) || 0)));
  const until = mins > 0 ? Date.now() + mins * 60 * 1000 : 0;
  db.setState('alerts_mute_until', until);
  return getMuteStatus();
}

function getMuteStatus() {
  const until = Number(db.getState('alerts_mute_until', 0) || 0);
  const remainingMin = until > Date.now() ? Math.ceil((until - Date.now()) / 60000) : 0;
  return {
    muted: remainingMin > 0,
    until: until > 0 ? new Date(until).toISOString() : null,
    remainingMin,
  };
}

// --- Alertas personalizadas de precio ---
function listPriceAlerts() {
  ensureMigrated();
  const raw = db.getRawDb();
  if (!raw) return [];
  const rows = raw.prepare(`
    SELECT id, symbol, target_price, direction, note, active, created_at, triggered_at, triggered_price
    FROM price_alerts ORDER BY created_at DESC LIMIT 50
  `).all();
  return rows.map((r) => ({
    id: r.id,
    symbol: r.symbol,
    targetPrice: r.target_price,
    direction: r.direction,
    note: r.note || '',
    active: Boolean(r.active),
    createdAt: r.created_at,
    triggeredAt: r.triggered_at,
    triggeredPrice: r.triggered_price,
  }));
}

function addPriceAlert({ symbol, targetPrice, direction, note = '' }) {
  ensureMigrated();
  const pair = String(symbol || '').trim().toUpperCase();
  const price = Number(targetPrice);
  const dir = direction === 'below' ? 'below' : 'above';
  if (!pair || !/^[A-Z0-9]{5,20}$/.test(pair)) {
    throw new Error('Par inválido (ej. BTCUSDT).');
  }
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error('El precio objetivo debe ser mayor a 0.');
  }

  const alert = {
    id: crypto.randomBytes(4).toString('hex'),
    symbol: pair,
    targetPrice: price,
    direction: dir,
    note: String(note || '').slice(0, 80),
    active: true,
    createdAt: new Date().toISOString(),
    triggeredAt: null,
  };
  const raw = db.getRawDb();
  if (raw) {
    raw.prepare(`
      INSERT INTO price_alerts (id, symbol, target_price, direction, note, active, created_at, triggered_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, NULL)
    `).run(alert.id, alert.symbol, alert.targetPrice, alert.direction, alert.note, alert.createdAt);
  }
  return alert;
}

function removePriceAlert(id) {
  ensureMigrated();
  const raw = db.getRawDb();
  if (!raw) return false;
  const info = raw.prepare('DELETE FROM price_alerts WHERE id = ?').run(String(id));
  return Number(info.changes || 0) > 0;
}

function evaluatePriceAlerts(priceMap) {
  ensureMigrated();
  const raw = db.getRawDb();
  if (!raw) return [];
  const active = listPriceAlerts().filter((a) => a.active);
  const triggered = [];
  const upd = raw.prepare(`
    UPDATE price_alerts SET active = 0, triggered_at = ?, triggered_price = ? WHERE id = ?
  `);

  for (const a of active) {
    const live = Number(priceMap[a.symbol]);
    if (!Number.isFinite(live) || live <= 0) continue;
    const hit =
      (a.direction === 'above' && live >= a.targetPrice) ||
      (a.direction === 'below' && live <= a.targetPrice);
    if (hit) {
      const ts = new Date().toISOString();
      upd.run(ts, live, a.id);
      triggered.push({ ...a, active: false, triggeredAt: ts, triggeredPrice: live });
    }
  }
  return triggered;
}

// --- Evaluacion posterior (+4h / +24h) de alertas de contexto favorables ---
function recordContextAlert({ symbol, score, price, interval }) {
  ensureMigrated();
  const raw = db.getRawDb();
  if (!raw) return;
  raw.prepare(`
    INSERT INTO context_outcomes (id, symbol, score, interval, alert_price, created_at, ts, pct_4h, pct_24h)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)
  `).run(
    crypto.randomBytes(4).toString('hex'),
    String(symbol || '').toUpperCase(),
    Number(score || 0),
    String(interval || '15m'),
    Number(price || 0),
    new Date().toISOString(),
    Date.now()
  );
  raw.exec('DELETE FROM context_outcomes WHERE id NOT IN (SELECT id FROM context_outcomes ORDER BY ts DESC LIMIT 300)');
}

function evaluatePendingOutcomes(priceMap) {
  ensureMigrated();
  const raw = db.getRawDb();
  if (!raw) return;
  const rows = raw.prepare(`
    SELECT id, symbol, alert_price, ts, pct_4h, pct_24h
    FROM context_outcomes
    WHERE pct_4h IS NULL OR pct_24h IS NULL
  `).all();
  const now = Date.now();
  const upd4 = raw.prepare('UPDATE context_outcomes SET pct_4h = ? WHERE id = ?');
  const upd24 = raw.prepare('UPDATE context_outcomes SET pct_24h = ? WHERE id = ?');

  for (const o of rows) {
    const live = Number(priceMap[o.symbol]);
    if (!Number.isFinite(live) || live <= 0 || !o.alert_price) continue;
    const ageH = (now - Number(o.ts || 0)) / 3600000;
    const pct = Number((((live - o.alert_price) / o.alert_price) * 100).toFixed(2));
    if (o.pct_4h === null && ageH >= 4) upd4.run(pct, o.id);
    if (o.pct_24h === null && ageH >= 24) upd24.run(pct, o.id);
  }
}

function getOutcomeStats() {
  ensureMigrated();
  const raw = db.getRawDb();
  if (!raw) {
    return {
      totalAlerts: 0, evaluated4h: 0, winRate4h: null, avg4h: null,
      evaluated24h: 0, winRate24h: null, avg24h: null, calibration: {}, recent: [],
    };
  }
  const outcomes = raw.prepare(`
    SELECT id, symbol, score, interval, alert_price as alertPrice, created_at as createdAt, ts, pct_4h as pct4h, pct_24h as pct24h
    FROM context_outcomes ORDER BY ts DESC LIMIT 300
  `).all();

  const done4h = outcomes.filter((o) => o.pct4h !== null);
  const done24h = outcomes.filter((o) => o.pct24h !== null);
  const wins4h = done4h.filter((o) => o.pct4h > 0).length;
  const wins24h = done24h.filter((o) => o.pct24h > 0).length;
  const avg4h = done4h.length ? done4h.reduce((s, o) => s + o.pct4h, 0) / done4h.length : null;
  const avg24h = done24h.length ? done24h.reduce((s, o) => s + o.pct24h, 0) / done24h.length : null;

  // Calibracion por rango de umbral de score
  const calcBucket = (list) => {
    const e4 = list.filter((o) => o.pct4h !== null);
    const e24 = list.filter((o) => o.pct24h !== null);
    return {
      total: list.length,
      eval4h: e4.length,
      winRate4h: e4.length ? Math.round((e4.filter((o) => o.pct4h > 0).length / e4.length) * 100) : null,
      avg4h: e4.length ? Number((e4.reduce((s, o) => s + o.pct4h, 0) / e4.length).toFixed(2)) : null,
      eval24h: e24.length,
      avg24h: e24.length ? Number((e24.reduce((s, o) => s + o.pct24h, 0) / e24.length).toFixed(2)) : null,
    };
  };

  return {
    totalAlerts: outcomes.length,
    evaluated4h: done4h.length,
    winRate4h: done4h.length ? Math.round((wins4h / done4h.length) * 100) : null,
    avg4h: avg4h !== null ? Number(avg4h.toFixed(2)) : null,
    evaluated24h: done24h.length,
    winRate24h: done24h.length ? Math.round((wins24h / done24h.length) * 100) : null,
    avg24h: avg24h !== null ? Number(avg24h.toFixed(2)) : null,
    calibration: {
      '65-69': calcBucket(outcomes.filter((o) => o.score >= 65 && o.score <= 69)),
      '70-74': calcBucket(outcomes.filter((o) => o.score >= 70 && o.score <= 74)),
      '75+': calcBucket(outcomes.filter((o) => o.score >= 75)),
    },
    recent: outcomes.slice(0, 12),
  };
}

module.exports = {
  getTelegramSettings,
  setTelegramSettings,
  canSendEventAlert,
  markEventAlertSent,
  evaluateFavorableHysteresis,
  hasBreakEvenNotified,
  markBreakEvenNotified,
  setMuteMinutes,
  getMuteStatus,
  listPriceAlerts,
  addPriceAlert,
  removePriceAlert,
  evaluatePriceAlerts,
  recordContextAlert,
  evaluatePendingOutcomes,
  getOutcomeStats,
};
