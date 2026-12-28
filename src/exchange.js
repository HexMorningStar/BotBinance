/**
 * Cliente REST para la API oficial de Binance Spot (Testnet y Produccion).
 * Incluye:
 *  - Sincronizacion de reloj (/api/v3/time)
 *  - Firma HMAC-SHA256 con recvWindow
 *  - Lectura y cache de /api/v3/exchangeInfo (LOT_SIZE, PRICE_FILTER, NOTIONAL/MIN_NOTIONAL)
 *  - Funciones seguras de redondeo hacia abajo (evita rechazos por decimales)
 *  - Traduccion clara de errores HTTP/API de Binance al espanol
 */
const crypto = require('crypto');
const axios = require('axios');
const config = require('./config');

const http = axios.create({
  baseURL: config.baseUrl,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
  },
});

// Desfase de tiempo entre reloj local y servidor de Binance (en ms)
let serverTimeOffsetMs = 0;
let lastTimeSyncMs = 0;

// Cache de filtros por par para evitar consultas repetitivas a exchangeInfo
const symbolInfoCache = new Map();

/**
 * Traduce codigos de error frecuentes de Binance a mensajes claros en espanol.
 * @param {any} err
 * @returns {Error}
 */
function traducirErrorBinance(err) {
  if (err && err.response) {
    const status = err.response.status;
    const data = err.response.data || {};
    const code = data.code;
    const msg = data.msg || err.message;

    const mapCodigos = {
      '-1003': 'Se supero el limite de peticiones (rate limit). Espera unos segundos.',
      '-1013': 'La orden no cumple los filtros del par (LOT_SIZE, PRICE_FILTER o MIN_NOTIONAL).',
      '-1021': 'Desfase de reloj con Binance (timestamp fuera de recvWindow). Sincronizando reloj.',
      '-1022': 'Firma HMAC invalida. Revisa BINANCE_API_SECRET.',
      '-1102': 'Falta un parametro obligatorio o tiene un formato invalido.',
      '-1111': 'Demasiados decimales en precio o cantidad para este par.',
      '-1121': 'Par de trading invalido o no existe en este entorno.',
      '-2010': 'Orden rechazada por Binance (saldo insuficiente, precio invalido o filtro no cumplido).',
      '-2011': 'La orden no pudo cancelarse (probablemente ya fue ejecutada o cancelada).',
      '-2013': 'La orden solicitada no existe.',
      '-2014': 'Formato de API Key invalido. Revisa BINANCE_API_KEY.',
      '-2015': 'API Key, IP o permisos invalidos. Verifica que Spot Trading este habilitado.',
    };

    let detalle = mapCodigos[String(code)] || msg;
    if (status === 429) {
      detalle = 'Limite de solicitudes excedido (HTTP 429). Reduce la frecuencia.';
    } else if (status === 418) {
      detalle = 'IP temporalmente bloqueada por exceso de peticiones (HTTP 418).';
    }

    const customErr = new Error(
      `[Binance HTTP ${status}${code !== undefined ? ` | codigo ${code}` : ''}] ${detalle} (detalle original: ${msg})`
    );
    customErr.binanceCode = code;
    customErr.httpStatus = status;
    return customErr;
  }

  if (err && err.code === 'ECONNABORTED') {
    return new Error('Tiempo de espera agotado al conectar con la API de Binance.');
  }

  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Cuenta la cantidad de decimales significativos de un paso como "0.00010000".
 * @param {string|number} step
 * @returns {number}
 */
function countDecimals(step) {
  const str = String(step).trim();
  if (str.includes('e-')) {
    return parseInt(str.split('e-')[1], 10);
  }
  if (!str.includes('.')) return 0;
  const decimals = str.split('.')[1].replace(/0+$/, '');
  return decimals.length;
}

/**
 * Redondea un numero HACIA ABAJO al multiplo exacto de `step` usando aritmetica entera escalada.
 * Evita errores clasicos de coma flotante (IEEE 754) en JavaScript.
 * @param {number|string} value
 * @param {number|string} step
 * @returns {number}
 */
function floorToStep(value, step) {
  const numVal = Number(value);
  const numStep = Number(step);
  if (!Number.isFinite(numVal) || !Number.isFinite(numStep) || numStep <= 0) {
    throw new Error(`Parametros invalidos para floorToStep(value=${value}, step=${step})`);
  }

  const decimals = Math.max(countDecimals(numStep), countDecimals(numVal));
  const factor = 10 ** Math.min(decimals, 12);

  // Pequeño epsilon evita que 1.9999999999999 se trunque injustamente a 1
  const scaledVal = Math.floor((numVal + 1e-12) * factor);
  const scaledStep = Math.round(numStep * factor);

  if (scaledStep <= 0) return numVal;

  const flooredScaled = Math.floor(scaledVal / scaledStep) * scaledStep;
  return Number((flooredScaled / factor).toFixed(countDecimals(numStep)));
}

/**
 * Formatea un valor redondeado hacia abajo como string exacto listo para Binance.
 * @param {number|string} value
 * @param {number|string} step
 * @returns {string}
 */
function formatByStep(value, step) {
  const decimals = countDecimals(step);
  const floored = floorToStep(value, step);
  return floored.toFixed(decimals);
}

/**
 * Construye una firma HMAC-SHA256 para un queryString dado.
 * @param {string} queryString
 * @returns {string}
 */
function firmar(queryString) {
  if (!config.apiSecret) {
    throw new Error('BINANCE_API_SECRET no esta configurado en config.env.');
  }
  return crypto
    .createHmac('sha256', config.apiSecret)
    .update(queryString)
    .digest('hex');
}

/**
 * Sincroniza el reloj local con /api/v3/time de Binance.
 * @param {boolean} force
 * @returns {Promise<number>} desfase en ms
 */
async function syncTime(force = false) {
  const now = Date.now();
  if (!force && lastTimeSyncMs > 0 && now - lastTimeSyncMs < 5 * 60 * 1000) {
    return serverTimeOffsetMs;
  }

  try {
    const start = Date.now();
    const { data } = await http.get('/api/v3/time');
    const end = Date.now();
    const latency = Math.round((end - start) / 2);
    serverTimeOffsetMs = data.serverTime - (end - latency);
    lastTimeSyncMs = end;
    return serverTimeOffsetMs;
  } catch (err) {
    throw traducirErrorBinance(err);
  }
}

/**
 * Devuelve el timestamp ajustado al reloj de Binance.
 * @returns {number}
 */
function getTimestamp() {
  return Date.now() + serverTimeOffsetMs;
}

/**
 * Ejecuta una peticion firmada (PRIVATE) hacia Binance Spot.
 * @param {'GET'|'POST'|'DELETE'|'PUT'} method
 * @param {string} endpoint
 * @param {Object} params
 * @returns {Promise<any>}
 */
async function signedRequest(method, endpoint, params = {}) {
  if (!config.hasCredentials()) {
    throw new Error(
      'Faltan BINANCE_API_KEY o BINANCE_API_SECRET en config.env. Configuralas antes de consultar la cuenta o operar.'
    );
  }

  await syncTime(false);

  const payload = {
    ...params,
    recvWindow: config.recvWindow,
    timestamp: getTimestamp(),
  };

  // Elimina claves undefined o null
  Object.keys(payload).forEach((k) => {
    if (payload[k] === undefined || payload[k] === null) delete payload[k];
  });

  const queryString = new URLSearchParams(payload).toString();
  const signature = firmar(queryString);
  const fullQuery = `${queryString}&signature=${signature}`;

  const reqConfig = {
    method,
    url: method === 'GET' || method === 'DELETE' ? `${endpoint}?${fullQuery}` : endpoint,
    data: method === 'POST' || method === 'PUT' ? fullQuery : undefined,
    headers: {
      'X-MBX-APIKEY': config.apiKey,
    },
  };

  try {
    const response = await http.request(reqConfig);
    return response.data;
  } catch (err) {
    const translated = traducirErrorBinance(err);
    // Reintento unico automatico si fue desfase de reloj (-1021)
    if (translated.binanceCode === -1021 && !params.__retriedTime) {
      await syncTime(true);
      return signedRequest(method, endpoint, { ...params, __retriedTime: true });
    }
    throw translated;
  }
}

/**
 * Ejecuta una peticion autenticada solo con API Key (sin firma), ej. listenKey.
 */
async function apiKeyRequest(method, endpoint, params = {}) {
  if (!config.apiKey) {
    throw new Error('Falta BINANCE_API_KEY en config.env.');
  }
  const queryString = new URLSearchParams(params).toString();
  try {
    const response = await http.request({
      method,
      url: queryString ? `${endpoint}?${queryString}` : endpoint,
      headers: {
        'X-MBX-APIKEY': config.apiKey,
      },
    });
    return response.data;
  } catch (err) {
    throw traducirErrorBinance(err);
  }
}

/**
 * Obtiene y cachea los filtros tecnicos de un par desde /api/v3/exchangeInfo.
 * @param {string} rawSymbol
 */
async function getSymbolFilters(rawSymbol) {
  const symbol = String(rawSymbol || '').trim().toUpperCase();
  if (!symbol) throw new Error('Debes indicar un par valido (ej. BTCUSDT).');

  const cached = symbolInfoCache.get(symbol);
  if (cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) {
    return cached.data;
  }

  try {
    const { data } = await http.get('/api/v3/exchangeInfo', {
      params: { symbol },
    });

    if (!data.symbols || data.symbols.length === 0) {
      throw new Error(`El par ${symbol} no existe en Binance (${config.useTestnet ? 'Testnet' : 'Produccion'}).`);
    }

    const info = data.symbols[0];
    if (info.status !== 'TRADING') {
      throw new Error(`El par ${symbol} no esta habilitado para trading (estado actual: ${info.status}).`);
    }

    const lotSize = info.filters.find((f) => f.filterType === 'LOT_SIZE');
    const priceFilter = info.filters.find((f) => f.filterType === 'PRICE_FILTER');
    const notional =
      info.filters.find((f) => f.filterType === 'NOTIONAL') ||
      info.filters.find((f) => f.filterType === 'MIN_NOTIONAL');

    const result = {
      symbol: info.symbol,
      baseAsset: info.baseAsset,
      quoteAsset: info.quoteAsset,
      status: info.status,
      stepSize: lotSize ? lotSize.stepSize : '0.00000001',
      minQty: lotSize ? Number(lotSize.minQty) : 0,
      maxQty: lotSize ? Number(lotSize.maxQty) : Infinity,
      tickSize: priceFilter ? priceFilter.tickSize : '0.01',
      minPrice: priceFilter ? Number(priceFilter.minPrice) : 0,
      maxPrice: priceFilter ? Number(priceFilter.maxPrice) : Infinity,
      minNotional: notional ? Number(notional.minNotional || 0) : 5,
    };

    symbolInfoCache.set(symbol, { fetchedAt: Date.now(), data: result });
    return result;
  } catch (err) {
    throw traducirErrorBinance(err);
  }
}

/**
 * Obtiene precios actuales de varios pares en una sola peticion batch (/api/v3/ticker/price?symbols=...).
 * Reduce llamadas REST y rate-limit al escalar el numero de pares vigilados.
 */
async function getTickerPricesBatch(symbols = []) {
  const unique = [...new Set((symbols || []).map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))];
  const map = {};
  if (unique.length === 0) return map;
  if (unique.length === 1) {
    try {
      map[unique[0]] = await getTickerPrice(unique[0]);
    } catch (_) {}
    return map;
  }
  try {
    const { data } = await http.get('/api/v3/ticker/price', {
      params: { symbols: JSON.stringify(unique) },
    });
    for (const row of Array.isArray(data) ? data : []) {
      const p = Number(row.price);
      if (row.symbol && Number.isFinite(p) && p > 0) map[row.symbol] = p;
    }
    return map;
  } catch (_) {
    // Fallback secuencial si algun simbolo no existe en batch
    for (const sym of unique) {
      try {
        map[sym] = await getTickerPrice(sym);
      } catch (_) {}
    }
    return map;
  }
}

const ALLOWED_INTERVALS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d']);

/**
 * Obtiene velas (klines) publicas desde /api/v3/klines para visualizacion grafica.
 * @param {string} symbol
 * @param {string} interval
 * @param {number} limit
 */
async function getKlines(symbol, interval = '15m', limit = 100) {
  const pair = String(symbol || '').trim().toUpperCase();
  const tf = String(interval || '15m').trim();
  if (!ALLOWED_INTERVALS.has(tf)) {
    throw new Error(`Temporalidad invalida: ${tf}.`);
  }
  const safeLimit = Math.min(500, Math.max(20, parseInt(limit, 10) || 100));

  try {
    const { data } = await http.get('/api/v3/klines', {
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
  } catch (err) {
    throw traducirErrorBinance(err);
  }
}

/**
 * Obtiene hasta `totalLimit` velas historicas paginando hacia atras con `endTime`
 * en lotes de hasta 1000 velas desde la API publica /api/v3/klines.
 * No requiere API key privada ni escribe en la bitacora.
 */
async function getKlinesExtended(symbol, interval = '15m', totalLimit = 1000) {
  const pair = String(symbol || '').trim().toUpperCase();
  const tf = String(interval || '15m').trim();
  if (!ALLOWED_INTERVALS.has(tf)) {
    throw new Error(`Temporalidad invalida: ${tf}.`);
  }
  const target = Math.min(5000, Math.max(50, parseInt(totalLimit, 10) || 1000));
  const map = new Map();
  let endTime = null;
  let safety = 0;

  try {
    while (map.size < target && safety < 6) {
      safety += 1;
      const batchLimit = Math.min(1000, target - map.size);
      const params = { symbol: pair, interval: tf, limit: batchLimit };
      if (endTime !== null) params.endTime = endTime;

      const { data } = await http.get('/api/v3/klines', { params });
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
      if (added === 0 || !Number.isFinite(oldest) || data.length < batchLimit) break;
      endTime = oldest - 1;
    }

    return Array.from(map.values())
      .sort((a, b) => a.openTime - b.openTime)
      .slice(-target);
  } catch (err) {
    throw traducirErrorBinance(err);
  }
}

/**
 * Obtiene un resumen del Order Book (/api/v3/depth) para evaluar spread y presion comprador/vendedor.
 */
async function getOrderBookSnapshot(symbol, limit = 20) {
  const pair = String(symbol || '').trim().toUpperCase();
  const safeLimit = [5, 10, 20, 50, 100].includes(Number(limit)) ? Number(limit) : 20;
  try {
    const { data } = await http.get('/api/v3/depth', {
      params: { symbol: pair, limit: safeLimit },
    });
    const bids = Array.isArray(data.bids) ? data.bids : [];
    const asks = Array.isArray(data.asks) ? data.asks : [];
    if (bids.length === 0 || asks.length === 0) return null;

    const bestBid = Number(bids[0][0]);
    const bestAsk = Number(asks[0][0]);
    const mid = (bestBid + bestAsk) / 2;
    const spreadPct = mid > 0 ? ((bestAsk - bestBid) / mid) * 100 : 0;

    const bidVol = bids.reduce((s, b) => s + Number(b[1] || 0), 0);
    const askVol = asks.reduce((s, a) => s + Number(a[1] || 0), 0);
    const totalVol = bidVol + askVol;
    const buyPressurePct = totalVol > 0 ? (bidVol / totalVol) * 100 : 50;

    return {
      bestBid,
      bestAsk,
      spreadPct: Number(spreadPct.toFixed(4)),
      buyPressurePct: Number(buyPressurePct.toFixed(1)),
      bidVol: Number(bidVol.toFixed(4)),
      askVol: Number(askVol.toFixed(4)),
    };
  } catch (_) {
    return null;
  }
}

/**
 * Obtiene el precio actual (ultimo trade) de un par.
 * @param {string} symbol
 * @returns {Promise<number>}
 */
async function getTickerPrice(symbol) {
  const pair = String(symbol || '').trim().toUpperCase();
  try {
    const { data } = await http.get('/api/v3/ticker/price', {
      params: { symbol: pair },
    });
    return Number(data.price);
  } catch (err) {
    throw traducirErrorBinance(err);
  }
}

/**
 * Obtiene los saldos de la cuenta Spot.
 * @param {boolean} onlyNonZero
 */
async function getAccountBalances(onlyNonZero = true) {
  const account = await signedRequest('GET', '/api/v3/account');
  const balances = account.balances || [];
  if (!onlyNonZero) return balances;
  return balances.filter((b) => Number(b.free) > 0 || Number(b.locked) > 0);
}

const tradeFeeCache = new Map();

/**
 * Consulta la comision real del par en /sapi/v1/asset/tradeFee (solo Produccion).
 * Si falla o es Testnet, devuelve el valor estimado de config.env.
 */
async function getTradeFee(symbol) {
  const pair = String(symbol || '').trim().toUpperCase();
  const cached = tradeFeeCache.get(pair);
  if (cached && Date.now() - cached.fetchedAt < 6 * 60 * 60 * 1000) {
    return cached.data;
  }

  const fallback = {
    symbol: pair,
    makerPct: config.estimatedFeePct,
    takerPct: config.estimatedFeePct,
    source: 'config',
  };

  if (config.useTestnet || !config.hasCredentials()) {
    return fallback;
  }

  try {
    const res = await signedRequest('GET', '/sapi/v1/asset/tradeFee', { symbol: pair });
    const row = Array.isArray(res) ? res.find((r) => r.symbol === pair) || res[0] : null;
    if (!row) return fallback;
    const data = {
      symbol: pair,
      makerPct: Number((Number(row.makerCommission) * 100).toFixed(4)),
      takerPct: Number((Number(row.takerCommission) * 100).toFixed(4)),
      source: 'binance',
    };
    tradeFeeCache.set(pair, { fetchedAt: Date.now(), data });
    return data;
  } catch (_) {
    return fallback;
  }
}

/**
 * Obtiene el saldo libre de un activo especifico (ej. USDT, BTC).
 * @param {string} asset
 * @returns {Promise<number>}
 */
async function getFreeBalance(asset) {
  const target = String(asset || '').toUpperCase();
  const balances = await getAccountBalances(false);
  const found = balances.find((b) => b.asset === target);
  return found ? Number(found.free) : 0;
}

/**
 * Lista todas las ordenes abiertas en Spot (opcionalmente filtradas por par).
 * @param {string} [symbol]
 */
async function getOpenOrders(symbol) {
  const params = {};
  if (symbol) params.symbol = String(symbol).trim().toUpperCase();
  return signedRequest('GET', '/api/v3/openOrders', params);
}

/**
 * Coloca una orden LIMIT en Binance Spot.
 */
async function placeLimitOrder({ symbol, side, quantity, price, timeInForce = 'GTC', newClientOrderId }) {
  return signedRequest('POST', '/api/v3/order', {
    symbol,
    side,
    type: 'LIMIT',
    timeInForce,
    quantity,
    price,
    newClientOrderId,
  });
}

/**
 * Coloca una orden MARKET de venta (uso de emergencia para cerrar posicion descubierta).
 */
async function placeMarketSellOrder({ symbol, quantity, newClientOrderId }) {
  return signedRequest('POST', '/api/v3/order', {
    symbol,
    side: 'SELL',
    type: 'MARKET',
    quantity,
    newClientOrderId,
  });
}

/**
 * Consulta el estado actual de una orden por orderId.
 */
async function getOrder(symbol, orderId) {
  return signedRequest('GET', '/api/v3/order', {
    symbol,
    orderId,
  });
}

/**
 * Cancela una orden activa por orderId.
 */
async function cancelOrder(symbol, orderId) {
  return signedRequest('DELETE', '/api/v3/order', {
    symbol,
    orderId,
  });
}

/**
 * Coloca una orden OCO de venta usando el endpoint oficial actual /api/v3/orderList/oco.
 *  - aboveType: LIMIT_MAKER (Take Profit)
 *  - belowType: STOP_LOSS_LIMIT (Stop Loss con margen de limite)
 */
async function placeOcoSellOrder({ symbol, quantity, tpPrice, slStopPrice, slLimitPrice, listClientOrderId }) {
  return signedRequest('POST', '/api/v3/orderList/oco', {
    symbol,
    side: 'SELL',
    quantity,
    aboveType: 'LIMIT_MAKER',
    abovePrice: tpPrice,
    belowType: 'STOP_LOSS_LIMIT',
    belowStopPrice: slStopPrice,
    belowPrice: slLimitPrice,
    belowTimeInForce: 'GTC',
    listClientOrderId,
  });
}

/**
 * Crea un listenKey para User Data Stream (modo legacy REST).
 */
async function createListenKey() {
  const data = await apiKeyRequest('POST', '/api/v3/userDataStream');
  return data.listenKey;
}

/**
 * Renueva un listenKey existente (keep-alive).
 */
async function keepAliveListenKey(listenKey) {
  return apiKeyRequest('PUT', '/api/v3/userDataStream', { listenKey });
}

/**
 * Cierra un listenKey.
 */
async function closeListenKey(listenKey) {
  return apiKeyRequest('DELETE', '/api/v3/userDataStream', { listenKey });
}

module.exports = {
  traducirErrorBinance,
  countDecimals,
  floorToStep,
  formatByStep,
  firmar,
  syncTime,
  getTimestamp,
  signedRequest,
  getSymbolFilters,
  getKlines,
  getKlinesExtended,
  getOrderBookSnapshot,
  getTickerPrice,
  getTickerPricesBatch,
  getAccountBalances,
  getTradeFee,
  getFreeBalance,
  getOpenOrders,
  placeLimitOrder,
  placeMarketSellOrder,
  getOrder,
  cancelOrder,
  placeOcoSellOrder,
  createListenKey,
  keepAliveListenKey,
  closeListenKey,
};
