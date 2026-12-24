/**
 * Formateador de reportes para Telegram con formato HTML, colores semanticos y emojis:
 *  - Estado de posiciones abiertas (entrada, actual, %, PnL neto, TP/SL aprox.)
 *  - Viabilidad / Contexto de entrada de pares vigilados (score, RSI, ATR%, SL sugerido)
 */
const config = require('./config');
const exchange = require('./exchange');
const analytics = require('./analytics');
const notifier = require('./notifier');

function formatPrice(val) {
  if (!Number.isFinite(val)) return '—';
  if (val >= 1000) return val.toFixed(2);
  if (val >= 10) return val.toFixed(3);
  if (val >= 1) return val.toFixed(4);
  return val.toFixed(6);
}

function buildPositionsText(items) {
  const positions = (items || []).filter((i) => i.kind === 'POSITION');
  if (positions.length === 0) {
    return '📭 <b>Posiciones abiertas:</b> ninguna por ahora.';
  }

  let totalNet = 0;
  const lines = [`📌 <b>Posiciones abiertas (${positions.length})</b>`];

  for (const p of positions) {
    const net = Number.isFinite(p.unrealizedPnlNet) ? p.unrealizedPnlNet : 0;
    totalNet += net;
    const pct = Number.isFinite(p.diffPct)
      ? `${p.diffPct >= 0 ? '+' : ''}${p.diffPct.toFixed(2)}%`
      : '—';

    let badge = '⚪ <b>PROTEGIDA</b>';
    if (p.stateLabel === 'EN_GANANCIA') badge = '🟢 <b>EN GANANCIA</b>';
    else if (p.stateLabel === 'CUBRIENDO_COMISION') badge = '🟡 <b>CUBRIENDO COMISIÓN</b>';
    else if (p.stateLabel === 'EN_PERDIDA') badge = '🔴 <b>EN PÉRDIDA</b>';

    const netEmoji = net >= 0 ? '📈' : '📉';
    lines.push(
      `\n<b>${notifier.escapeHtml(p.symbol)}</b> · ${badge}\n` +
        `${netEmoji} <b>${pct}</b> · Neto est.: <b>${net >= 0 ? '+' : ''}$${net.toFixed(4)} USDT</b>\n` +
        `🔹 Entrada: <code>${formatPrice(p.entryPrice)}</code>\n` +
        `⏱ Actual:  <code>${formatPrice(p.currentPrice)}</code>` +
        (p.breakEvenPrice ? `\n⚖️ Break-even: <code>${formatPrice(p.breakEvenPrice)}</code>` : '') +
        (p.tpPrice ? `\n🎯 TP: <code>${formatPrice(p.tpPrice)}</code> (<b>+$${Number(p.projectedTpNet || 0).toFixed(4)}</b>)` : '') +
        (p.slStopPrice ? `\n🛡️ SL: <code>${formatPrice(p.slStopPrice)}</code> (<b>$${Number(p.projectedSlNet || 0).toFixed(4)}</b>)` : '')
    );
  }

  const totalEmoji = totalNet >= 0 ? '💚' : '💔';
  lines.push(`\n${totalEmoji} <b>PnL neto flotante total:</b> <code>${totalNet >= 0 ? '+' : ''}$${totalNet.toFixed(4)} USDT</code>`);
  return lines.join('\n');
}

async function buildViabilityText(symbols = config.telegramWatchSymbols, interval = '15m') {
  const lines = [`📊 <b>Contexto de entrada (${interval})</b>`];

  for (const raw of symbols) {
    const symbol = String(raw).trim().toUpperCase();
    try {
      const [candles, htfCandles] = await Promise.all([
        exchange.getKlines(symbol, interval, 120),
        exchange.getKlines(symbol, '1h', 80).catch(() => null),
      ]);
      const ctx = analytics.analyzeEntryContext({
        symbol,
        interval,
        candles,
        htfInterval: '1h',
        htfCandles: htfCandles || candles,
      });
      if (!ctx.available) continue;

      let toneEmoji = '⚪';
      if (ctx.statusTone === 'ok') toneEmoji = '🟢';
      else if (ctx.statusTone === 'warn') toneEmoji = '🟡';
      else if (ctx.statusTone === 'err') toneEmoji = '🔴';

      const trendEmoji =
        ctx.metrics.htfTrend === 'Alcista'
          ? '📈'
          : ctx.metrics.htfTrend === 'Bajista'
            ? '📉'
            : '➡️';

      lines.push(
        `\n${toneEmoji} <b>${symbol}</b> — <b>${notifier.escapeHtml(ctx.statusLabel)}</b> (<code>${ctx.score}/100</code>)\n` +
          `   RSI: <code>${ctx.metrics.rsi14 ?? '—'}</code> · ATR: <code>${ctx.metrics.atrPct}%</code> · ${trendEmoji} 1h: <b>${ctx.metrics.htfTrend}</b>\n` +
          `   💡 SL sug.: <code>${ctx.suggestion.slTriggerPct}% / ${ctx.suggestion.slLimitPct}%</code>`
      );
    } catch (_) {
      // omite si un par falla
    }
  }

  return lines.join('\n');
}

async function sendFullReport(trackerItems, reason = 'Reporte periódico') {
  if (!config.hasTelegram()) return false;
  const posText = buildPositionsText(trackerItems);
  const viaText = await buildViabilityText();
  const detail =
    `${posText}\n\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `${viaText}\n\n` +
    `ℹ️ <i>Solo informativo · toda entrada tiene riesgo y tú decides.</i>`;
  return notifier.enviarAlerta(`📬 ${reason}`, detail, { rawHtml: true });
}

module.exports = {
  buildPositionsText,
  buildViabilityText,
  sendFullReport,
};
