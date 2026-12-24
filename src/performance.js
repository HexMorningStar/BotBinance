/**
 * Calculo real de rendimiento usando /api/v3/myTrades (emparejamiento FIFO).
 * Devuelve: operaciones cerradas, PnL neto real, Win Rate, ganancia/perdida media,
 * comisiones reales pagadas por activo, drawdown maximo y curva de equity.
 */
const config = require('./config');
const exchange = require('./exchange');
const logger = require('./logger');

function matchClosedTradesFifo(symbol, trades, feeRateFallback = 0.001) {
  // Deduplicar trades por id para garantizar idempotencia
  const seenIds = new Set();
  const unique = [];
  for (const t of trades || []) {
    const key = t.id !== undefined ? String(t.id) : `${t.orderId}-${t.time}-${t.qty}`;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    unique.push(t);
  }
  const sorted = unique.sort((a, b) => Number(a.time) - Number(b.time));
  const buyQueue = [];
  const closed = [];
  const feesByAsset = {};

  for (const t of sorted) {
    const qty = Number(t.qty || 0);
    const price = Number(t.price || 0);
    const quoteQty = Number(t.quoteQty || qty * price);
    const comm = Number(t.commission || 0);
    const commAsset = String(t.commissionAsset || '').toUpperCase();

    if (comm > 0 && commAsset) {
      feesByAsset[commAsset] = (feesByAsset[commAsset] || 0) + comm;
    }

    // Estimacion del valor en USDT de la comision para el PnL neto
    let commUsdt = 0;
    if (comm > 0) {
      if (commAsset === 'USDT') commUsdt = comm;
      else if (symbol.startsWith(commAsset)) commUsdt = comm * price;
      else commUsdt = quoteQty * feeRateFallback;
    }

    if (t.isBuyer) {
      buyQueue.push({
        time: Number(t.time),
        qty,
        remaining: qty,
        price,
        commUsdtPerUnit: qty > 0 ? commUsdt / qty : 0,
      });
    } else {
      let sellRemaining = qty;
      const sellCommPerUnit = qty > 0 ? commUsdt / qty : 0;

      while (sellRemaining > 1e-12 && buyQueue.length > 0) {
        const buyLot = buyQueue[0];
        const matchedQty = Math.min(sellRemaining, buyLot.remaining);
        const grossPnl = (price - buyLot.price) * matchedQty;
        const fees = (buyLot.commUsdtPerUnit + sellCommPerUnit) * matchedQty;
        const netPnl = grossPnl - fees;
        const cost = buyLot.price * matchedQty;

        closed.push({
          symbol,
          buyTime: new Date(buyLot.time).toISOString(),
          sellTime: new Date(Number(t.time)).toISOString(),
          sellTs: Number(t.time),
          qty: Number(matchedQty.toFixed(8)),
          entryPrice: buyLot.price,
          exitPrice: price,
          costUsdt: Number(cost.toFixed(4)),
          grossPnl: Number(grossPnl.toFixed(4)),
          feesUsdt: Number(fees.toFixed(4)),
          netPnl: Number(netPnl.toFixed(4)),
          netPct: cost > 0 ? Number(((netPnl / cost) * 100).toFixed(2)) : 0,
        });

        buyLot.remaining -= matchedQty;
        sellRemaining -= matchedQty;
        if (buyLot.remaining <= 1e-12) buyQueue.shift();
      }
    }
  }

  return { closed, feesByAsset };
}

async function computePerformanceReport() {
  if (!config.hasCredentials()) {
    return {
      available: false,
      message: 'Configura tus claves API para calcular el rendimiento real.',
    };
  }

  // Reunir simbolos operados desde bitacora.csv + vigilados
  const csvRows = logger.leerUltimasFilas(1000);
  const symbolSet = new Set(config.telegramWatchSymbols);
  for (const r of csvRows) {
    const st = String(r.estado || '').toUpperCase();
    const nota = String(r.nota || '').toUpperCase();
    if (st === 'SIMULACION' || nota.includes('DRY_RUN') || nota.includes('(TESTNET)')) continue;
    if (r.par && /^[A-Z0-9]{5,20}$/.test(String(r.par).trim().toUpperCase())) {
      symbolSet.add(String(r.par).trim().toUpperCase());
    }
  }

  const feeRateFallback = Number(config.estimatedFeePct || 0.1) / 100;
  const allClosed = [];
  const totalFeesByAsset = {};

  for (const sym of symbolSet) {
    try {
      const trades = await exchange.signedRequest('GET', '/api/v3/myTrades', {
        symbol: sym,
        limit: 500,
      });
      if (!Array.isArray(trades) || trades.length === 0) continue;
      const { closed, feesByAsset } = matchClosedTradesFifo(sym, trades, feeRateFallback);
      allClosed.push(...closed);
      for (const [asset, amt] of Object.entries(feesByAsset)) {
        totalFeesByAsset[asset] = Number(((totalFeesByAsset[asset] || 0) + amt).toFixed(8));
      }
    } catch (_) {
      // ignora par sin trades o error puntual
    }
  }

  allClosed.sort((a, b) => a.sellTs - b.sellTs);

  let cumPnl = 0;
  let peak = 0;
  let maxDrawdown = 0;
  const wins = [];
  const losses = [];
  const equityCurve = [];

  for (const c of allClosed) {
    cumPnl += c.netPnl;
    if (cumPnl > peak) peak = cumPnl;
    const dd = peak - cumPnl;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (c.netPnl >= 0) wins.push(c.netPnl);
    else losses.push(c.netPnl);

    equityCurve.push({
      time: Math.floor(c.sellTs / 1000),
      value: Number(cumPnl.toFixed(4)),
    });
  }

  const totalClosed = allClosed.length;
  const winRatePct = totalClosed > 0 ? Math.round((wins.length / totalClosed) * 100) : null;
  const avgWin = wins.length > 0 ? Number((wins.reduce((a, b) => a + b, 0) / wins.length).toFixed(4)) : 0;
  const avgLoss = losses.length > 0 ? Number((losses.reduce((a, b) => a + b, 0) / losses.length).toFixed(4)) : 0;

  return {
    available: true,
    totalClosed,
    wins: wins.length,
    losses: losses.length,
    winRatePct,
    totalNetPnl: Number(cumPnl.toFixed(4)),
    avgWin,
    avgLoss,
    maxDrawdown: Number(maxDrawdown.toFixed(4)),
    feesByAsset: totalFeesByAsset,
    equityCurve,
    recentClosed: [...allClosed].reverse().slice(0, 50),
  };
}

module.exports = {
  matchClosedTradesFifo,
  computePerformanceReport,
};
