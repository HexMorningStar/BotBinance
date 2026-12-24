/**
 * Persistencia de alertas personalizadas de precio, cooldowns anti-spam
 * y seguimiento posterior (+4h / +24h) de alertas de contexto favorables.
 * Se guarda en data/alerts_store.json (ignorado por Git).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'alerts_store.json');

function loadStore() {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      return {
        priceAlerts: Array.isArray(parsed.priceAlerts) ? parsed.priceAlerts : [],
        cooldowns: parsed.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {},
        outcomes: Array.isArray(parsed.outcomes) ? parsed.outcomes : [],
      };
    }
  } catch (_) {
    // rebuild clean store
  }
  return { priceAlerts: [], cooldowns: {}, outcomes: [] };
}

function saveStore(store) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
  } catch (_) {
    // ignore disk errors
  }
}

// --- Cooldowns anti-spam para alertas de evento ---
function canSendEventAlert(key, cooldownMin = 120) {
  const store = loadStore();
  const lastMs = Number(store.cooldowns[key] || 0);
  return Date.now() - lastMs >= cooldownMin * 60 * 1000;
}

function markEventAlertSent(key) {
  const store = loadStore();
  store.cooldowns[key] = Date.now();
  saveStore(store);
}

// --- Alertas personalizadas de precio ---
function listPriceAlerts() {
  return loadStore().priceAlerts;
}

function addPriceAlert({ symbol, targetPrice, direction, note = '' }) {
  const pair = String(symbol || '').trim().toUpperCase();
  const price = Number(targetPrice);
  const dir = direction === 'below' ? 'below' : 'above';
  if (!pair || !/^[A-Z0-9]{5,20}$/.test(pair)) {
    throw new Error('Par inválido (ej. BTCUSDT).');
  }
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error('El precio objetivo debe ser mayor a 0.');
  }

  const store = loadStore();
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
  store.priceAlerts.unshift(alert);
  store.priceAlerts = store.priceAlerts.slice(0, 50);
  saveStore(store);
  return alert;
}

function removePriceAlert(id) {
  const store = loadStore();
  const before = store.priceAlerts.length;
  store.priceAlerts = store.priceAlerts.filter((a) => a.id !== id);
  saveStore(store);
  return store.priceAlerts.length < before;
}

function evaluatePriceAlerts(priceMap) {
  const store = loadStore();
  const triggered = [];
  let dirty = false;

  for (const a of store.priceAlerts) {
    if (!a.active) continue;
    const live = Number(priceMap[a.symbol]);
    if (!Number.isFinite(live) || live <= 0) continue;

    const hit =
      (a.direction === 'above' && live >= a.targetPrice) ||
      (a.direction === 'below' && live <= a.targetPrice);

    if (hit) {
      a.active = false;
      a.triggeredAt = new Date().toISOString();
      a.triggeredPrice = live;
      triggered.push({ ...a });
      dirty = true;
    }
  }

  if (dirty) saveStore(store);
  return triggered;
}

// --- Evaluacion posterior (+4h / +24h) de alertas de contexto favorables ---
function recordContextAlert({ symbol, score, price, interval }) {
  const store = loadStore();
  store.outcomes.unshift({
    id: crypto.randomBytes(4).toString('hex'),
    symbol,
    score,
    interval,
    alertPrice: Number(price),
    createdAt: new Date().toISOString(),
    ts: Date.now(),
    pct4h: null,
    pct24h: null,
  });
  store.outcomes = store.outcomes.slice(0, 200);
  saveStore(store);
}

function evaluatePendingOutcomes(priceMap) {
  const store = loadStore();
  const now = Date.now();
  let dirty = false;

  for (const o of store.outcomes) {
    const live = Number(priceMap[o.symbol]);
    if (!Number.isFinite(live) || live <= 0 || !o.alertPrice) continue;
    const ageH = (now - Number(o.ts || 0)) / 3600000;
    const pct = Number((((live - o.alertPrice) / o.alertPrice) * 100).toFixed(2));

    if (o.pct4h === null && ageH >= 4) {
      o.pct4h = pct;
      dirty = true;
    }
    if (o.pct24h === null && ageH >= 24) {
      o.pct24h = pct;
      dirty = true;
    }
  }

  if (dirty) saveStore(store);
}

function getOutcomeStats() {
  const outcomes = loadStore().outcomes;
  const done4h = outcomes.filter((o) => o.pct4h !== null);
  const done24h = outcomes.filter((o) => o.pct24h !== null);
  const wins4h = done4h.filter((o) => o.pct4h > 0).length;
  const wins24h = done24h.filter((o) => o.pct24h > 0).length;
  const avg4h = done4h.length ? done4h.reduce((s, o) => s + o.pct4h, 0) / done4h.length : null;
  const avg24h = done24h.length ? done24h.reduce((s, o) => s + o.pct24h, 0) / done24h.length : null;

  return {
    totalAlerts: outcomes.length,
    evaluated4h: done4h.length,
    winRate4h: done4h.length ? Math.round((wins4h / done4h.length) * 100) : null,
    avg4h: avg4h !== null ? Number(avg4h.toFixed(2)) : null,
    evaluated24h: done24h.length,
    winRate24h: done24h.length ? Math.round((wins24h / done24h.length) * 100) : null,
    avg24h: avg24h !== null ? Number(avg24h.toFixed(2)) : null,
    recent: outcomes.slice(0, 10),
  };
}

module.exports = {
  canSendEventAlert,
  markEventAlertSent,
  listPriceAlerts,
  addPriceAlert,
  removePriceAlert,
  evaluatePriceAlerts,
  recordContextAlert,
  evaluatePendingOutcomes,
  getOutcomeStats,
};
