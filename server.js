/**
 * Servidor web local (solo 127.0.0.1) para la interfaz grafica del
 * Bot Asistente de Ejecucion - Binance Spot.
 *
 * No requiere dependencias extra (usa http/fs/path nativos de Node.js).
 * Reutiliza todos los modulos y reglas de seguridad en src/.
 * NUNCA expone BINANCE_API_KEY ni BINANCE_API_SECRET al navegador.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const QRCode = require('qrcode');

const config = require('./src/config');
const auth = require('./src/auth');
const exchange = require('./src/exchange');
const executor = require('./src/executor');
const logger = require('./src/logger');
const analytics = require('./src/analytics');
const alerts = require('./src/alerts');
const notifier = require('./src/notifier');
const telegramReporter = require('./src/telegram-reporter');
const telegramBot = require('./src/telegram-bot');
const performance = require('./src/performance');
const db = require('./src/db');
const monitor = require('./src/monitor');
const futuresExchange = require('./src/futures-exchange');
const futuresExecutor = require('./src/futures-executor');
const UserDataStream = require('./src/stream');

auth.validateStartupConfig();

// Cargar overrides persistentes de limites operativos desde SQLite (sobreviven reinicios sin tocar config.env)
try {
  const savedLimits = db.getJsonState('risk_limits', null);
  if (savedLimits && typeof savedLimits === 'object') {
    const mo = Number(savedLimits.maxOrderUsdt);
    const md = Number(savedLimits.maxDailyUsdt);
    const mp = Math.floor(Number(savedLimits.maxOpenPositions));
    if (Number.isFinite(mo) && mo >= 6) config.maxOrderUsdt = mo;
    if (Number.isFinite(md) && md >= 6 && md >= config.maxOrderUsdt) config.maxDailyUsdt = md;
    if (Number.isFinite(mp) && mp >= 1 && mp <= 10) config.maxOpenPositions = mp;
  }
} catch (_) {
  // usar valores de config.env
}

const HOST = config.host;
const PORT = config.port;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function getKlinesCachePath(symbol, interval) {
  const safeSym = String(symbol).replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const safeTf = String(interval).replace(/[^a-z0-9]/gi, '');
  const envTag = config.useTestnet ? 'test' : 'prod';
  return path.join(DATA_DIR, `klines_${envTag}_${safeSym}_${safeTf}.json`);
}

function mergeAndSaveKlines(symbol, interval, freshCandles, maxCandles = 1000) {
  const cachePath = getKlinesCachePath(symbol, interval);
  const byTime = new Map();

  if (fs.existsSync(cachePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (Array.isArray(existing)) {
        for (const c of existing) {
          if (c && Number.isFinite(c.openTime)) byTime.set(c.openTime, c);
        }
      }
    } catch (_) {
      // Si el cache esta danado, se reconstruye con los datos frescos
    }
  }

  for (const c of freshCandles || []) {
    if (c && Number.isFinite(c.openTime)) byTime.set(c.openTime, c);
  }

  const merged = [...byTime.values()]
    .sort((a, b) => a.openTime - b.openTime)
    .slice(-maxCandles);

  try {
    fs.writeFileSync(cachePath, JSON.stringify(merged), 'utf8');
  } catch (_) {
    // No bloquear respuesta si falla escritura en disco
  }

  return merged;
}

const stream = new UserDataStream();
let pendingTotpSetup = null;
let lastTrackerItems = [];
let lastTelegramReportMs = 0;
const notifiedBreakEvenIds = new Set();

/**
 * Actualiza (o agrega) una clave en config.env manteniendo permisos estrictos (0600).
 */
function updateEnvFile(key, value) {
  const envPath = path.join(__dirname, 'config.env');
  const targetPath = fs.existsSync(envPath) ? envPath : path.join(__dirname, '.env');
  let content = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : '';
  const regex = new RegExp(`^${key}=.*$`, 'm');
  const line = `${key}=${value}`;
  if (regex.test(content)) {
    content = content.replace(regex, line);
  } else {
    content = `${content.replace(/\s*$/, '')}\n${line}\n`;
  }
  fs.writeFileSync(targetPath, content, { encoding: 'utf8', mode: 0o600 });
}

// Clientes SSE conectados para actualizaciones en tiempo real
const sseClients = new Set();

function broadcastEvent(type, payload) {
  const data = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

// Reenvia cada evento registrado en bitacora.csv hacia la UI en vivo
const originalRegistrarEvento = logger.registrarEvento.bind(logger);
logger.registrarEvento = function (entry = {}) {
  const row = originalRegistrarEvento(entry);
  broadcastEvent('bitacora', row);
  return row;
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) {
        reject(new Error('Payload demasiado grande.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error('JSON invalido en la solicitud.'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Acceso denegado');
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Archivo no encontrado');
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

/**
 * Calcula una vista previa exacta de la operacion sin enviar ordenes ni escribir en bitacora.
 */
async function calcularPreview(params) {
  const pair = String(params.symbol || '').trim().toUpperCase();
  const amount = Number(params.usdtAmount);
  const tp = Number(params.tpPct);
  const slTrigger = Number(params.slTriggerPct);
  const slLimit =
    params.slLimitPct !== undefined && params.slLimitPct !== ''
      ? Number(params.slLimitPct)
      : Number((slTrigger + 0.2).toFixed(4));
  const offset = Number(params.limitOffsetPct || 0);

  if (!pair || !/^[A-Z0-9]{5,20}$/.test(pair)) {
    throw new Error(`Par invalido: "${params.symbol}".`);
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('El monto en USDT debe ser mayor a 0.');
  }
  if (!Number.isFinite(tp) || tp <= 0) {
    throw new Error('El % de Take Profit debe ser mayor a 0.');
  }
  if (!Number.isFinite(slTrigger) || slTrigger <= 0 || slTrigger >= 99) {
    throw new Error('El % Stop Loss activador debe estar entre 0 y 99.');
  }
  if (!Number.isFinite(slLimit) || slLimit <= slTrigger || slLimit >= 99.5) {
    throw new Error('El % Stop Loss limite debe ser mayor al activador.');
  }
  if (!Number.isFinite(offset) || offset < 0 || offset >= 20) {
    throw new Error('El % offset de compra debe estar entre 0 y 20.');
  }

  const [filters, currentPrice] = await Promise.all([
    exchange.getSymbolFilters(pair),
    exchange.getTickerPrice(pair),
  ]);

  const minAllowedUsdt = Math.max(
    config.minSafetyUsdt,
    filters.minNotional * (1 + config.notionalSafetyMargin)
  );

  const buyPriceStr = exchange.formatByStep(currentPrice * (1 - offset / 100), filters.tickSize);
  const buyPrice = Number(buyPriceStr);
  const qtyStr = exchange.formatByStep(amount / buyPrice, filters.stepSize);
  const qty = Number(qtyStr);
  const notional = qty * buyPrice;

  const tpPriceStr = exchange.formatByStep(buyPrice * (1 + tp / 100), filters.tickSize);
  const slStopPriceStr = exchange.formatByStep(buyPrice * (1 - slTrigger / 100), filters.tickSize);
  const slLimitPriceStr = exchange.formatByStep(buyPrice * (1 - slLimit / 100), filters.tickSize);

  const tpPrice = Number(tpPriceStr);
  const slStopPrice = Number(slStopPriceStr);
  const slLimitPrice = Number(slLimitPriceStr);

  const net = executor.calcularMetricasNetas({ buyPrice, tpPrice, slLimitPrice, qty });
  const breakEvenStr = exchange.formatByStep(net.breakEvenPrice, filters.tickSize);
  const dailyUsedUsdt = logger.getDailyExecutedUsdt();

  let freeQuote = null;
  if (config.hasCredentials()) {
    freeQuote = await exchange.getFreeBalance(filters.quoteAsset);
  }

  const warnings = [];
  if (executor.isKillSwitchActive()) {
    warnings.push('Kill Switch ACTIVO: nuevas compras pausadas.');
  }
  if (amount < minAllowedUsdt) {
    warnings.push(`Monto menor al minimo seguro (${minAllowedUsdt.toFixed(2)} USDT).`);
  }
  if (amount > config.maxOrderUsdt) {
    warnings.push(`Monto supera el tope por orden (${config.maxOrderUsdt} USDT).`);
  }
  if (!config.dryRun && dailyUsedUsdt + amount > config.maxDailyUsdt) {
    warnings.push(`Excede tope diario (${dailyUsedUsdt.toFixed(2)} + ${amount.toFixed(2)} > ${config.maxDailyUsdt} USDT).`);
  }
  if (qty < filters.minQty) {
    warnings.push(`Cantidad menor al minQty (${filters.minQty} ${filters.baseAsset}).`);
  }
  if (notional < filters.minNotional) {
    warnings.push(`Total tras redondeo (${notional.toFixed(4)}) menor al MIN_NOTIONAL (${filters.minNotional}).`);
  }
  if (slLimitPrice >= slStopPrice) {
    warnings.push('El limite del Stop quedo igual o mayor al activador tras redondear.');
  }
  if (net.netPnlTp <= 0) {
    warnings.push('Con las comisiones estimadas, este Take Profit no supera el break-even.');
  }
  if (freeQuote !== null && freeQuote < amount) {
    warnings.push(`Saldo libre insuficiente (${freeQuote.toFixed(4)} ${filters.quoteAsset}).`);
  }

  const riskReward =
    net.netPnlSl < 0 && net.netPnlTp > 0
      ? Number((net.netPnlTp / Math.abs(net.netPnlSl)).toFixed(2))
      : null;

  return {
    symbol: pair,
    baseAsset: filters.baseAsset,
    quoteAsset: filters.quoteAsset,
    currentPrice,
    buyPrice: buyPriceStr,
    quantity: qtyStr,
    totalUsdt: notional.toFixed(4),
    stepSize: filters.stepSize,
    tickSize: filters.tickSize,
    minNotional: filters.minNotional,
    minAllowedUsdt: Number(minAllowedUsdt.toFixed(2)),
    maxOrderUsdt: config.maxOrderUsdt,
    maxDailyUsdt: config.maxDailyUsdt,
    dailyUsedUsdt,
    tpPrice: tpPriceStr,
    slStopPrice: slStopPriceStr,
    slLimitPrice: slLimitPriceStr,
    breakEvenPrice: breakEvenStr,
    estimatedFeesUsdt: net.estimatedFeesUsdt,
    feePct: net.feePct,
    estimatedPnlTp: net.netPnlTp,
    estimatedPnlSl: net.netPnlSl,
    grossPnlTp: net.grossPnlTp,
    grossPnlSl: net.grossPnlSl,
    riskReward,
    freeQuote,
    canExecute: warnings.length === 0,
    warnings,
  };
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self' wss://stream.binance.com:9443 wss://stream.testnet.binance.vision wss://ws-api.binance.com wss://ws-api.testnet.binance.vision; " +
      "frame-ancestors 'none'; base-uri 'self';"
  );
  if (config.cookieSecure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

/**
 * Proteccion anti-CSRF / anti-sitios externos para peticiones POST.
 */
function validarOrigenLocal(req) {
  const origin = req.headers.origin;
  if (origin) {
    const allowed = [
      `http://127.0.0.1:${PORT}`,
      `http://localhost:${PORT}`,
      ...config.allowedOrigins,
    ];
    const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
    if (hostHeader) {
      allowed.push(`https://${hostHeader}`, `http://${hostHeader}`);
    }
    if (!allowed.includes(origin)) {
      throw new Error('Origen no autorizado para interactuar con el servidor.');
    }
  }
  if (req.headers['x-requested-with'] !== 'BinanceBotUI') {
    throw new Error('Falta cabecera de seguridad (X-Requested-With).');
  }
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);
  const urlObj = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const pathname = urlObj.pathname;

  try {
    // --- Rutas publicas de autenticacion ---
    if (req.method === 'GET' && pathname === '/api/auth/info') {
      const user = auth.getAuthenticatedUser(req);
      return sendJson(res, 200, {
        authEnabled: config.authEnabled,
        requires2fa: Boolean(config.authTotpSecret),
        authenticated: Boolean(user),
        user: user ? user.u : null,
      });
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      validarOrigenLocal(req);
      const body = await readJsonBody(req);
      const ip = auth.getClientIp(req);
      const result = auth.attemptLogin({
        username: body.username,
        password: body.password,
        totpCode: body.totpCode,
        ip,
      });
      if (!result.ok) {
        return sendJson(res, result.status, { error: result.error });
      }
      res.setHeader('Set-Cookie', result.cookie);
      return sendJson(res, 200, { ok: true, user: config.authUsername });
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      validarOrigenLocal(req);
      const user = auth.getAuthenticatedUser(req);
      auth.revokeSession(req);
      auth.appendAudit('LOGOUT', auth.getClientIp(req), user ? user.u : '');
      res.setHeader('Set-Cookie', auth.buildClearCookie());
      return sendJson(res, 200, { ok: true });
    }

    // Permitir cargar la pagina de login, su JS, CSS, icono y manifiesto PWA sin sesion
    const isPublicAsset =
      pathname === '/login.html' ||
      pathname === '/login.js' ||
      pathname === '/styles.css' ||
      pathname === '/icon.svg' ||
      pathname === '/manifest.json' ||
      pathname === '/favicon.ico';

    if (config.authEnabled && !isPublicAsset) {
      const session = auth.getAuthenticatedUser(req);
      if (!session) {
        if (pathname.startsWith('/api/')) {
          return sendJson(res, 401, { error: 'Sesión requerida. Inicia sesión nuevamente.' });
        }
        res.writeHead(302, { Location: '/login.html' });
        return res.end();
      }
    }

    if (['POST', 'PUT', 'DELETE'].includes(req.method) && pathname.startsWith('/api/')) {
      validarOrigenLocal(req);
    }

    // --- Pagina separada de Futuros USDS-M (Testnet/DRY_RUN por defecto) ---
    if (req.method === 'GET' && (pathname === '/futuros' || pathname === '/futuros/')) {
      return serveStatic(res, '/futuros.html');
    }

    // --- API aislada de Binance USDS-M Futures (/api/futures/*) ---
    if (req.method === 'GET' && pathname === '/api/futures/status') {
      return sendJson(res, 200, {
        useTestnet: config.futuresUseTestnet,
        dryRun: config.futuresDryRun,
        hasCredentials: config.hasFuturesCredentials(),
        maxLeverage: config.futuresMaxLeverage,
        maxMarginUsdt: config.futuresMaxMarginUsdt,
        maxDailyLossUsdt: config.futuresMaxDailyLossUsdt,
        estTakerFeePct: config.futuresEstTakerFeePct,
        estMakerFeePct: config.futuresEstMakerFeePct,
        baseUrl: futuresExchange.baseUrl,
        wsStreamUrl: futuresExchange.wsStreamUrl,
      });
    }

    if (req.method === 'GET' && pathname === '/api/futures/market') {
      const symbol = (urlObj.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();
      const [filters, premium, lastPrice, openInterest, fundingHistory, longShortRatio, book] = await Promise.all([
        futuresExchange.getContractFilters(symbol),
        futuresExchange.getPremiumIndex(symbol),
        futuresExchange.getLastPrice(symbol),
        futuresExchange.getOpenInterest(symbol).catch(() => null),
        futuresExchange.getFundingHistory(symbol, 8).catch(() => []),
        futuresExchange.getGlobalLongShortRatio(symbol, '15m').catch(() => null),
        futuresExchange.getOrderBookSnapshot(symbol, 5).catch(() => null),
      ]);
      const basisPct = premium && premium.indexPrice > 0
        ? Number((((premium.markPrice - premium.indexPrice) / premium.indexPrice) * 100).toFixed(4))
        : 0;
      return sendJson(res, 200, {
        symbol,
        filters,
        premium,
        lastPrice,
        openInterest,
        longShortRatio,
        basisPct,
        spreadPct: book ? book.spreadPct : null,
        fundingHistory,
      });
    }

    if (req.method === 'GET' && pathname === '/api/futures/klines') {
      const symbol = (urlObj.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();
      const interval = (urlObj.searchParams.get('interval') || '15m').trim();
      const limit = Math.min(3000, Math.max(20, parseInt(urlObj.searchParams.get('limit') || '300', 10)));
      const candles =
        limit > 1000
          ? await futuresExchange.getKlinesExtended(symbol, interval, limit)
          : await futuresExchange.getKlines(symbol, interval, limit);
      return sendJson(res, 200, { symbol, interval, candles });
    }

    if (req.method === 'GET' && pathname === '/api/futures/context') {
      const symbol = (urlObj.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();
      const mode = (urlObj.searchParams.get('mode') || 'normal').trim().toLowerCase() === 'scalping' ? 'scalping' : 'normal';
      const defaultIv = mode === 'scalping' ? '5m' : '15m';
      const interval = (urlObj.searchParams.get('interval') || defaultIv).trim();
      const htf1Iv = mode === 'scalping' ? '15m' : '1h';
      const htf2Iv = mode === 'scalping' ? '1h' : '4h';
      const [candles, htf1, htf2, orderBook, premium] = await Promise.all([
        futuresExchange.getKlines(symbol, interval, 150),
        futuresExchange.getKlines(symbol, htf1Iv, 100).catch(() => null),
        futuresExchange.getKlines(symbol, htf2Iv, 100).catch(() => null),
        futuresExchange.getOrderBookSnapshot(symbol, 20).catch(() => null),
        futuresExchange.getPremiumIndex(symbol).catch(() => null),
      ]);
      const ctx = analytics.analyzeFuturesContext({
        symbol,
        interval,
        mode,
        candles,
        htfInterval: htf1Iv,
        htfCandles: htf1 || candles,
        htf2Interval: htf2Iv,
        htf2Candles: htf2 || htf1 || candles,
        orderBook,
        premium,
      });
      ctx.premium = premium;
      return sendJson(res, 200, ctx);
    }

    if (req.method === 'GET' && pathname === '/api/futures/backtest') {
      const symbol = (urlObj.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();
      const interval = (urlObj.searchParams.get('interval') || '15m').trim();
      const candlesLimit = Math.min(3000, Math.max(200, parseInt(urlObj.searchParams.get('candles') || '1000', 10)));
      const horizonBars = Math.min(72, Math.max(4, parseInt(urlObj.searchParams.get('horizon') || '16', 10)));
      const minScore = Math.min(90, Math.max(50, parseInt(urlObj.searchParams.get('minScore') || '65', 10)));
      const tpPct = Math.min(20, Math.max(0.2, parseFloat(urlObj.searchParams.get('tpPct') || '1.5')));
      const slPct = Math.min(15, Math.max(0.2, parseFloat(urlObj.searchParams.get('slPct') || '1.0')));
      const candles = await futuresExchange.getKlinesExtended(symbol, interval, candlesLimit);
      const bt = analytics.runContextBacktest({
        symbol,
        interval,
        candles,
        horizonBars,
        minScore,
        tpPct,
        slPct,
        feePct: config.futuresEstTakerFeePct,
      });
      return sendJson(res, 200, bt);
    }

    if (req.method === 'GET' && pathname === '/api/futures/account') {
      if (!config.hasFuturesCredentials()) {
        // Ambiente de pruebas (paper trading) persistente en SQLite con $200 iniciales
        const paperInitial = Number(db.getState('futures_paper_initial', '200')) || 200;
        const events = db.getFuturesEvents(100);
        const simMarginLocked = events
          .filter((e) => e.status === 'SIMULACION')
          .reduce((s, e) => s + Number(e.margin_usdt || 0), 0);
        return sendJson(res, 200, {
          hasCredentials: false,
          isPaper: true,
          totalWalletBalance: paperInitial,
          availableBalance: Number(Math.max(0, paperInitial - simMarginLocked).toFixed(2)),
          totalUnrealizedProfit: 0,
          positions: [],
          openOrders: [],
          income: [],
        });
      }
      const [acct, openOrders, income] = await Promise.all([
        futuresExchange.getAccountOverview(),
        futuresExchange.getOpenOrders().catch(() => []),
        futuresExchange.getIncomeHistory(30).catch(() => []),
      ]);
      return sendJson(res, 200, {
        hasCredentials: true,
        isPaper: false,
        ...acct,
        openOrders,
        income,
      });
    }

    if (req.method === 'POST' && pathname === '/api/futures/paper-balance') {
      const body = await readJsonBody(req);
      const amount = Math.min(100000, Math.max(10, Number(body.amount || 200)));
      db.setState('futures_paper_initial', String(amount));
      return sendJson(res, 200, { ok: true, totalWalletBalance: amount });
    }

    if (req.method === 'GET' && pathname === '/api/futures/events') {
      return sendJson(res, 200, { events: db.getFuturesEvents(50) });
    }

    if (req.method === 'GET' && pathname === '/api/futures/report') {
      const events = db.getFuturesEvents(100);
      const syms = [...new Set(events.map((e) => e.symbol).filter(Boolean))];
      const klineMap = {};
      const priceMap = {};
      await Promise.all(
        syms.map(async (sym) => {
          try {
            const [kl, lp] = await Promise.all([
              futuresExchange.getKlines(sym, '5m', 288),
              futuresExchange.getLastPrice(sym),
            ]);
            klineMap[sym] = kl;
            priceMap[sym] = lp;
          } catch (_) {
            klineMap[sym] = [];
            priceMap[sym] = 0;
          }
        })
      );

      const roundTripFeeRate = (config.futuresEstTakerFeePct / 100) * 2;
      let totalGrossProfit = 0;
      let totalGrossLoss = 0;
      let totalFees = 0;
      let totalNet = 0;
      let tpHits = 0;
      let slHits = 0;
      let inProgress = 0;
      const bySide = {
        LONG: { trades: 0, wins: 0, net: 0 },
        SHORT: { trades: 0, wins: 0, net: 0 },
      };
      const byTagMap = new Map();

      const evaluated = events.map((ev) => {
        const entryMs = Date.parse(ev.ts) || 0;
        const entry = Number(ev.entry_price || 0);
        const tp = Number(ev.tp_price || 0);
        const sl = Number(ev.sl_price || 0);
        const qty = Number(ev.qty || 0);
        const margin = Number(ev.margin_usdt || 0);
        const notional = Number(ev.notional_usdt || entry * qty);
        const isLong = ev.side === 'LONG';
        const isLimit = String(ev.order_type || '').toUpperCase() === 'LIMIT';
        const feeRate = isLimit
          ? (config.futuresEstMakerFeePct + config.futuresEstTakerFeePct) / 100
          : roundTripFeeRate;
        const bars = (klineMap[ev.symbol] || []).filter((b) => b.closeTime >= entryMs);
        const livePrice = Number(priceMap[ev.symbol] || entry);

        let outcome = ev.status === 'SIMULACION' ? 'EN CURSO' : ev.status === 'CLOSED_MANUAL' ? 'CERRADA' : ev.status;
        let exitPrice = ev.status === 'CLOSED_MANUAL' && ev.exit_price ? Number(ev.exit_price) : livePrice;
        let exitTime = ev.closed_at || null;

        if (ev.status === 'SIMULACION' && entry > 0 && tp > 0 && sl > 0) {
          for (const b of bars) {
            // Regla conservadora: si ambos tocan en la misma vela, cuenta SL
            if (isLong) {
              if (b.low <= sl) {
                outcome = 'SL';
                exitPrice = sl;
                exitTime = new Date(b.closeTime).toISOString();
                break;
              }
              if (b.high >= tp) {
                outcome = 'TP';
                exitPrice = tp;
                exitTime = new Date(b.closeTime).toISOString();
                break;
              }
            } else {
              if (b.high >= sl) {
                outcome = 'SL';
                exitPrice = sl;
                exitTime = new Date(b.closeTime).toISOString();
                break;
              }
              if (b.low <= tp) {
                outcome = 'TP';
                exitPrice = tp;
                exitTime = new Date(b.closeTime).toISOString();
                break;
              }
            }
          }
        }

        const grossPnl = isLong ? (exitPrice - entry) * qty : (entry - exitPrice) * qty;
        const fees = notional * feeRate;
        const netPnl = grossPnl - fees;
        const roePct = margin > 0 ? (netPnl / margin) * 100 : 0;

        if (outcome === 'TP') tpHits += 1;
        else if (outcome === 'SL') slHits += 1;
        else if (outcome === 'EN CURSO') inProgress += 1;

        if (grossPnl >= 0) totalGrossProfit += grossPnl;
        else totalGrossLoss += grossPnl;
        totalFees += fees;
        totalNet += netPnl;

        const sk = isLong ? 'LONG' : 'SHORT';
        bySide[sk].trades += 1;
        if (netPnl >= 0) bySide[sk].wins += 1;
        bySide[sk].net += netPnl;

        const tagKey = String(ev.entry_tag || '').trim() || 'Sin etiqueta';
        if (!byTagMap.has(tagKey)) byTagMap.set(tagKey, { tag: tagKey, trades: 0, wins: 0, net: 0 });
        const bt = byTagMap.get(tagKey);
        bt.trades += 1;
        if (netPnl >= 0) bt.wins += 1;
        bt.net += netPnl;

        return {
          ...ev,
          outcome,
          exitPrice: Number(exitPrice.toFixed(4)),
          exitTime,
          grossPnl: Number(grossPnl.toFixed(4)),
          feesUsdt: Number(fees.toFixed(4)),
          netPnl: Number(netPnl.toFixed(4)),
          roePct: Number(roePct.toFixed(2)),
        };
      });

      const closedCount = tpHits + slHits;
      return sendJson(res, 200, {
        summary: {
          totalTrades: evaluated.length,
          tpHits,
          slHits,
          inProgress,
          winRatePct: closedCount > 0 ? Math.round((tpHits / closedCount) * 100) : null,
          totalGrossProfit: Number(totalGrossProfit.toFixed(4)),
          totalGrossLoss: Number(totalGrossLoss.toFixed(4)),
          totalFees: Number(totalFees.toFixed(4)),
          totalNet: Number(totalNet.toFixed(4)),
          feeRoundTripPct: Number((roundTripFeeRate * 100).toFixed(3)),
        },
        bySide: {
          LONG: { ...bySide.LONG, net: Number(bySide.LONG.net.toFixed(4)) },
          SHORT: { ...bySide.SHORT, net: Number(bySide.SHORT.net.toFixed(4)) },
        },
        byTag: Array.from(byTagMap.values()).map((t) => ({ ...t, net: Number(t.net.toFixed(4)) })),
        trades: evaluated,
      });
    }

    if (req.method === 'POST' && pathname === '/api/futures/close-simulation') {
      const body = await readJsonBody(req);
      const id = Number(body.id);
      const symbol = String(body.symbol || '').trim().toUpperCase();
      if (!Number.isFinite(id) || !symbol) {
        return sendJson(res, 400, { error: 'Falta id o symbol.' });
      }
      const exitPrice = await futuresExchange.getLastPrice(symbol);
      const ok = db.closeFuturesSimulation(id, { exitPrice, closeReason: 'MANUAL' });
      return sendJson(res, 200, { ok, id, exitPrice });
    }

    if (req.method === 'POST' && pathname === '/api/futures/move-sl-be') {
      const body = await readJsonBody(req);
      const resBe = await futuresExecutor.moveSlToBreakEvenFutures(body.symbol);
      return sendJson(res, 200, resBe);
    }

    if (req.method === 'POST' && pathname === '/api/futures/preview') {
      const body = await readJsonBody(req);
      const pv = await futuresExecutor.previewFuturesOrder(body);
      return sendJson(res, 200, pv);
    }

    if (req.method === 'POST' && pathname === '/api/futures/execute') {
      const body = await readJsonBody(req);
      const result = await futuresExecutor.executeFuturesOrder(body);
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/futures/close-position') {
      const body = await readJsonBody(req);
      const resClose = await futuresExecutor.closePositionMarket(body.symbol);
      return sendJson(res, 200, resClose);
    }

    if (req.method === 'POST' && pathname === '/api/futures/cancel-order') {
      const body = await readJsonBody(req);
      const resCancel = await futuresExchange.cancelOrder(body.symbol, body.orderId);
      return sendJson(res, 200, resCancel);
    }

    // --- Stream SSE en tiempo real ---
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ streamRunning: stream.isRunning })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // --- Estado general (sin exponer claves) ---
    if (req.method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, {
        useTestnet: config.useTestnet,
        environment: config.useTestnet ? 'TESTNET' : 'PRODUCCION',
        wsStreamUrl: config.wsStreamUrl,
        dryRun: config.dryRun,
        authEnabled: config.authEnabled,
        hasCredentials: config.hasCredentials(),
        hasTelegram: config.hasTelegram(),
        minSafetyUsdt: config.minSafetyUsdt,
        maxOrderUsdt: config.maxOrderUsdt,
        maxDailyUsdt: config.maxDailyUsdt,
        maxOpenPositions: config.maxOpenPositions,
        estimatedFeePct: config.estimatedFeePct,
        ocoMaxRetries: config.ocoMaxRetries,
        orderFillTimeoutSec: config.orderFillTimeoutSec,
        killSwitch: executor.isKillSwitchActive(),
        busy: executor.isBusy(),
        streamRunning: stream.isRunning,
        streamMode: stream.activeMode,
        streamHealth: stream.getHealth(),
        sqliteEnabled: db.isEnabled(),
        logFile: path.basename(config.logFile),
        summary: logger.getSummary(),
      });
    }

    // --- Saldos Spot y ordenes abiertas ---
    if (req.method === 'GET' && pathname === '/api/account') {
      if (!config.hasCredentials()) {
        return sendJson(res, 200, {
          hasCredentials: false,
          balances: [],
          openOrders: [],
          freeUsdt: null,
        });
      }
      const [balances, openOrders] = await Promise.all([
        exchange.getAccountBalances(true),
        exchange.getOpenOrders(),
      ]);
      const usdt = balances.find((b) => b.asset === 'USDT');
      // Prioriza USDT y luego ordena por valor libre descendente
      balances.sort((a, b) => {
        if (a.asset === 'USDT') return -1;
        if (b.asset === 'USDT') return 1;
        return Number(b.free) + Number(b.locked) < Number(a.free) + Number(a.locked) ? 1 : -1;
      });
      return sendJson(res, 200, {
        hasCredentials: true,
        freeUsdt: usdt ? Number(usdt.free) : 0,
        balances,
        openOrders,
      });
    }

    // --- Test de conexion (latencia, reloj y validez de API Key) ---
    if (req.method === 'GET' && pathname === '/api/health') {
      const start = Date.now();
      const offsetMs = await exchange.syncTime(true);
      const latencyMs = Date.now() - start;
      let accountOk = null;
      let accountError = null;
      if (config.hasCredentials()) {
        try {
          await exchange.getFreeBalance('USDT');
          accountOk = true;
        } catch (err) {
          accountOk = false;
          accountError = err.message;
        }
      }
      return sendJson(res, 200, {
        ok: config.hasCredentials() ? Boolean(accountOk) : true,
        environment: config.useTestnet ? 'TESTNET' : 'PRODUCCION',
        latencyMs,
        offsetMs,
        hasCredentials: config.hasCredentials(),
        accountOk,
        accountError,
      });
    }

    // --- Dust carryover ledger ---
    if (req.method === 'GET' && pathname === '/api/dust') {
      return sendJson(res, 200, { items: db.getDustSummary() });
    }

    // --- Rendimiento real acumulado (FIFO sobre myTrades) ---
    if (req.method === 'GET' && pathname === '/api/performance') {
      const report = await performance.computePerformanceReport();
      return sendJson(res, 200, report);
    }

    // --- Comision real por par (/sapi/v1/asset/tradeFee) ---
    if (req.method === 'GET' && pathname === '/api/fee') {
      const sym = (urlObj.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();
      const fee = await exchange.getTradeFee(sym);
      return sendJson(res, 200, fee);
    }

    // --- Editar OCO completa (TP + SL) ---
    if (req.method === 'POST' && pathname === '/api/edit-oco') {
      const body = await readJsonBody(req);
      const resEdit = await executor.editarOcoCompleta(body);
      broadcastEvent('log', {
        level: 'ok',
        message: `OCO editada en ${resEdit.symbol} (TP=${resEdit.tpPrice} | SL=${resEdit.slStopPrice}/${resEdit.slLimitPrice}).`,
      });
      return sendJson(res, 200, resEdit);
    }

    // --- Alertas personalizadas de precio y evaluacion posterior (+4h / +24h) ---
    if (req.method === 'GET' && pathname === '/api/alerts') {
      return sendJson(res, 200, {
        priceAlerts: alerts.listPriceAlerts(),
        outcomeStats: alerts.getOutcomeStats(),
        mute: alerts.getMuteStatus(),
        deliverySummary: db.getAlertLogSummary(),
        minScore: config.telegramMinScore,
        cooldownMin: config.telegramAlertCooldownMin,
      });
    }

    if (req.method === 'GET' && pathname === '/api/alerts/log') {
      const limit = Math.min(200, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '50', 10)));
      return sendJson(res, 200, {
        summary: db.getAlertLogSummary(),
        logs: db.getAlertLogs(limit),
      });
    }

    if (req.method === 'POST' && pathname === '/api/alerts/mute') {
      const body = await readJsonBody(req);
      const minutes = Number(body.minutes ?? 120);
      return sendJson(res, 200, alerts.setMuteMinutes(minutes));
    }

    if (req.method === 'POST' && pathname === '/api/alerts') {
      const body = await readJsonBody(req);
      const created = alerts.addPriceAlert(body);
      return sendJson(res, 200, { ok: true, alert: created });
    }

    if (req.method === 'DELETE' && pathname === '/api/alerts') {
      const id = urlObj.searchParams.get('id') || '';
      const removed = alerts.removePriceAlert(id);
      return sendJson(res, 200, { ok: removed });
    }

    // --- Telegram: test manual y envio de reporte (posiciones + viabilidad) ---
    if (req.method === 'POST' && pathname === '/api/telegram/test') {
      if (!config.hasTelegram()) {
        return sendJson(res, 400, { error: 'Configura TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID en config.env.' });
      }
      const ok = await notifier.enviarAlerta(
        'Prueba de conexión OK',
        'El bot de Binance Spot está conectado correctamente a Telegram.'
      );
      if (!ok) return sendJson(res, 400, { error: 'No se pudo enviar el mensaje. Verifica token y Chat ID (y pulsa Start en tu bot).' });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/telegram/report') {
      if (!config.hasTelegram()) {
        return sendJson(res, 400, { error: 'Configura TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID en config.env.' });
      }
      const ok = await telegramReporter.sendFullReport(lastTrackerItems, 'Reporte manual solicitado');
      if (!ok) return sendJson(res, 400, { error: 'No se pudo enviar el reporte a Telegram.' });
      lastTelegramReportMs = Date.now();
      return sendJson(res, 200, { ok: true });
    }

    // --- Tracker en vivo de operaciones abiertas / posiciones activas ---
    if (req.method === 'GET' && pathname === '/api/tracker') {
      if (!config.hasCredentials()) {
        return sendJson(res, 200, { hasCredentials: false, items: [], updatedAt: new Date().toISOString() });
      }

      const openOrders = await exchange.getOpenOrders();
      if (!openOrders || openOrders.length === 0) {
        return sendJson(res, 200, { hasCredentials: true, items: [], updatedAt: new Date().toISOString() });
      }

      // Agrupa ordenes abiertas por par
      const bySymbol = new Map();
      for (const o of openOrders) {
        if (!bySymbol.has(o.symbol)) bySymbol.set(o.symbol, []);
        bySymbol.get(o.symbol).push(o);
      }

      const csvRows = logger.leerUltimasFilas(500).reverse();
      const feeRate = Number(config.estimatedFeePct || 0.1) / 100;
      const items = [];

      for (const [symbol, orders] of bySymbol.entries()) {
        let currentPrice = null;
        try {
          currentPrice = await exchange.getTickerPrice(symbol);
        } catch (_) {
          currentPrice = null;
        }

        const sellOrders = orders.filter((o) => o.side === 'SELL');
        const buyOrders = orders.filter((o) => o.side === 'BUY');

        if (sellOrders.length > 0) {
          // Busca TP (LIMIT_MAKER / LIMIT), SL (STOP_LOSS_LIMIT / STOP_LOSS)
          const tpOrder = sellOrders.find((o) => o.type === 'LIMIT_MAKER' || o.type === 'LIMIT');
          const slOrder = sellOrders.find((o) => o.type === 'STOP_LOSS_LIMIT' || o.type === 'STOP_LOSS');
          const refOrder = tpOrder || slOrder || sellOrders[0];

          const quantity = Number(refOrder.origQty || 0);
          const tpPrice = tpOrder ? Number(tpOrder.price) : null;
          const slStopPrice = slOrder ? Number(slOrder.stopPrice || 0) || null : null;
          const slLimitPrice = slOrder ? Number(slOrder.price || 0) || null : null;
          const orderListId =
            refOrder.orderListId && Number(refOrder.orderListId) > 0
              ? refOrder.orderListId
              : null;

          // Precio de entrada: primero bitacora.csv, si no myTrades de Binance
          let entryPrice = null;
          let entrySource = 'N/A';
          let entryDate = null;

          const buyFromCsv = csvRows.find(
            (r) =>
              String(r.par).toUpperCase() === symbol &&
              String(r.lado).toUpperCase() === 'BUY' &&
              ['FILLED', 'PARTIALLY_FILLED'].includes(String(r.estado).toUpperCase()) &&
              Number(r.precio) > 0
          );

          if (buyFromCsv) {
            entryPrice = Number(buyFromCsv.precio);
            entrySource = 'bitácora';
            entryDate = buyFromCsv.fecha;
          } else {
            try {
              const trades = await exchange.signedRequest('GET', '/api/v3/myTrades', {
                symbol,
                limit: 10,
              });
              const lastBuy = Array.isArray(trades)
                ? [...trades].reverse().find((t) => t.isBuyer)
                : null;
              if (lastBuy) {
                entryPrice = Number(lastBuy.price);
                entrySource = 'Binance';
                entryDate = new Date(lastBuy.time).toISOString();
              }
            } catch (_) {
              // ignore myTrades lookup failure
            }
          }

          let diffPct = null;
          let unrealizedPnlGross = null;
          let estimatedFeesUsdt = null;
          let unrealizedPnlNet = null;
          let breakEvenPrice = null;
          let distanceToTpPct = null;
          let distanceToSlPct = null;
          let distanceToBePct = null;
          let progressPct = null;
          let entryMarkerPct = null;
          let beMarkerPct = null;
          let projectedTpNet = null;
          let projectedSlNet = null;
          let projectedTpPct = null;
          let projectedSlPct = null;
          let riskReward = null;
          let investedUsdt = null;
          let currentValueUsdt = null;
          let stateLabel = orderListId ? 'PROTEGIDA' : 'SIN_OCO';

          if (currentPrice && currentPrice > 0) {
            currentValueUsdt = currentPrice * quantity;
          }

          if (entryPrice && entryPrice > 0) {
            investedUsdt = entryPrice * quantity;
            breakEvenPrice = entryPrice * ((1 + feeRate) / Math.max(0.0001, 1 - feeRate));
            if (currentPrice && currentPrice > 0) {
              diffPct = ((currentPrice - entryPrice) / entryPrice) * 100;
              unrealizedPnlGross = (currentPrice - entryPrice) * quantity;
              estimatedFeesUsdt = (entryPrice + currentPrice) * quantity * feeRate;
              unrealizedPnlNet = unrealizedPnlGross - estimatedFeesUsdt;
              distanceToBePct = ((breakEvenPrice - currentPrice) / currentPrice) * 100;
              if (unrealizedPnlNet >= 0) {
                stateLabel = 'EN_GANANCIA';
              } else if (currentPrice > entryPrice) {
                stateLabel = 'CUBRIENDO_COMISION';
              } else {
                stateLabel = 'EN_PERDIDA';
              }
            }

            if (tpPrice && tpPrice > 0) {
              const tpGross = (tpPrice - entryPrice) * quantity;
              const tpFees = (entryPrice + tpPrice) * quantity * feeRate;
              projectedTpNet = tpGross - tpFees;
              projectedTpPct = investedUsdt > 0 ? (projectedTpNet / investedUsdt) * 100 : null;
            }
            if (slLimitPrice && slLimitPrice > 0) {
              const slGross = (slLimitPrice - entryPrice) * quantity;
              const slFees = (entryPrice + slLimitPrice) * quantity * feeRate;
              projectedSlNet = slGross - slFees;
              projectedSlPct = investedUsdt > 0 ? (projectedSlNet / investedUsdt) * 100 : null;
            } else if (slStopPrice && slStopPrice > 0) {
              const slGross = (slStopPrice - entryPrice) * quantity;
              const slFees = (entryPrice + slStopPrice) * quantity * feeRate;
              projectedSlNet = slGross - slFees;
              projectedSlPct = investedUsdt > 0 ? (projectedSlNet / investedUsdt) * 100 : null;
            }
            if (projectedTpNet > 0 && projectedSlNet < 0) {
              riskReward = Number((projectedTpNet / Math.abs(projectedSlNet)).toFixed(2));
            }
          }

          if (currentPrice && tpPrice) {
            distanceToTpPct = ((tpPrice - currentPrice) / currentPrice) * 100;
          }
          if (currentPrice && slStopPrice) {
            distanceToSlPct = ((currentPrice - slStopPrice) / currentPrice) * 100;
          }

          if (tpPrice && slStopPrice && tpPrice > slStopPrice && currentPrice) {
            const span = tpPrice - slStopPrice;
            progressPct = Math.max(0, Math.min(100, ((currentPrice - slStopPrice) / span) * 100));
            if (entryPrice) {
              entryMarkerPct = Math.max(0, Math.min(100, ((entryPrice - slStopPrice) / span) * 100));
            }
            if (breakEvenPrice) {
              beMarkerPct = Math.max(0, Math.min(100, ((breakEvenPrice - slStopPrice) / span) * 100));
            }
          }

          items.push({
            kind: 'POSITION',
            symbol,
            quantity,
            orderListId,
            orderIds: sellOrders.map((o) => o.orderId),
            entryPrice,
            entrySource,
            entryDate,
            currentPrice,
            investedUsdt,
            currentValueUsdt,
            breakEvenPrice,
            feePct: Number(config.estimatedFeePct || 0.1),
            estimatedFeesUsdt,
            tpPrice,
            slStopPrice,
            slLimitPrice,
            diffPct,
            unrealizedPnlGross,
            unrealizedPnlNet,
            projectedTpNet,
            projectedSlNet,
            projectedTpPct,
            projectedSlPct,
            riskReward,
            distanceToTpPct,
            distanceToSlPct,
            distanceToBePct,
            progressPct,
            entryMarkerPct,
            beMarkerPct,
            stateLabel,
            hasOco: Boolean(tpOrder && slOrder),
          });
        }

        // Tambien muestra compras LIMIT pendientes de llenarse
        for (const b of buyOrders) {
          const targetBuy = Number(b.price || 0);
          const qty = Number(b.origQty || 0);
          const distPct =
            currentPrice && targetBuy > 0
              ? ((targetBuy - currentPrice) / currentPrice) * 100
              : null;
          items.push({
            kind: 'PENDING_BUY',
            symbol,
            quantity: qty,
            orderId: b.orderId,
            orderIds: [b.orderId],
            entryPrice: targetBuy,
            entrySource: 'LIMIT',
            entryDate: b.time ? new Date(b.time).toISOString() : null,
            currentPrice,
            diffPct: distPct,
            stateLabel: 'PENDIENTE_COMPRA',
            hasOco: false,
          });
        }
      }

      lastTrackerItems = items;
      return sendJson(res, 200, {
        hasCredentials: true,
        items,
        updatedAt: new Date().toISOString(),
      });
    }

    // --- Contexto informativo de entrada (vela cerrada, 3TF, S/R, Order Book, SL por ATR) ---
    if (req.method === 'GET' && pathname === '/api/context') {
      const symbol = (urlObj.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();
      const interval = (urlObj.searchParams.get('interval') || '15m').trim();
      const htfMap = {
        '1m': ['15m', '1h'],
        '3m': ['15m', '1h'],
        '5m': ['15m', '1h'],
        '15m': ['1h', '4h'],
        '30m': ['1h', '4h'],
        '1h': ['4h', '1d'],
        '2h': ['4h', '1d'],
        '4h': ['1d', '1d'],
        '6h': ['1d', '1d'],
        '12h': ['1d', '1d'],
        '1d': ['1d', '1d'],
      };
      const [htfInterval, htf2Interval] = htfMap[interval] || ['1h', '4h'];

      const [fresh, htfFresh, htf2Fresh, orderBook, btc15, btc1h] = await Promise.all([
        exchange.getKlines(symbol, interval, 150),
        htfInterval === interval
          ? Promise.resolve(null)
          : exchange.getKlines(symbol, htfInterval, 100).catch(() => null),
        htf2Interval === htfInterval || htf2Interval === interval
          ? Promise.resolve(null)
          : exchange.getKlines(symbol, htf2Interval, 100).catch(() => null),
        exchange.getOrderBookSnapshot(symbol, 20),
        symbol !== 'BTCUSDT' ? exchange.getKlines('BTCUSDT', '15m', 60).catch(() => null) : Promise.resolve(null),
        symbol !== 'BTCUSDT' ? exchange.getKlines('BTCUSDT', '1h', 60).catch(() => null) : Promise.resolve(null),
      ]);

      const candles = mergeAndSaveKlines(symbol, interval, fresh, 1000);
      const htfCandles = htfFresh
        ? mergeAndSaveKlines(symbol, htfInterval, htfFresh, 500)
        : candles;
      const htf2Candles = htf2Fresh
        ? mergeAndSaveKlines(symbol, htf2Interval, htf2Fresh, 500)
        : htfCandles;

      const ctx = analytics.analyzeEntryContext({
        symbol,
        interval,
        candles,
        htfInterval,
        htfCandles,
        htf2Interval,
        htf2Candles,
        orderBook,
      });

      if (symbol !== 'BTCUSDT' && btc15 && btc1h && btc1h.length >= 50) {
        const t15 = analytics.inferTrend(btc15.slice(0, -1));
        const t1h = analytics.inferTrend(btc1h.slice(0, -1));
        const cNow = btc1h[btc1h.length - 1].close;
        const cPrev = btc1h[Math.max(0, btc1h.length - 5)].close;
        const chg4hPct = cPrev > 0 ? Number((((cNow - cPrev) / cPrev) * 100).toFixed(2)) : 0;
        let tone = 'neutral';
        if (t15.label === 'Alcista' && t1h.label === 'Alcista') tone = 'ok';
        else if (t15.label === 'Bajista' && t1h.label === 'Bajista') tone = 'err';
        else if (chg4hPct <= -1.2) tone = 'warn';
        ctx.btcRef = {
          trend15m: t15.label,
          trend1h: t1h.label,
          chg4hPct,
          tone,
        };
      } else {
        ctx.btcRef = null;
      }

      return sendJson(res, 200, ctx);
    }

    // --- Simulador historico del score de contexto (paginado hasta 3000 velas, con TP/SL + comisiones) ---
    if (req.method === 'GET' && pathname === '/api/context-backtest') {
      const symbol = (urlObj.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();
      const interval = (urlObj.searchParams.get('interval') || '15m').trim();
      const candlesLimit = Math.min(3000, Math.max(200, parseInt(urlObj.searchParams.get('candles') || '1000', 10)));
      const horizonBars = Math.min(72, Math.max(4, parseInt(urlObj.searchParams.get('horizon') || '16', 10)));
      const minScore = Math.min(90, Math.max(50, parseInt(urlObj.searchParams.get('minScore') || '65', 10)));
      const tpPct = Math.min(20, Math.max(0.2, parseFloat(urlObj.searchParams.get('tpPct') || '2.5')));
      const slPct = Math.min(15, Math.max(0.2, parseFloat(urlObj.searchParams.get('slPct') || '1.2')));
      const fresh = await exchange.getKlinesExtended(symbol, interval, candlesLimit);
      const candles = mergeAndSaveKlines(symbol, interval, fresh, Math.max(1000, candlesLimit));
      const bt = analytics.runContextBacktest({
        symbol,
        interval,
        candles,
        horizonBars,
        minScore,
        tpPct,
        slPct,
        feePct: config.estimatedFeePct,
      });
      return sendJson(res, 200, bt);
    }

    // --- Velas (klines) publicas con persistencia local y carga extendida bajo demanda ---
    if (req.method === 'GET' && pathname === '/api/klines') {
      const symbol = (urlObj.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();
      const interval = (urlObj.searchParams.get('interval') || '15m').trim();
      const limit = Math.min(3000, Math.max(20, parseInt(urlObj.searchParams.get('limit') || '300', 10)));
      const fresh =
        limit > 500
          ? await exchange.getKlinesExtended(symbol, interval, limit)
          : await exchange.getKlines(symbol, interval, limit);
      const candles = mergeAndSaveKlines(symbol, interval, fresh, Math.max(1000, limit));
      return sendJson(res, 200, { symbol, interval, candles, persistedCount: candles.length });
    }

    // --- Descargar bitacora.csv ---
    if (req.method === 'GET' && pathname === '/api/bitacora/download') {
      logger.ensureCsvFile();
      const csvContent = fs.readFileSync(config.logFile, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${path.basename(config.logFile)}"`,
        'Cache-Control': 'no-store',
      });
      return res.end(csvContent);
    }

    // --- Bitacora CSV ---
    if (req.method === 'GET' && pathname === '/api/bitacora') {
      const limit = Math.min(200, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '50', 10)));
      const rows = logger.leerUltimasFilas(limit).reverse();
      return sendJson(res, 200, { rows });
    }

    // --- Vista previa de operacion ---
    if (req.method === 'POST' && pathname === '/api/preview') {
      const body = await readJsonBody(req);
      const preview = await calcularPreview(body);
      return sendJson(res, 200, preview);
    }

    // --- Ejecutar operacion (LIMIT BUY + OCO) ---
    if (req.method === 'POST' && pathname === '/api/execute') {
      const body = await readJsonBody(req);
      broadcastEvent('log', {
        level: 'info',
        message: `Iniciando operacion ${String(body.symbol || '').toUpperCase()} por ${body.usdtAmount} USDT (${config.dryRun ? 'DRY_RUN' : 'REAL'})...`,
      });
      const result = await executor.ejecutarOperacion(body);
      broadcastEvent('log', {
        level: 'ok',
        message: result.simulated
          ? `Simulacion completada para ${result.symbol}.`
          : result.filled
            ? `Operacion ejecutada y protegida con OCO (${result.ocoOrderListId}).`
            : `Orden de compra sin ejecucion (${result.status}).`,
      });
      return sendJson(res, 200, result);
    }

    // --- Cancelar una orden abierta ---
    if (req.method === 'POST' && pathname === '/api/cancel-order') {
      const body = await readJsonBody(req);
      const symbol = String(body.symbol || '').trim().toUpperCase();
      const orderId = Number(body.orderId);
      if (!symbol || !Number.isFinite(orderId)) {
        return sendJson(res, 400, { error: 'Parametros symbol y orderId son obligatorios.' });
      }
      const canceled = await exchange.cancelOrder(symbol, orderId);
      logger.registrarEvento({
        par: symbol,
        order_id: orderId,
        tipo: canceled.type || '',
        lado: canceled.side || '',
        precio: canceled.price || '',
        cantidad: canceled.origQty || '',
        estado: 'CANCELED',
        nota: 'Cancelada manualmente desde interfaz web',
      });
      broadcastEvent('log', { level: 'ok', message: `Orden ${orderId} (${symbol}) cancelada.` });
      return sendJson(res, 200, canceled);
    }

    // --- Límites operativos y diarios (persistidos en SQLite sin tocar config.env) ---
    if (req.method === 'GET' && pathname === '/api/settings/limits') {
      return sendJson(res, 200, {
        maxOrderUsdt: config.maxOrderUsdt,
        maxDailyUsdt: config.maxDailyUsdt,
        maxOpenPositions: config.maxOpenPositions,
        dailyUsedUsdt: logger.getDailyExecutedUsdt(),
      });
    }

    if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/settings/limits') {
      const body = await readJsonBody(req);
      const maxOrderUsdt = Number(body.maxOrderUsdt);
      const maxDailyUsdt = Number(body.maxDailyUsdt);
      const maxOpenPositions = Math.floor(Number(body.maxOpenPositions));

      if (!Number.isFinite(maxOrderUsdt) || maxOrderUsdt < 6 || maxOrderUsdt > 10000) {
        return sendJson(res, 400, { error: 'Tope por orden debe estar entre 6 y 10,000 USDT.' });
      }
      if (!Number.isFinite(maxDailyUsdt) || maxDailyUsdt < 6 || maxDailyUsdt > 50000) {
        return sendJson(res, 400, { error: 'Tope diario debe estar entre 6 y 50,000 USDT.' });
      }
      if (maxDailyUsdt < maxOrderUsdt) {
        return sendJson(res, 400, { error: 'El tope diario debe ser mayor o igual al tope por orden.' });
      }
      if (!Number.isFinite(maxOpenPositions) || maxOpenPositions < 1 || maxOpenPositions > 10) {
        return sendJson(res, 400, { error: 'Máximo de posiciones abiertas debe estar entre 1 y 10.' });
      }

      config.maxOrderUsdt = Number(maxOrderUsdt.toFixed(2));
      config.maxDailyUsdt = Number(maxDailyUsdt.toFixed(2));
      config.maxOpenPositions = maxOpenPositions;

      db.setJsonState('risk_limits', {
        maxOrderUsdt: config.maxOrderUsdt,
        maxDailyUsdt: config.maxDailyUsdt,
        maxOpenPositions: config.maxOpenPositions,
        updatedAt: new Date().toISOString(),
      });

      const msg = `Límites actualizados: orden=$${config.maxOrderUsdt}, diario=$${config.maxDailyUsdt}, posiciones=${config.maxOpenPositions}.`;
      logger.info(msg);
      broadcastEvent('log', { level: 'ok', message: msg });
      return sendJson(res, 200, {
        ok: true,
        maxOrderUsdt: config.maxOrderUsdt,
        maxDailyUsdt: config.maxDailyUsdt,
        maxOpenPositions: config.maxOpenPositions,
        dailyUsedUsdt: logger.getDailyExecutedUsdt(),
      });
    }

    // --- Configuracion dinamica de Telegram (off | selectivo | alta) ---
    if (req.method === 'GET' && pathname === '/api/settings/telegram') {
      return sendJson(res, 200, {
        ...alerts.getTelegramSettings(),
        mute: alerts.getMuteStatus(),
        deliverySummary: db.getAlertLogSummary(),
      });
    }

    if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/settings/telegram') {
      const body = await readJsonBody(req);
      const next = alerts.setTelegramSettings(body || {});
      logger.info(`Telegram actualizado: modo=${next.mode}, enabled=${next.enabled}, minScore=${next.minScore}, cooldown=${next.cooldownMin}m`);
      return sendJson(res, 200, {
        ok: true,
        ...next,
        mute: alerts.getMuteStatus(),
      });
    }

    // --- Seguridad: Estado, 2FA con QR local y cambio de contraseña ---
    if (req.method === 'GET' && pathname === '/api/security/status') {
      return sendJson(res, 200, {
        authEnabled: config.authEnabled,
        username: config.authUsername,
        totpEnabled: Boolean(config.authTotpSecret),
      });
    }

    if (req.method === 'POST' && pathname === '/api/security/2fa/setup') {
      if (!config.authEnabled) {
        return sendJson(res, 400, { error: 'La autenticación remota no está activa en este entorno.' });
      }
      const secret = auth.generateTotpSecret();
      const label = encodeURIComponent(`BotBinance:${config.authUsername}`);
      const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=BotBinance`;
      const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
        width: 220,
        margin: 2,
        color: { dark: '#101828', light: '#ffffff' },
      });
      pendingTotpSetup = { secret, createdAt: Date.now() };
      return sendJson(res, 200, { secret, otpauthUri, qrDataUrl });
    }

    if (req.method === 'POST' && pathname === '/api/security/2fa/verify') {
      if (!pendingTotpSetup || Date.now() - pendingTotpSetup.createdAt > 10 * 60 * 1000) {
        return sendJson(res, 400, { error: 'Genera primero el código QR (expira en 10 min).' });
      }
      const body = await readJsonBody(req);
      const code = String(body.code || '').trim();
      if (!auth.verifyTotp(pendingTotpSetup.secret, code)) {
        return sendJson(res, 400, { error: 'Código de 6 dígitos inválido. Verifica la hora de tu teléfono.' });
      }
      const secret = pendingTotpSetup.secret;
      pendingTotpSetup = null;
      config.authTotpSecret = secret;
      updateEnvFile('AUTH_TOTP_SECRET', secret);
      auth.appendAudit('2FA_ENABLED', auth.getClientIp(req), config.authUsername, 'Activado mediante QR');
      return sendJson(res, 200, { ok: true, totpEnabled: true });
    }

    if (req.method === 'POST' && pathname === '/api/security/2fa/disable') {
      const body = await readJsonBody(req);
      if (!auth.verifyPassword(body.password, config.authPasswordHash)) {
        return sendJson(res, 400, { error: 'Contraseña actual incorrecta.' });
      }
      if (config.authTotpSecret && !auth.verifyTotp(config.authTotpSecret, body.code)) {
        return sendJson(res, 400, { error: 'Código 2FA actual inválido.' });
      }
      config.authTotpSecret = '';
      updateEnvFile('AUTH_TOTP_SECRET', '');
      auth.appendAudit('2FA_DISABLED', auth.getClientIp(req), config.authUsername);
      return sendJson(res, 200, { ok: true, totpEnabled: false });
    }

    if (req.method === 'POST' && pathname === '/api/security/password') {
      const body = await readJsonBody(req);
      if (!config.authEnabled) {
        return sendJson(res, 400, { error: 'La autenticación no está activa.' });
      }
      if (!auth.verifyPassword(body.currentPassword, config.authPasswordHash)) {
        return sendJson(res, 400, { error: 'Contraseña actual incorrecta.' });
      }
      const nextPass = String(body.newPassword || '');
      if (nextPass.length < 10) {
        return sendJson(res, 400, { error: 'La nueva contraseña debe tener al menos 10 caracteres.' });
      }
      const newHash = auth.hashPassword(nextPass);
      config.authPasswordHash = newHash;
      updateEnvFile('AUTH_PASSWORD_HASH', newHash);
      auth.appendAudit('PASSWORD_CHANGED', auth.getClientIp(req), config.authUsername);
      return sendJson(res, 200, { ok: true });
    }

    // --- Toggle Kill Switch ---
    if (req.method === 'POST' && pathname === '/api/kill-switch') {
      const body = await readJsonBody(req);
      const next =
        typeof body.active === 'boolean' ? body.active : !executor.isKillSwitchActive();
      const active = executor.setKillSwitch(next);
      broadcastEvent('killSwitch', { active });
      broadcastEvent('log', {
        level: active ? 'error' : 'ok',
        message: active ? 'Kill Switch ACTIVADO (compras pausadas).' : 'Kill Switch DESACTIVADO.',
      });
      return sendJson(res, 200, { active });
    }

    // --- Mover SL a Break-even (reemplaza OCO existente) ---
    if (req.method === 'POST' && pathname === '/api/move-sl-be') {
      const body = await readJsonBody(req);
      const resBe = await executor.moverSlABreakEven(body);
      broadcastEvent('log', {
        level: 'ok',
        message: `SL movido a Break-even en ${resBe.symbol} (OCO #${resBe.ocoOrderListId}).`,
      });
      return sendJson(res, 200, resBe);
    }

    // --- Proteger manualmente saldo existente con OCO ---
    if (req.method === 'POST' && pathname === '/api/protect-oco') {
      const body = await readJsonBody(req);
      const resOco = await executor.protegerConOco(body);
      broadcastEvent('log', {
        level: 'ok',
        message: `OCO manual creada para ${resOco.symbol} (orderListId=${resOco.ocoOrderListId}).`,
      });
      return sendJson(res, 200, resOco);
    }

    // --- Cierre de emergencia a mercado (MARKET SELL) ---
    if (req.method === 'POST' && pathname === '/api/emergency-sell') {
      const body = await readJsonBody(req);
      const resSell = await executor.cierreEmergenciaMercado(body);
      broadcastEvent('log', {
        level: 'error',
        message: `Cierre de emergencia MARKET SELL ejecutado en ${resSell.symbol} (${resSell.executedQty}).`,
      });
      return sendJson(res, 200, resSell);
    }

    // --- Iniciar / detener User Data Stream ---
    if (req.method === 'POST' && pathname === '/api/stream/toggle') {
      if (stream.isRunning) {
        await stream.stop();
        broadcastEvent('stream', { running: false, mode: null });
        return sendJson(res, 200, { running: false, mode: null });
      }
      await stream.start();
      broadcastEvent('stream', { running: true, mode: stream.activeMode });
      return sendJson(res, 200, { running: true, mode: stream.activeMode });
    }

    // --- Libreria local TradingView Lightweight Charts ---
    if (req.method === 'GET' && pathname === '/vendor/lightweight-charts.js') {
      const libPath = path.join(
        __dirname,
        'node_modules',
        'lightweight-charts',
        'dist',
        'lightweight-charts.standalone.production.js'
      );
      fs.readFile(libPath, (err, content) => {
        if (err) {
          res.writeHead(404);
          return res.end('Libreria lightweight-charts no encontrada');
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(content);
      });
      return;
    }

    // --- Archivos estaticos ---
    if (req.method === 'GET') {
      return serveStatic(res, pathname);
    }

    return sendJson(res, 404, { error: 'Ruta no encontrada.' });
  } catch (err) {
    broadcastEvent('log', { level: 'error', message: err.message });
    return sendJson(res, 400, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  const url = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
  console.log('\n============================================================');
  console.log('   INTERFAZ GRAFICA - BOT BINANCE SPOT');
  console.log('============================================================');
  console.log(` Bind:      ${HOST}:${PORT} (${url})`);
  console.log(` Entorno:   ${config.useTestnet ? 'TESTNET' : 'PRODUCCION (!)'} | Modo: ${config.dryRun ? 'DRY_RUN (simulacion)' : 'REAL (!)'}`);
  console.log(` Claves:    ${config.hasCredentials() ? 'Configuradas' : 'No configuradas'}`);
  console.log(` Auth:      ${config.authEnabled ? `ACTIVA${config.authTotpSecret ? ' + 2FA TOTP' : ''}` : 'Desactivada (solo local)'}`);
  if (HOST === '0.0.0.0' && !config.authEnabled) {
    console.warn(' ADVERTENCIA CRITICA: HOST=0.0.0.0 sin AUTH_ENABLED=true! NO expongas este puerto a internet.');
  }
  console.log('============================================================\n');

  // Auto-iniciar User Data Stream y comandos Telegram si hay credenciales y Telegram activo
  if (config.hasCredentials() && config.hasTelegram()) {
    stream.start().catch((err) => {
      logger.warn(`No se pudo auto-iniciar User Data Stream: ${err.message}`);
    });
    telegramBot.start(async () => lastTrackerItems, stream);
  }
});

async function shutdown(signal) {
  console.log(`\nRecibido ${signal}. Cerrando servidor y stream de forma segura...`);
  monitor.stopMonitor();
  telegramBot.stop();
  await stream.stop();
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Iniciar monitor periodico modular (src/monitor.js)
monitor.startMonitor({
  getTrackerItems: () => lastTrackerItems,
  stream,
  broadcastEvent,
});
