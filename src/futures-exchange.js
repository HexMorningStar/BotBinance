/**
 * Cliente REST para Binance USDS-M Futures (aislado de Spot).
 * Soporta Testnet (https://testnet.binancefuture.com) por defecto y Produccion (https://fapi.binance.com).
 * Las consultas de mercado publicas funcionan SIN API keys de Futuros.
 */
const crypto = require('crypto');
const axios = require('axios');
const config = require('./config');

const TESTNET_FAPI = 'https://testnet.binancefuture.com';
const PROD_FAPI = 'https://fapi.binance.com';
const TESTNET_FWS = 'wss://stream.binancefuture.com/ws';
const PROD_FWS = 'wss://fstream.binance.com/ws';

const baseUrl = config.futuresUseTestnet ? TESTNET_FAPI : PROD_FAPI;
const wsStreamUrl = config.futuresUseTestnet ? TESTNET_FWS : PROD_FWS;
// Para datos publicos de velas/funding reales, se usa fapi.binance.com siempre que se quiera referencia real
const publicDataUrl = PROD_FAPI;

const http = axios.create({
  baseURL: baseUrl,
  timeout: 12000,
});

const publicHttp = axios.create({
  baseURL: publicDataUrl,
  timeout: 12000,
});

const ALLOWED_INTERVALS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d']);
const exchangeInfoCache = new Map();
let timeOffsetMs = 0;
let lastSyncMs = 0;

function countDecimals(stepStr) {
  const s = String(stepStr || '').trim();
  if (!s.includes('.')) return 0;
  return s.replace(/0+$/, '').split('.')[1]?.length || 0;
}

function floorToStep(value, step) {
  const v = Number(value);
  const s = Number(step);
  if (!Number.isFinite(v) || !Number.isFinite(s) || s <= 0) return 0;
  const dec = countDecimals(step);
  const factor = 10 ** Math.max(dec, 8);
  const steps = Math.floor((v * factor + 1e-9) / (s * factor));
  return Number((steps * s).toFixed(dec));
}

function formatByStep(value, step) {
  const dec = countDecimals(step);
  return floorToStep(value, step).toFixed(dec);
}

function traducirErrorFuturos(err) {
  const resp = err && err.response;
  if (!resp) {
    return new Error(`Error de red con Binance Futures: ${err.message}`);
  }
  const code = resp.data && resp.data.code;
  const msg = (resp.data && resp.data.msg) || err.message;
  const map = {
    '-1021': 'Timestamp fuera de sincronía con Binance Futures.',
    '-2015': 'API Key/Secret de Futuros inválida, sin permiso Futures o IP no autorizada.',
    '-2019': 'Margen insuficiente en tu billetera de Futuros.',
    '-4003': 'Cantidad menor o igual a cero.',
    '-4046': 'Ya estaba configurado en modo ISOLATED (no requiere cambio).',
    '-4061': 'El positionSide no coincide con tu modo de posición (One-Way vs Hedge).',
    '-4164': 'El monto notional no alcanza el mínimo permitido por el contrato (ej. $100 en BTCUSDT).',
  };
  const extra = map[String(code)] ? ` — ${map[String(code)]}` : '';
  return new Error(`[Futures HTTP ${resp.status} | código ${code ?? '?'}] ${msg}${extra}`);
}

async function syncTime(force = false) {
  if (!force && Date.now() - lastSyncMs < 5 * 60 * 1000) return timeOffsetMs;
  const { data } = await http.get('/fapi/v1/time');
  timeOffsetMs = Number(data.serverTime) - Date.now();
  lastSyncMs = Date.now();
  return timeOffsetMs;
}

async function signedRequest(method, endpoint, params = {}) {
  if (!config.hasFuturesCredentials()) {
    throw new Error('Configura FUTURES_API_KEY y FUTURES_API_SECRET en config.env para operar en Futuros.');
  }
  await syncTime(false);
  const full = {
    ...params,
    recvWindow: config.recvWindow || 5000,
    timestamp: Date.now() + timeOffsetMs,
  };
  const qs = Object.entries(full)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  const sig = crypto
    .createHmac('sha256', config.futuresApiSecret)
    .update(qs)
    .digest('hex');

  try {
    const { data } = await http.request({
      method,
      url: `${endpoint}?${qs}&signature=${sig}`,
      headers: { 'X-MBX-APIKEY': config.futuresApiKey },
    });
    return data;
  } catch (err) {
    throw traducirErrorFuturos(err);
  }
}

async function getContractFilters(symbol) {
  const pair = String(symbol || '').trim().toUpperCase();
  const cached = exchangeInfoCache.get(pair);
  if (cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) return cached.data;

  const client = config.futuresUseTestnet ? publicHttp : http;
  const { data } = await client.get('/fapi/v1/exchangeInfo');
  const info = (data.symbols || []).find((s) => s.symbol === pair);
  if (!info) throw new Error(`Contrato perpetuo ${pair} no encontrado en Binance Futures.`);

  const lot = info.filters.find((f) => f.filterType === 'LOT_SIZE');
  const price = info.filters.find((f) => f.filterType === 'PRICE_FILTER');
  const minNotional = info.filters.find((f) => f.filterType === 'MIN_NOTIONAL');

  const out = {
    symbol: info.symbol,
    baseAsset: info.baseAsset,
    quoteAsset: info.quoteAsset,
    stepSize: lot ? lot.stepSize : '0.001',
    minQty: lot ? Number(lot.minQty) : 0,
    tickSize: price ? price.tickSize : '0.1',
    minNotional: minNotional ? Number(minNotional.notional || 5) : 5,
    status: info.status,
  };
  exchangeInfoCache.set(pair, { fetchedAt: Date.now(), data: out });
  return out;
}

async function getPremiumIndex(symbol) {
  const pair = String(symbol || '').trim().toUpperCase();
  const { data } = await publicHttp.get('/fapi/v1/premiumIndex', { params: { symbol: pair } });
  return {
    symbol: data.symbol,
    markPrice: Number(data.markPrice),
    indexPrice: Number(data.indexPrice),
    lastFundingRate: Number(data.lastFundingRate),
    lastFundingPct: Number((Number(data.lastFundingRate) * 100).toFixed(4)),
    nextFundingTime: Number(data.nextFundingTime),
  };
}

async function getLastPrice(symbol) {
  const pair = String(symbol || '').trim().toUpperCase();
  const { data } = await publicHttp.get('/fapi/v1/ticker/price', { params: { symbol: pair } });
  return Number(data.price);
}

async function getOpenInterest(symbol) {
  const pair = String(symbol || '').trim().toUpperCase();
  const { data } = await publicHttp.get('/fapi/v1/openInterest', { params: { symbol: pair } });
  return Number(data.openInterest);
}

async function getGlobalLongShortRatio(symbol, period = '15m') {
  const pair = String(symbol || '').trim().toUpperCase();
  const safePeriod = ['5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d'].includes(period) ? period : '15m';
  const { data } = await publicHttp.get('/futures/data/globalLongShortAccountRatio', {
    params: { symbol: pair, period: safePeriod, limit: 1 },
  });
  const row = Array.isArray(data) && data.length ? data[0] : null;
  if (!row) return null;
  return {
    longShortRatio: Number(Number(row.longShortRatio || 1).toFixed(2)),
    longAccountPct: Number((Number(row.longAccount || 0.5) * 100).toFixed(1)),
    shortAccountPct: Number((Number(row.shortAccount || 0.5) * 100).toFixed(1)),
  };
}

async function getFundingHistory(symbol, limit = 8) {
  const pair = String(symbol || '').trim().toUpperCase();
  const safeLimit = Math.min(24, Math.max(1, parseInt(limit, 10) || 8));
  const { data } = await publicHttp.get('/fapi/v1/fundingRate', {
    params: { symbol: pair, limit: safeLimit },
  });
  return (Array.isArray(data) ? data : []).map((f) => ({
    fundingTime: Number(f.fundingTime),
    fundingRate: Number(f.fundingRate),
    fundingPct: Number((Number(f.fundingRate) * 100).toFixed(4)),
    markPrice: Number(f.markPrice || 0),
  }));
}

async function getKlines(symbol, interval = '15m', limit = 200) {
  const pair = String(symbol || '').trim().toUpperCase();
  const tf = String(interval || '15m').trim();
  if (!ALLOWED_INTERVALS.has(tf)) throw new Error(`Temporalidad inválida: ${tf}`);
  const safeLimit = Math.min(1000, Math.max(20, parseInt(limit, 10) || 200));
  const { data } = await publicHttp.get('/fapi/v1/klines', {
    params: { symbol: pair, interval: tf, limit: safeLimit },
  });
  return data.map((k) => ({
    openTime: Number(k[0]),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    closeTime: Number(k[6]),
  }));
}

async function getKlinesExtended(symbol, interval = '15m', totalLimit = 1000) {
  const pair = String(symbol || '').trim().toUpperCase();
  const tf = String(interval || '15m').trim();
  if (!ALLOWED_INTERVALS.has(tf)) throw new Error(`Temporalidad inválida: ${tf}`);
  const target = Math.min(3000, Math.max(50, parseInt(totalLimit, 10) || 1000));
  const map = new Map();
  let endTime = null;
  let safety = 0;

  while (map.size < target && safety < 5) {
    safety += 1;
    const batch = Math.min(1000, target - map.size);
    const params = { symbol: pair, interval: tf, limit: batch };
    if (endTime !== null) params.endTime = endTime;
    const { data } = await publicHttp.get('/fapi/v1/klines', { params });
    if (!Array.isArray(data) || data.length === 0) break;
    let oldest = Infinity;
    let added = 0;
    for (const k of data) {
      const ot = Number(k[0]);
      if (ot < oldest) oldest = ot;
      if (!map.has(ot)) {
        map.set(ot, {
          openTime: ot,
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          volume: Number(k[5]),
          closeTime: Number(k[6]),
        });
        added += 1;
      }
    }
    if (added === 0 || !Number.isFinite(oldest) || data.length < batch) break;
    endTime = oldest - 1;
  }

  return Array.from(map.values())
    .sort((a, b) => a.openTime - b.openTime)
    .slice(-target);
}

async function getOrderBookSnapshot(symbol, limit = 20) {
  const pair = String(symbol || '').trim().toUpperCase();
  const { data } = await publicHttp.get('/fapi/v1/depth', { params: { symbol: pair, limit } });
  const bids = Array.isArray(data.bids) ? data.bids : [];
  const asks = Array.isArray(data.asks) ? data.asks : [];
  if (!bids.length || !asks.length) return null;
  const bestBid = Number(bids[0][0]);
  const bestAsk = Number(asks[0][0]);
  const spreadPct = bestBid > 0 ? Number((((bestAsk - bestBid) / bestBid) * 100).toFixed(4)) : 0;
  const bidVol = bids.reduce((s, r) => s + Number(r[1]), 0);
  const askVol = asks.reduce((s, r) => s + Number(r[1]), 0);
  const totalVol = bidVol + askVol;
  const buyPressurePct = totalVol > 0 ? Number(((bidVol / totalVol) * 100).toFixed(1)) : 50;
  return { bestBid, bestAsk, spreadPct, buyPressurePct };
}

// --- Metodos firmados (requieren FUTURES_API_KEY / FUTURES_API_SECRET) ---
async function setMarginTypeIsolated(symbol) {
  try {
    return await signedRequest('POST', '/fapi/v1/marginType', {
      symbol: String(symbol).toUpperCase(),
      marginType: 'ISOLATED',
    });
  } catch (err) {
    if (String(err.message).includes('-4046')) return { ok: true, alreadyIsolated: true };
    throw err;
  }
}

async function setLeverage(symbol, leverage) {
  const safeLev = Math.max(1, Math.min(config.futuresMaxLeverage, Math.floor(Number(leverage) || 1)));
  return signedRequest('POST', '/fapi/v1/leverage', {
    symbol: String(symbol).toUpperCase(),
    leverage: safeLev,
  });
}

async function getPositionModeDual() {
  const data = await signedRequest('GET', '/fapi/v1/positionSide/dual');
  return Boolean(data && data.dualSidePosition);
}

async function getAccountOverview() {
  const data = await signedRequest('GET', '/fapi/v2/account');
  const positions = (data.positions || [])
    .filter((p) => Math.abs(Number(p.positionAmt || 0)) > 0)
    .map((p) => ({
      symbol: p.symbol,
      positionAmt: Number(p.positionAmt),
      side: Number(p.positionAmt) > 0 ? 'LONG' : 'SHORT',
      entryPrice: Number(p.entryPrice),
      unrealizedProfit: Number(p.unrealizedProfit),
      leverage: Number(p.leverage),
      isolated: Boolean(p.isolated),
      marginUsed: Number(p.positionInitialMargin || p.isolatedWallet || 0),
    }));
  return {
    totalWalletBalance: Number(data.totalWalletBalance || 0),
    availableBalance: Number(data.availableBalance || 0),
    totalUnrealizedProfit: Number(data.totalUnrealizedProfit || 0),
    positions,
  };
}

async function getOpenOrders(symbol = '') {
  const params = symbol ? { symbol: String(symbol).toUpperCase() } : {};
  return signedRequest('GET', '/fapi/v1/openOrders', params);
}

async function getIncomeHistory(limit = 50) {
  return signedRequest('GET', '/fapi/v1/income', {
    limit: Math.min(100, Math.max(1, parseInt(limit, 10) || 50)),
  });
}

async function placeOrder(params) {
  return signedRequest('POST', '/fapi/v1/order', params);
}

async function cancelOrder(symbol, orderId) {
  return signedRequest('DELETE', '/fapi/v1/order', {
    symbol: String(symbol).toUpperCase(),
    orderId: Number(orderId),
  });
}

async function cancelAllOpenOrders(symbol) {
  return signedRequest('DELETE', '/fapi/v1/allOpenOrders', {
    symbol: String(symbol).toUpperCase(),
  });
}

module.exports = {
  baseUrl,
  wsStreamUrl,
  publicDataUrl,
  floorToStep,
  formatByStep,
  syncTime,
  getContractFilters,
  getPremiumIndex,
  getLastPrice,
  getOpenInterest,
  getGlobalLongShortRatio,
  getFundingHistory,
  getKlines,
  getKlinesExtended,
  getOrderBookSnapshot,
  setMarginTypeIsolated,
  setLeverage,
  getPositionModeDual,
  getAccountOverview,
  getOpenOrders,
  getIncomeHistory,
  placeOrder,
  cancelOrder,
  cancelAllOpenOrders,
};
