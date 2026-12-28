/**
 * Notificaciones por Telegram con:
 *  - Reintentos automaticos (hasta 3 intentos con backoff y respeto a HTTP 429 retry_after)
 *  - Silencio temporal / horario nocturno solo para alertas informativas
 *    (las alertas criticas SL / OCO / Stream / Emergencia SIEMPRE pasan)
 *  - Bitacora de entrega en SQLite (alerts_log)
 */
const axios = require('axios');
const config = require('./config');
const db = require('./db');

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCriticalTitle(titulo = '') {
  const t = String(titulo).toUpperCase();
  return (
    t.includes('URGENTE') ||
    t.includes('CRÍTICA') ||
    t.includes('CRITICA') ||
    t.includes('DESCUBIERTA') ||
    t.includes('EMERGENCIA') ||
    t.includes('STOP LOSS') ||
    t.includes('SL EJECUTADO') ||
    t.includes('TP EJECUTADO') ||
    t.includes('STREAM CAÍDO')
  );
}

function isMutedNow() {
  try {
    const muteUntil = Number(db.getState('alerts_mute_until', 0) || 0);
    if (muteUntil > Date.now()) return true;
  } catch (_) {}
  return false;
}

async function enviarAlerta(titulo, detalle = '', { rawHtml = false, category = 'info', symbol = '', priority = 'normal' } = {}) {
  if (!config.hasTelegram()) return false;

  const isCritical = priority === 'critical' || isCriticalTitle(titulo);
  if (!isCritical && isMutedNow()) {
    db.logAlertDelivery({
      titulo,
      categoria: category,
      symbol,
      status: 'SILENCED',
      attempts: 0,
      error: 'Silencio temporal activo',
    });
    return false;
  }

  const isProd = !config.useTestnet;
  const envBadge = isProd ? '🔴 <b>PRODUCCIÓN</b>' : '🔵 <b>TESTNET</b>';
  const body = rawHtml ? String(detalle || '') : escapeHtml(detalle);
  const text =
    `🦆 <b>Hex Binance Spot</b> · ${envBadge}\n` +
    `<b>${escapeHtml(titulo)}</b>` +
    (body ? `\n━━━━━━━━━━━━━━━━━━\n${body}` : '');

  const maxAttempts = 3;
  let lastStatus = null;
  let lastError = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const resp = await axios.post(
        `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`,
        {
          chat_id: config.telegramChatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        },
        { timeout: 8000 }
      );
      lastStatus = resp && resp.status ? resp.status : 200;
      db.logAlertDelivery({
        titulo,
        categoria: category,
        symbol,
        status: 'SENT',
        httpStatus: lastStatus,
        attempts: attempt,
      });
      return true;
    } catch (err) {
      const resp = err && err.response;
      lastStatus = resp ? resp.status : null;
      lastError = (resp && resp.data && resp.data.description) || err.message || 'Error de red';

      if (attempt < maxAttempts) {
        const retryAfterSec = resp && resp.status === 429 && resp.data && resp.data.parameters
          ? Number(resp.data.parameters.retry_after || 2)
          : 0;
        const waitMs = retryAfterSec > 0 ? Math.min(10000, retryAfterSec * 1000) : attempt * 1200;
        await sleep(waitMs);
      }
    }
  }

  db.logAlertDelivery({
    titulo,
    categoria: category,
    symbol,
    status: 'FAILED',
    httpStatus: lastStatus,
    attempts: maxAttempts,
    error: lastError,
  });
  return false;
}

module.exports = {
  enviarAlerta,
  escapeHtml,
  isMutedNow,
};
