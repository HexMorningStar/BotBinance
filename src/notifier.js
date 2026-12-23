/**
 * Notificaciones opcionales por Telegram.
 * Si TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID no estan configurados, no hace nada.
 */
const axios = require('axios');
const config = require('./config');

async function enviarAlerta(titulo, detalle = '') {
  if (!config.hasTelegram()) return false;

  const envLabel = config.useTestnet ? 'TESTNET' : 'PRODUCCION';
  const text = `[Binance Bot · ${envLabel}]\n${titulo}${detalle ? `\n${detalle}` : ''}`;

  try {
    await axios.post(
      `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`,
      {
        chat_id: config.telegramChatId,
        text,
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
};
