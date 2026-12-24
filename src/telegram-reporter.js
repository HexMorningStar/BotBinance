/**
 * Formateador y programador de reportes para Telegram:
 *  - Estado de posiciones abiertas (entrada, actual, %, PnL neto, TP/SL aprox.)
 *  - Viabilidad / Contexto de entrada de pares vigilados (score, RSI, ATR%, SL sugerido)
 *  - Aviso unico cuando una posicion cruza por encima de Break-even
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
    return 'Posiciones abiertas: ninguna.';
  }

  let totalNet = 0;
  const lines = [`Posiciones abiertas (${positions.length}):`];

  for (const p of positions) {
    const net = Number.isFinite(p.unrealizedPnlNet) ? p.unrealizedPnlNet : 0;
    totalNet += net;
    const pct = Number.isFinite(p.diffPct) ? `${p.diffPct >= 0 ? '+' : ''}${p.diffPct.toFixed(2)}%` : '—';
    const estado =
      p.stateLabel === 'EN_GANANCIA'
        ? 'EN GANANCIA'
        : p.stateLabel === 'CUBRIENDO_COMISION'
          ? 'CUBRIENDO COMISION'
          : p.stateLabel === 'EN_PERDIDA'
            ? 'EN PERDIDA'
            : p.stateLabel;

    lines.push(
      `• ${p.symbol} [${estado}] ${pct} | Neto: ${net >= 0 ? '+' : ''}$${net.toFixed(4)}` +
        `\n  Entrada: ${formatPrice(p.entryPrice)} | Actual: ${formatPrice(p.currentPrice)}` +
        (p.breakEvenPrice ? `\n  BE: ${formatPrice(p.breakEvenPrice)}` : '') +
        (p.tpPrice ? ` | TP: ${formatPrice(p.tpPrice)} (+$${Number(p.projectedTpNet || 0).toFixed(4)})` : '') +
        (p.slStopPrice ? ` | SL: ${formatPrice(p.slStopPrice)} ($${Number(p.projectedSlNet || 0).toFixed(4)})` : '')
    );
  }

  lines.push(`PnL neto flotante total: ${totalNet >= 0 ? '+' : ''}$${totalNet.toFixed(4)} USDT`);
  return lines.join('\n');
}

async function buildViabilityText(symbols = config.telegramWatchSymbols, interval = '15m') {
  const lines = [`Contexto de entrada (${interval}, solo informativo):`];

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
      lines.push(
        `• ${symbol}: ${ctx.statusLabel} (${ctx.score}/100) | RSI ${ctx.metrics.rsi14 ?? '—'} | ` +
          `ATR ${ctx.metrics.atrPct}% | Tend 1h: ${ctx.metrics.htfTrend} | ` +
          `SL sug.: ${ctx.suggestion.slTriggerPct}%/${ctx.suggestion.slLimitPct}%`
      );
    } catch (_) {
      // omite si un par falla
    }
  }

  return lines.join('\n');
}

async function sendFullReport(trackerItems, reason = 'Reporte periodico') {
  if (!config.hasTelegram()) return false;
  const posText = buildPositionsText(trackerItems);
  const viaText = await buildViabilityText();
  const detail = `${posText}\n\n${viaText}\n\nNota: solo informacion, no ejecuta ordenes.`;
  return notifier.enviarAlerta(reason, detail);
}

module.exports = {
  buildPositionsText,
  buildViabilityText,
  sendFullReport,
};
