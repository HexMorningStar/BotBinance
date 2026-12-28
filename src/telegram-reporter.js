/**
 * Formateador de reportes para Telegram con formato HTML, colores semanticos y emojis:
 *  - Estado de posiciones abiertas (entrada, actual, %, PnL neto, TP/SL aprox.)
 *  - Viabilidad / Contexto de entrada (vela cerrada, confluencia 3TF, S/R, Order Book, SL sugerido)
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

function trendIcon(label) {
  if (label === 'Alcista') return '📈';
  if (label === 'Bajista') return '📉';
  return '➡️';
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
        `🔹 Compraste a: <code>${formatPrice(p.entryPrice)}</code>\n` +
        `⏱ Precio ahora: <code>${formatPrice(p.currentPrice)}</code>` +
        (p.breakEvenPrice ? `\n⚖️ Empate (sin perder): <code>${formatPrice(p.breakEvenPrice)}</code>` : '') +
        (p.tpPrice ? `\n🎯 Meta (TP): <code>${formatPrice(p.tpPrice)}</code> (<b>+$${Number(p.projectedTpNet || 0).toFixed(4)}</b>)` : '') +
        (p.slStopPrice ? `\n🛡️ Protección (SL): <code>${formatPrice(p.slStopPrice)}</code> (<b>$${Number(p.projectedSlNet || 0).toFixed(4)}</b>)` : '')
    );
  }

  const totalEmoji = totalNet >= 0 ? '💚' : '💔';
  lines.push(`\n${totalEmoji} <b>PnL neto flotante total:</b> <code>${totalNet >= 0 ? '+' : ''}$${totalNet.toFixed(4)} USDT</code>`);
  return lines.join('\n');
}

async function analyzeSymbolFull(symbol, interval = '15m') {
  const pair = String(symbol).trim().toUpperCase();
  const [candles, htf1, htf2, orderBook] = await Promise.all([
    exchange.getKlines(pair, interval, 140),
    exchange.getKlines(pair, '1h', 100).catch(() => null),
    exchange.getKlines(pair, '4h', 100).catch(() => null),
    exchange.getOrderBookSnapshot(pair, 20),
  ]);
  return analytics.analyzeEntryContext({
    symbol: pair,
    interval,
    candles,
    htfInterval: '1h',
    htfCandles: htf1 || candles,
    htf2Interval: '4h',
    htf2Candles: htf2 || candles,
    orderBook,
  });
}

function formatContextBlock(ctx) {
  let toneEmoji = '⚪';
  if (ctx.statusTone === 'ok') toneEmoji = '🟢';
  else if (ctx.statusTone === 'warn') toneEmoji = '🟡';
  else if (ctx.statusTone === 'err') toneEmoji = '🔴';

  const m = ctx.metrics;
  const pros = (ctx.pros || []).slice(0, 3).map((p) => p.label).join(', ');
  const cons = (ctx.cons || []).slice(0, 2).map((c) => c.label).join(', ');
  const srLine =
    m.support || m.resistance
      ? `\n   🧱 Piso cercano: <code>${m.support ? `${formatPrice(m.support)} (-${m.supportDistPct}%)` : '—'}</code> · 🚧 Techo: <code>${m.resistance ? `${formatPrice(m.resistance)} (+${m.resistanceDistPct}%)` : '—'}</code>`
      : '';
  const obLine =
    m.spreadPct !== null
      ? `\n   📖 Compradores en el libro: <code>${m.buyPressurePct}%</code>`
      : '';
  const qw = ctx.suggestion && ctx.suggestion.quickWin;
  const qwLine = qw
    ? `\n   ⚡ <b>Pequeñas victorias (equilibrado):</b> Meta <code>+${qw.tpPct}%</code> · Protección <code>-${qw.slTriggerPct}% / -${qw.slLimitPct}%</code>`
    : '';

  return (
    `${toneEmoji} <b>${ctx.symbol}</b> — <b>${notifier.escapeHtml(ctx.statusLabel)}</b> (<code>${ctx.score}/100</code>)\n` +
    (pros ? `   ✅ <b>A favor:</b> ${notifier.escapeHtml(pros)}\n` : '') +
    (cons ? `   ⚠️ <b>Qué cuidar:</b> ${notifier.escapeHtml(cons)}\n` : '') +
    `   🧭 Tendencia: ${trendIcon(m.curTrend)} ${ctx.interval} · ${trendIcon(m.htfTrend)} 1h · ${trendIcon(m.htf2Trend)} 4h (${m.confluenceLabel})\n` +
    `   📏 Fuerza (RSI): <code>${m.rsi14 ?? '—'}</code> · Movimiento (ATR): <code>${m.atrPct}%</code>` +
    srLine +
    obLine +
    `\n   💡 <b>Opción normal:</b> Meta <code>+${ctx.suggestion.tpPct}%</code> · Protección <code>-${ctx.suggestion.slTriggerPct}% / -${ctx.suggestion.slLimitPct}%</code>` +
    qwLine
  );
}

async function buildViabilityText(symbols = config.telegramWatchSymbols, interval = '15m') {
  const lines = [`📊 <b>Contexto de entrada (${interval} · vela cerrada)</b>`];
  for (const raw of symbols) {
    try {
      const ctx = await analyzeSymbolFull(raw, interval);
      if (ctx.available) lines.push(`\n${formatContextBlock(ctx)}`);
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
    `🕯 <i>Evaluado en vela cerrada · solo informativo, tú decides cada entrada.</i>`;
  return notifier.enviarAlerta(`📬 ${reason}`, detail, { rawHtml: true });
}

module.exports = {
  buildPositionsText,
  buildViabilityText,
  analyzeSymbolFull,
  formatContextBlock,
  sendFullReport,
};
