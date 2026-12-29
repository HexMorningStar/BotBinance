/**
 * Monitor periodico modular (extraido de server.js para escalabilidad):
 *  - Guard/mutex isMonitorRunning (evita solapamientos si una corrida tarda mas del intervalo)
 *  - Consulta de precios en 1 sola llamada batch (/api/v3/ticker/price?symbols=...)
 *  - Evaluacion de resultados posteriores (+4h / +24h) de alertas previas
 *  - Alertas personalizadas de precio
 *  - Watchdog de User Data Stream + reconciliacion REST
 *  - Aviso persistente de Break-even (no se repite tras reinicios de PM2)
 *  - Alertas Favorable con confirmacion de 2 lecturas seguidas + histeresis + referencia BTC en altcoins
 *  - Alertas de condicion de mercado: anomalia de volumen (>=2.5x), caida brusca (<=-1.5%), toque S/R (<=0.4%)
 *  - Reporte periodico
 */
const config = require('./config');
const exchange = require('./exchange');
const alerts = require('./alerts');
const notifier = require('./notifier');
const telegramReporter = require('./telegram-reporter');
const analytics = require('./analytics');

const MONITOR_INTERVAL_MS = 2 * 60 * 1000;

let isMonitorRunning = false;
let timer = null;
let lastTelegramReportMs = 0;

function startMonitor({ getTrackerItems, stream, broadcastEvent }) {
  if (timer) return;

  timer = setInterval(async () => {
    if (isMonitorRunning) return;
    isMonitorRunning = true;

    try {
      // 1. Obtener precios actuales en 1 sola llamada batch
      const activeAlerts = alerts.listPriceAlerts().filter((a) => a.active);
      const symbolsToFetch = [
        ...new Set([
          ...config.telegramWatchSymbols,
          ...activeAlerts.map((a) => a.symbol),
          'BTCUSDT',
        ]),
      ];
      const priceMap = await exchange.getTickerPricesBatch(symbolsToFetch);

      // 2. Evaluar resultados posteriores (+4h / +24h) de alertas previas
      alerts.evaluatePendingOutcomes(priceMap);

      // 3. Evaluar alertas personalizadas de precio
      const triggered = alerts.evaluatePriceAlerts(priceMap);
      for (const a of triggered) {
        const dirTxt = a.direction === 'above' ? 'superó' : 'bajó de';
        if (broadcastEvent) {
          broadcastEvent('log', {
            level: 'ok',
            message: `Alerta de precio: ${a.symbol} ${dirTxt} ${a.targetPrice} (actual ${a.triggeredPrice})`,
          });
        }
        if (config.hasTelegram()) {
          await notifier.enviarAlerta(
            `🔔 Alerta de precio: ${a.symbol}`,
            `${a.symbol} ${dirTxt} tu nivel objetivo.\n🎯 Objetivo: <code>${a.targetPrice}</code>\n⏱ Actual: <code>${a.triggeredPrice}</code>` +
              (a.note ? `\n📝 ${notifier.escapeHtml(a.note)}` : ''),
            { rawHtml: true, category: 'price', symbol: a.symbol }
          );
        }
      }

      if (!config.hasTelegram()) return;

      // 3b. Watchdog del User Data Stream (>5 min caido -> alerta critica Telegram) + reconciliacion REST + auditoria SL Futuros
      const health = stream.getHealth();
      if (config.hasCredentials()) {
        stream.reconcileFromRest().catch(() => {});
      }
      if (config.hasFuturesCredentials() && !config.futuresDryRun) {
        try {
          const futExec = require('./futures-executor');
          futExec.auditOpenPositionsSafety().catch(() => {});
        } catch (_) {}
      }
      if (health.downForSec >= 300 && !stream.downAlertSent) {
        stream.downAlertSent = true;
        await notifier.enviarAlerta(
          '⚠️ User Data Stream caído',
          `Lleva ${Math.round(health.downForSec / 60)} min desconectado. Reintentando automáticamente.`,
          { category: 'stream', priority: 'critical' }
        );
      }

      // 4. Aviso unico persistente en SQLite cuando una posicion abierta ya cubre comisiones y va ganando
      const trackerItems = typeof getTrackerItems === 'function' ? getTrackerItems() : [];
      for (const it of trackerItems || []) {
        if (it.kind !== 'POSITION') continue;
        const key = String(it.orderListId || it.symbol);
        if (it.stateLabel === 'EN_GANANCIA' && !alerts.hasBreakEvenNotified(key)) {
          alerts.markBreakEvenNotified(key);
          const netUsd = Number(it.unrealizedPnlNet || 0);
          const netPct = it.pnlPct !== null && it.pnlPct !== undefined
            ? `${Number(it.pnlPct) >= 0 ? '+' : ''}${Number(it.pnlPct).toFixed(2)}%`
            : '';
          await notifier.enviarAlerta(
            `🟢 ${it.symbol} ya va en ganancia`,
            `Tu compra ya cubrió las comisiones de Binance y ahora va ganando.\n` +
              `💰 Ganancia actual: <b>${netUsd >= 0 ? '+' : ''}$${netUsd.toFixed(4)}</b>${netPct ? ` (${netPct})` : ''}\n` +
              `🔹 Compraste a: <code>${it.entryPrice}</code> → Ahora: <code>${it.currentPrice}</code>\n` +
              `⚖️ Empate (sin perder): <code>${it.breakEvenPrice}</code>\n` +
              `🛡 <b>Qué puedes hacer:</b> entrar al Tracker y pulsar <b>"SL a BE"</b> para proteger tu dinero y evitar perder si el precio se regresa.`,
            { rawHtml: true, category: 'breakeven', symbol: it.symbol }
          );
        }
      }

      // Referencia BTC para etiquetar alertas de altcoins
      let btcWarning = '';
      let btcTrendLine = '';
      try {
        const btc1h = await exchange.getKlines('BTCUSDT', '1h', 60);
        if (Array.isArray(btc1h) && btc1h.length >= 50) {
          const t1h = analytics.inferTrend(btc1h.slice(0, -1));
          const cNow = btc1h[btc1h.length - 1].close;
          const cPrev = btc1h[Math.max(0, btc1h.length - 5)].close;
          const chg4h = cPrev > 0 ? Number((((cNow - cPrev) / cPrev) * 100).toFixed(2)) : 0;
          btcTrendLine = `\n🧭 BTC 1h: <b>${t1h.label}</b> (${chg4h >= 0 ? '+' : ''}${chg4h}% 4h)`;
          if (t1h.label === 'Bajista' || chg4h <= -1.2) {
            btcWarning = `\n⚠️ <i>Ojo: BTC está débil/bajista; suele arrastrar a las altcoins.</i>`;
          }
        }
      } catch (_) {}

      // 5. Alertas por EVENTO segun el modo configurado (off | selectivo | alta)
      const tgCfg = alerts.getTelegramSettings();
      if (!tgCfg.enabled || tgCfg.mode === 'off') {
        return;
      }

      const isHighMode = tgCfg.mode === 'alta';
      const volThreshold = isHighMode ? 2.5 : 3.5;

      for (const sym of config.telegramWatchSymbols) {
        try {
          const ctx = await telegramReporter.analyzeSymbolFull(sym, '15m');
          if (!ctx.available) continue;

          // 5a. Contexto favorable con doble confirmacion e histeresis (cooldown REAL en SQLite)
          const hyst = alerts.evaluateFavorableHysteresis({
            symbol: sym,
            score: ctx.score,
            statusTone: ctx.statusTone,
            minScore: tgCfg.minScore,
            cooldownMin: tgCfg.cooldownMin,
          });
          if (hyst.shouldAlert) {
            alerts.recordContextAlert({
              symbol: sym,
              score: ctx.score,
              price: ctx.lastPrice,
              interval: '15m',
            });
            const btcExtra = sym !== 'BTCUSDT' ? `${btcTrendLine}${btcWarning}` : '';
            const titleTag = isHighMode ? 'Contexto favorable' : '⭐ Oportunidad destacada';
            await notifier.enviarAlerta(
              `🟢 ${titleTag}: ${sym} (${ctx.score}/100)`,
              `${telegramReporter.formatContextBlock(ctx)}${btcExtra}\n\n🕯 <i>Confirmado en 2 lecturas sobre vela cerrada · solo informativo.</i>`,
              { rawHtml: true, category: 'favorable', symbol: sym }
            );
          } else if (isHighMode && ctx.statusTone === 'warn') {
            const cdKey = `vol_${sym}`;
            if (alerts.canSendEventAlert(cdKey, tgCfg.cooldownMin)) {
              alerts.markEventAlertSent(cdKey);
              await notifier.enviarAlerta(
                `🟡 Alta volatilidad: ${sym}`,
                `${telegramReporter.formatContextBlock(ctx)}\n\n⚠️ <i>Revisa tu Stop Loss antes de operar.</i>`,
                { rawHtml: true, category: 'volatility', symbol: sym }
              );
            }
          }

          // 5b. Anomalia de volumen (>=2.5x en alta vigilancia, >=3.5x extremo en selectivo)
          if (tgCfg.volSpikeAlerts && ctx.metrics && ctx.metrics.relVol >= volThreshold) {
            const cdKey = `volspike_${sym}`;
            if (alerts.canSendEventAlert(cdKey, Math.max(90, tgCfg.cooldownMin))) {
              alerts.markEventAlertSent(cdKey);
              await notifier.enviarAlerta(
                `📊 Pico de volumen: ${sym} (${ctx.metrics.relVol}×)`,
                `Volumen inusual detectado en vela cerrada de 15m.\n⏱ Precio: <code>${ctx.lastPrice}</code>\n📏 Rango 50v: <code>${ctx.metrics.rangePosPct}%</code>`,
                { rawHtml: true, category: 'volume_spike', symbol: sym }
              );
            }
          }

          // 5c. Toque cercano de Soporte/Resistencia automatico (SOLO en modo 'alta' o si srAlerts activo)
          if (tgCfg.srAlerts && ctx.metrics) {
            const sd = ctx.metrics.supportDistPct;
            const rd = ctx.metrics.resistanceDistPct;
            if (sd !== null && sd <= 0.4 && ctx.metrics.support) {
              const cdKey = `sup_${sym}`;
              if (alerts.canSendEventAlert(cdKey, Math.max(120, tgCfg.cooldownMin))) {
                alerts.markEventAlertSent(cdKey);
                await notifier.enviarAlerta(
                  `🧱 ${sym} cerca de soporte (${ctx.metrics.support})`,
                  `Distancia: <code>-${sd}%</code> · Precio actual: <code>${ctx.lastPrice}</code>\nÚtil para vigilar reacción (rebote o ruptura).`,
                  { rawHtml: true, category: 'sr_support', symbol: sym }
                );
              }
            } else if (rd !== null && rd <= 0.4 && ctx.metrics.resistance) {
              const cdKey = `res_${sym}`;
              if (alerts.canSendEventAlert(cdKey, Math.max(120, tgCfg.cooldownMin))) {
                alerts.markEventAlertSent(cdKey);
                await notifier.enviarAlerta(
                  `🚧 ${sym} cerca de resistencia (${ctx.metrics.resistance})`,
                  `Distancia: <code>+${rd}%</code> · Precio actual: <code>${ctx.lastPrice}</code>\nPosible freno o toma de ganancias.`,
                  { rawHtml: true, category: 'sr_resistance', symbol: sym }
                );
              }
            }
          }
        } catch (_) {}
      }

      // 6. Reporte periodico de viabilidad y estado (solo si periodicReports activo)
      if (tgCfg.periodicReports) {
        const reportEveryMs = config.telegramReportMin * 60 * 1000;
        if (Date.now() - lastTelegramReportMs >= reportEveryMs) {
          lastTelegramReportMs = Date.now();
          await telegramReporter.sendFullReport(trackerItems, 'Reporte periódico');
        }
      }
    } catch (_) {
      // no interrumpir servidor
    } finally {
      isMonitorRunning = false;
    }
  }, MONITOR_INTERVAL_MS);
}

function stopMonitor() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  startMonitor,
  stopMonitor,
  MONITOR_INTERVAL_MS,
};
