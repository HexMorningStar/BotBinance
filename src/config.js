/**
 * Carga centralizada y validada de variables de entorno.
 * Prioriza config.env; si no existe, carga .env.
 * Mantiene DRY_RUN=true y USE_TESTNET=true por defecto como medida de seguridad.
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const rootDir = path.resolve(__dirname, '..');
const configEnvPath = path.join(rootDir, 'config.env');
const dotEnvPath = path.join(rootDir, '.env');

if (fs.existsSync(configEnvPath)) {
  dotenv.config({ path: configEnvPath });
} else if (fs.existsSync(dotEnvPath)) {
  dotenv.config({ path: dotEnvPath });
} else {
  dotenv.config();
}

/**
 * Convierte un valor de texto a booleano de forma segura.
 * @param {string|undefined} value
 * @param {boolean} defaultValue
 * @returns {boolean}
 */
function parseBoolean(value, defaultValue) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'si', 'sí'].includes(normalized)) return true;
  if (['false', '0', 'no'].includes(normalized)) return false;
  return defaultValue;
}

/**
 * Convierte un valor de texto a numero positivo de forma segura.
 * @param {string|undefined} value
 * @param {number} defaultValue
 * @returns {number}
 */
function parseNumber(value, defaultValue) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : defaultValue;
}

const useTestnet = parseBoolean(process.env.USE_TESTNET, true);
const dryRun = parseBoolean(process.env.DRY_RUN, true);

const config = {
  apiKey: (process.env.BINANCE_API_KEY || '').trim(),
  apiSecret: (process.env.BINANCE_API_SECRET || '').trim(),
  dryRun,
  useTestnet,

  // URLs oficiales de Binance Spot (Produccion vs Testnet)
  baseUrl: useTestnet
    ? 'https://testnet.binance.vision'
    : 'https://api.binance.com',
  wsStreamUrl: useTestnet
    ? 'wss://stream.testnet.binance.vision/ws'
    : 'wss://stream.binance.com:9443/ws',
  wsApiUrl: useTestnet
    ? 'wss://ws-api.testnet.binance.vision/ws-api/v3'
    : 'wss://ws-api.binance.com:443/ws-api/v3',

  recvWindow: Math.min(parseNumber(process.env.RECV_WINDOW, 5000), 60000),
  minSafetyUsdt: Math.max(parseNumber(process.env.MIN_SAFETY_USDT, 6), 6),
  maxOrderUsdt: Math.max(parseNumber(process.env.MAX_ORDER_USDT, 50), 6),
  maxDailyUsdt: Math.max(parseNumber(process.env.MAX_DAILY_USDT, 200), 6),
  maxOpenPositions: Math.max(1, Math.floor(parseNumber(process.env.MAX_OPEN_POSITIONS, 3))),
  minBnbAlertUsdt: parseNumber(process.env.MIN_BNB_ALERT_USDT, 1),
  estimatedFeePct: parseNumber(process.env.ESTIMATED_FEE_PCT, 0.1),
  ocoMaxRetries: Math.max(1, Math.min(5, Math.floor(parseNumber(process.env.OCO_MAX_RETRIES, 3)))),
  orderFillTimeoutSec: Math.max(parseNumber(process.env.ORDER_FILL_TIMEOUT_SEC, 60), 5),
  orderPollIntervalMs: Math.max(parseNumber(process.env.ORDER_POLL_INTERVAL_MS, 2000), 500),
  notionalSafetyMargin: parseNumber(process.env.NOTIONAL_SAFETY_MARGIN, 0.02),

  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  telegramChatId: (process.env.TELEGRAM_CHAT_ID || '').trim(),
  telegramReportMin: Math.max(5, parseNumber(process.env.TELEGRAM_REPORT_MIN, 60)),
  telegramMinScore: Math.min(95, Math.max(50, parseNumber(process.env.TELEGRAM_MIN_SCORE, 70))),
  telegramAlertCooldownMin: Math.max(15, parseNumber(process.env.TELEGRAM_ALERT_COOLDOWN_MIN, 120)),
  telegramWatchSymbols: (process.env.TELEGRAM_WATCH_SYMBOLS || 'BTCUSDT,ETHUSDT,SOLUSDT')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean),

  // Red y seguridad de acceso remoto (Docker / DigitalOcean)
  host: (process.env.HOST || '127.0.0.1').trim(),
  port: Math.max(1, parseInt(process.env.UI_PORT || process.env.PORT || '3000', 10) || 3000),
  authEnabled: parseBoolean(process.env.AUTH_ENABLED, false),
  authUsername: (process.env.AUTH_USERNAME || 'admin').trim(),
  authPasswordHash: (process.env.AUTH_PASSWORD_HASH || '').trim(),
  sessionSecret: (process.env.SESSION_SECRET || '').trim(),
  authTotpSecret: (process.env.AUTH_TOTP_SECRET || '').trim().replace(/\s+/g, '').toUpperCase(),
  sessionTtlHours: Math.max(1, Math.min(168, parseNumber(process.env.SESSION_TTL_HOURS, 12))),
  cookieSecure: parseBoolean(process.env.COOKIE_SECURE, false),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  logFile: path.resolve(rootDir, (process.env.LOG_FILE || 'bitacora.csv').trim()),
  streamMode: (process.env.STREAM_MODE || 'auto').trim().toLowerCase(),
  listenKeyKeepAliveMin: Math.max(parseNumber(process.env.LISTEN_KEY_KEEPALIVE_MIN, 30), 5),

  hasCredentials() {
    return Boolean(this.apiKey && this.apiSecret);
  },

  hasTelegram() {
    return Boolean(this.telegramBotToken && this.telegramChatId);
  },

  // --- Configuracion aislada de Binance USDS-M Futures (Testnet y DRY_RUN por defecto) ---
  futuresUseTestnet: parseBoolean(process.env.FUTURES_USE_TESTNET, true),
  futuresDryRun: parseBoolean(process.env.FUTURES_DRY_RUN, true),
  futuresApiKey: (process.env.FUTURES_API_KEY || '').trim(),
  futuresApiSecret: (process.env.FUTURES_API_SECRET || '').trim(),
  futuresMaxLeverage: Math.max(1, Math.min(5, Math.floor(parseNumber(process.env.FUTURES_MAX_LEVERAGE, 3)))),
  futuresMaxMarginUsdt: Math.max(5, parseNumber(process.env.FUTURES_MAX_MARGIN_USDT, 50)),
  futuresMaxDailyLossUsdt: Math.max(1, parseNumber(process.env.FUTURES_MAX_DAILY_LOSS_USDT, 5)),
  futuresEstTakerFeePct: parseNumber(process.env.FUTURES_EST_TAKER_FEE_PCT, 0.05),
  futuresEstMakerFeePct: parseNumber(process.env.FUTURES_EST_MAKER_FEE_PCT, 0.02),

  hasFuturesCredentials() {
    return Boolean(this.futuresApiKey && this.futuresApiSecret);
  },
};

module.exports = config;
