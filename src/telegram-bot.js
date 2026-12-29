/**
 * Comandos interactivos por Telegram (long-polling seguro).
 * SOLO responde al TELEGRAM_CHAT_ID autorizado en config.env.
 *
 * Comandos disponibles:
 *  /estado      - Estado general del bot, saldo USDT, stream y Kill Switch
 *  /posiciones  - Posiciones abiertas actuales (entrada, %, PnL neto, TP/SL)
 *  /contexto    - Viabilidad 3TF + S/R + Order Book de pares vigilados
 *  /pausa       - Activa el Kill Switch (pausa nuevas compras)
 *  /reanudar    - Desactiva el Kill Switch
 *  /ayuda       - Lista de comandos
 */
const axios = require('axios');
const config = require('./config');
const exchange = require('./exchange');
const executor = require('./executor');
const notifier = require('./notifier');
const telegramReporter = require('./telegram-reporter');

let polling = false;
let offset = 0;

async function handleCommand(text, getTrackerItems, stream) {
  const parts = String(text || '').trim().split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase().replace(/@.+$/, '');
  const arg = parts[1];

  switch (cmd) {
    case '/start':
    case '/ayuda':
    case '/help':
      await notifier.enviarAlerta(
        '🤖 Comandos disponibles',
        '<code>/estado</code> — Saldo, entorno, stream y Kill Switch\n' +
          '<code>/posiciones</code> — Operaciones abiertas en vivo\n' +
          '<code>/contexto</code> — Viabilidad 3TF, S/R y Order Book\n' +
          '<code>/alertas</code> — Auditoría de entregas y +4h/+24h\n' +
          '<code>/modo [off|selectivo|alta]</code> — Cambiar modo de vigilancia\n' +
          '<code>/silenciar [min]</code> — Silencia avisos informativos (0 = reactivar)\n' +
          '<code>/pausa</code> — Activar Kill Switch (pausa compras)\n' +
          '<code>/reanudar</code> — Desactivar Kill Switch',
        { rawHtml: true, priority: 'critical' }
      );
      break;

    case '/modo': {
      const alerts = require('./alerts');
      const m = String(arg || '').toLowerCase();
      if (!['off', 'selectivo', 'alta'].includes(m)) {
        const cur = alerts.getTelegramSettings();
        await notifier.enviarAlerta(
          '⚙️ Modo actual de Telegram',
          `Modo: <b>${cur.mode.toUpperCase()}</b> (${cur.enabled ? 'ON' : 'OFF'})\n` +
            `Score mínimo: <code>${cur.minScore}/100</code> · Cooldown: <code>${cur.cooldownMin} min</code>\n` +
            `S/R: ${cur.srAlerts ? 'ON' : 'OFF'} · Vol.: ${cur.volSpikeAlerts ? 'ON' : 'OFF'} · Reportes: ${cur.periodicReports ? 'ON' : 'OFF'}\n\n` +
            `Usa: <code>/modo off</code> · <code>/modo selectivo</code> · <code>/modo alta</code>`,
          { rawHtml: true, priority: 'critical' }
        );
        break;
      }
      const next = alerts.setTelegramSettings({ mode: m });
      const desc = m === 'off'
        ? 'Solo recibirás alertas críticas de seguridad (SL, TP, OCO, Stream caído).'
        : m === 'selectivo'
          ? `Solo oportunidades fuertes (score ≥${next.minScore}, cooldown ${next.cooldownMin}m, picos de volumen extremos ≥3.5×). Sin spam de soporte/resistencia.`
          : `Alta vigilancia (score ≥${next.minScore}, cooldown ${next.cooldownMin}m, soporte/resistencia, volumen ≥2.5× y reportes periódicos).`;
      await notifier.enviarAlerta(
        `✅ Modo cambiado a ${m.toUpperCase()}`,
        desc,
        { rawHtml: true, priority: 'critical' }
      );
      break;
    }

    case '/alertas': {
      const db = require('./db');
      const alerts = require('./alerts');
      const sum = db.getAlertLogSummary();
      const mute = alerts.getMuteStatus();
      const out = alerts.getOutcomeStats();
      await notifier.enviarAlerta(
        '🔔 Auditoría de alertas',
        `🔇 Silencio informativo: <b>${mute.muted ? `ACTIVO (${mute.remainingMin} min)` : 'OFF'}</b>\n` +
          `📨 Entregas SQLite: <b>${sum.sent}</b> enviadas · <b>${sum.failed}</b> fallidas · <b>${sum.silenced}</b> silenciadas\n` +
          `📊 Alertas Favorable: <b>${out.totalAlerts}</b>\n` +
          `⏱ +4h: ${out.winRate4h !== null ? `<b>${out.winRate4h}%</b> (${out.evaluated4h} eval., prom. ${out.avg4h >= 0 ? '+' : ''}${out.avg4h}%)` : 'pendiente'}\n` +
          `📆 +24h: ${out.winRate24h !== null ? `<b>${out.winRate24h}%</b> (${out.evaluated24h} eval., prom. ${out.avg24h >= 0 ? '+' : ''}${out.avg24h}%)` : 'pendiente'}`,
        { rawHtml: true, priority: 'critical' }
      );
      break;
    }

    case '/silenciar': {
      const alerts = require('./alerts');
      const mins = arg !== undefined ? parseInt(arg, 10) : 120;
      const st = alerts.setMuteMinutes(Number.isFinite(mins) ? mins : 120);
      await notifier.enviarAlerta(
        st.muted ? '🔇 Alertas informativas silenciadas' : '🔊 Alertas informativas reactivadas',
        st.muted
          ? `Silenciadas por <b>${st.remainingMin} min</b>. Las críticas (SL, OCO, Stream caído) <b>SIEMPRE</b> llegarán.`
          : 'Volverás a recibir alertas de contexto, volumen y soporte/resistencia.',
        { rawHtml: true, priority: 'critical' }
      );
      break;
    }

    case '/estado': {
      let freeUsdt = '—';
      let bnbLine = '';
      if (config.hasCredentials()) {
        try {
          const [u, bnbFree, bnbPrice] = await Promise.all([
            exchange.getFreeBalance('USDT'),
            exchange.getFreeBalance('BNB').catch(() => 0),
            exchange.getTickerPrice('BNBUSDT').catch(() => 0),
          ]);
          freeUsdt = `${u.toFixed(2)} USDT`;
          const bnbUsdt = bnbFree * bnbPrice;
          bnbLine = `\n🟡 BNB: <code>${bnbFree.toFixed(5)}</code> (~$${bnbUsdt.toFixed(2)})` +
            (bnbUsdt < config.minBnbAlertUsdt
              ? ` ⚠️ <i>bajo umbral ($${config.minBnbAlertUsdt}): considera tener BNB para descuento 0.075%</i>`
              : '');
        } catch (_) {}
      }
      const st = stream ? stream.getHealth() : { running: false };
      await notifier.enviarAlerta(
        '📡 Estado del bot',
        `💰 USDT libre: <code>${freeUsdt}</code>${bnbLine}\n` +
          `🛡️ Modo: <b>${config.dryRun ? 'DRY_RUN' : 'REAL'}</b>\n` +
          `⛔ Kill Switch: <b>${executor.isKillSwitchActive() ? 'ACTIVO (pausado)' : 'Inactivo'}</b>\n` +
          `📶 User Data Stream: <b>${st.running ? 'ONLINE' : 'OFFLINE'}</b>` +
          (st.lastEventAgoSec !== null && st.lastEventAgoSec !== undefined
            ? ` (último evento hace ${st.lastEventAgoSec}s)`
            : '') +
          `\n⚙️ Límites: <code>$${config.maxOrderUsdt}</code>/orden · <code>$${config.maxDailyUsdt}</code>/día · máx. <code>${config.maxOpenPositions}</code> abiertas`,
        { rawHtml: true }
      );
      break;
    }

    case '/posiciones': {
      const items = typeof getTrackerItems === 'function' ? await getTrackerItems() : [];
      await notifier.enviarAlerta(
        '📌 Posiciones abiertas',
        telegramReporter.buildPositionsText(items),
        { rawHtml: true }
      );
      break;
    }

    case '/contexto': {
      const via = await telegramReporter.buildViabilityText();
      await notifier.enviarAlerta('📊 Viabilidad actual', via, { rawHtml: true });
      break;
    }

    case '/pausa':
      executor.setKillSwitch(true);
      await notifier.enviarAlerta(
        '🛑 Kill Switch ACTIVADO',
        'Nuevas compras pausadas desde Telegram. Tus órdenes OCO abiertas siguen intactas.'
      );
      break;

    case '/reanudar':
      executor.setKillSwitch(false);
      await notifier.enviarAlerta(
        '✅ Kill Switch DESACTIVADO',
        'Operación manual reanudada desde Telegram.'
      );
      break;

    default:
      break;
  }
}

async function pollLoop(getTrackerItems, stream) {
  while (polling) {
    try {
      const { data } = await axios.get(
        `https://api.telegram.org/bot${config.telegramBotToken}/getUpdates`,
        {
          params: { offset, timeout: 25, allowed_updates: JSON.stringify(['message']) },
          timeout: 32000,
        }
      );

      if (data && data.ok && Array.isArray(data.result)) {
        for (const u of data.result) {
          offset = u.update_id + 1;
          const msg = u.message;
          if (!msg || !msg.chat || !msg.text) continue;
          // Seguridad estricta: SOLO responder a tu Chat ID autorizado
          if (String(msg.chat.id) !== String(config.telegramChatId)) continue;
          if (msg.text.startsWith('/')) {
            await handleCommand(msg.text, getTrackerItems, stream);
          }
        }
      }
    } catch (_) {
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

function start(getTrackerItems, stream) {
  if (polling || !config.hasTelegram()) return;
  polling = true;
  pollLoop(getTrackerItems, stream);
}

function stop() {
  polling = false;
}

module.exports = { start, stop };
