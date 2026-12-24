/**
 * Notificaciones opcionales por Telegram con formato HTML y emojis.
 * Si TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID no estan configurados, no hace nada.
 */
const axios = require('axios');
const config = require('./config');

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function enviarAlerta(titulo, detalle = '', { rawHtml = false } = {}) {
  if (!config.hasTelegram()) return false;

  const isProd = !config.useTestnet;
  const envBadge = isProd ? '🔴 <b>PRODUCCIÓN</b>' : '🔵 <b>TESTNET</b>';
  const body = rawHtml ? String(detalle || '') : escapeHtml(detalle);
  const text =
    `🦆 <b>Hex Binance Spot</b> · ${envBadge}\n` +
    `<b>${escapeHtml(titulo)}</b>` +
    (body ? `\n━━━━━━━━━━━━━━━━━━\n${body}` : '');

  try {
    await axios.post(
      `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`,
      {
        chat_id: config.telegramChatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      },
      { timeout: 8000 }
    );
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  enviarAlerta,
  escapeHtml,
};
