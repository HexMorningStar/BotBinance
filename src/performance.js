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
        const proceeds = price * matchedQty;
        const cost = buyLot.price * matchedQty;
        const grossPnl = proceeds - cost;
        const buyFee = buyLot.commUsdtPerUnit * matchedQty;
        const sellFee = sellCommPerUnit * matchedQty;
        const fees = buyFee + sellFee;
        const netPnl = grossPnl - fees;
        const flippedByFee = grossPnl >= 0 && netPnl < 0;

        closed.push({
          symbol,
          buyTime: new Date(buyLot.time).toISOString(),
          sellTime: new Date(Number(t.time)).toISOString(),
          sellTs: Number(t.time),
          qty: Number(matchedQty.toFixed(8)),
          entryPrice: buyLot.price,
          exitPrice: price,
          costUsdt: Number(cost.toFixed(4)),
          proceedsUsdt: Number(proceeds.toFixed(4)),
          grossPnl: Number(grossPnl.toFixed(4)),
          buyFeeUsdt: Number(buyFee.toFixed(4)),
          sellFeeUsdt: Number(sellFee.toFixed(4)),
          feesUsdt: Number(fees.toFixed(4)),
          netPnl: Number(netPnl.toFixed(4)),
          netPct: cost > 0 ? Number(((netPnl / cost) * 100).toFixed(2)) : 0,
          flippedByFee,
          classification: netPnl >= 0 ? 'GANANCIA' : flippedByFee ? 'VOLTEADA POR FEE' : 'PÉRDIDA',
        });

        buyLot.remaining -= matchedQty;
        sellRemaining -= matchedQty;
        if (buyLot.remaining <= 1e-12) buyQueue.shift();
      }
    }
  }

  // Inventario abierto o polvo residual que quedo sin emparejar en FIFO
  const openInventory = buyQueue
    .filter((b) => b.remaining > 1e-12)
    .reduce((acc, b) => {
      acc.qty += b.remaining;
      acc.costUsdt += b.remaining * b.price;
      return acc;
    }, { qty: 0, costUsdt: 0 });

  const openLot = openInventory.qty > 1e-10
    ? {
        symbol,
        qty: Number(openInventory.qty.toFixed(8)),
        avgEntryPrice: openInventory.qty > 0 ? Number((openInventory.costUsdt / openInventory.qty).toFixed(4)) : 0,
        costUsdt: Number(openInventory.costUsdt.toFixed(4)),
        isDust: openInventory.costUsdt < 5,
      }
    : null;

  return { closed, feesByAsset, openLot };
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
  const openInventory = [];

  for (const sym of symbolSet) {
    try {
      const trades = await exchange.signedRequest('GET', '/api/v3/myTrades', {
        symbol: sym,
        limit: 500,
      });
      if (!Array.isArray(trades) || trades.length === 0) continue;
      const { closed, feesByAsset, openLot } = matchClosedTradesFifo(sym, trades, feeRateFallback);
      allClosed.push(...closed);
      if (openLot) openInventory.push(openLot);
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
  let totalInvestedUsdt = 0;
  let totalProceedsUsdt = 0;
  let totalGrossPnl = 0;
  let totalGrossProfit = 0;
  let totalGrossLoss = 0;
  let totalBuyFeesUsdt = 0;
  let totalSellFeesUsdt = 0;
  let totalFeesUsdt = 0;
  let grossWins = 0;
  let flippedByFeeCount = 0;
  let netWinSum = 0;
  let netLossSum = 0;
  const bySymbolMap = new Map();
  const wins = [];
  const losses = [];
  const equityCurve = [];

  for (const c of allClosed) {
    cumPnl += c.netPnl;
    totalInvestedUsdt += Number(c.costUsdt || 0);
    totalProceedsUsdt += Number(c.proceedsUsdt || c.costUsdt + c.grossPnl);
    totalGrossPnl += Number(c.grossPnl || 0);
    if (c.grossPnl >= 0) {
      totalGrossProfit += c.grossPnl;
      grossWins += 1;
    } else {
      totalGrossLoss += c.grossPnl;
    }
    totalBuyFeesUsdt += Number(c.buyFeeUsdt || 0);
    totalSellFeesUsdt += Number(c.sellFeeUsdt || 0);
    totalFeesUsdt += Number(c.feesUsdt || 0);
    if (c.flippedByFee) flippedByFeeCount += 1;

    if (cumPnl > peak) peak = cumPnl;
    const dd = peak - cumPnl;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (c.netPnl >= 0) {
      wins.push(c.netPnl);
      netWinSum += c.netPnl;
    } else {
      losses.push(c.netPnl);
      netLossSum += Math.abs(c.netPnl);
    }

    if (!bySymbolMap.has(c.symbol)) {
      bySymbolMap.set(c.symbol, {
        symbol: c.symbol,
        trades: 0,
        wins: 0,
        costUsdt: 0,
        proceedsUsdt: 0,
        grossPnl: 0,
        feesUsdt: 0,
        netPnl: 0,
      });
    }
    const bs = bySymbolMap.get(c.symbol);
    bs.trades += 1;
    if (c.netPnl >= 0) bs.wins += 1;
    bs.costUsdt += Number(c.costUsdt || 0);
    bs.proceedsUsdt += Number(c.proceedsUsdt || c.costUsdt + c.grossPnl);
    bs.grossPnl += Number(c.grossPnl || 0);
    bs.feesUsdt += Number(c.feesUsdt || 0);
    bs.netPnl += Number(c.netPnl || 0);

    equityCurve.push({
      time: Math.floor(c.sellTs / 1000),
      value: Number(cumPnl.toFixed(4)),
    });
  }

  const bySymbol = Array.from(bySymbolMap.values())
    .map((b) => ({
      ...b,
      winRatePct: b.trades > 0 ? Math.round((b.wins / b.trades) * 100) : null,
      costUsdt: Number(b.costUsdt.toFixed(4)),
      proceedsUsdt: Number(b.proceedsUsdt.toFixed(4)),
      grossPnl: Number(b.grossPnl.toFixed(4)),
      feesUsdt: Number(b.feesUsdt.toFixed(4)),
      netPnl: Number(b.netPnl.toFixed(4)),
    }))
    .sort((a, b) => b.netPnl - a.netPnl);

  const totalVolume = totalInvestedUsdt + totalProceedsUsdt;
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
    accounting: {
      totalInvestedUsdt: Number(totalInvestedUsdt.toFixed(4)),
      totalProceedsUsdt: Number(totalProceedsUsdt.toFixed(4)),
      totalGrossPnl: Number(totalGrossPnl.toFixed(4)),
      totalGrossProfit: Number(totalGrossProfit.toFixed(4)),
      totalGrossLoss: Number(totalGrossLoss.toFixed(4)),
      totalBuyFeesUsdt: Number(totalBuyFeesUsdt.toFixed(4)),
      totalSellFeesUsdt: Number(totalSellFeesUsdt.toFixed(4)),
      totalFeesUsdt: Number(totalFeesUsdt.toFixed(4)),
      totalNetPnl: Number(cumPnl.toFixed(4)),
      grossWins,
      netWins: wins.length,
      flippedByFeeCount,
      feeDragPctOfGrossProfit:
        totalGrossProfit > 0 ? Number(((totalFeesUsdt / totalGrossProfit) * 100).toFixed(1)) : null,
      effectiveFeePct:
        totalVolume > 0 ? Number(((totalFeesUsdt / totalVolume) * 100).toFixed(3)) : null,
      profitFactor:
        netLossSum > 0 ? Number((netWinSum / netLossSum).toFixed(2)) : netWinSum > 0 ? 9.99 : null,
    },
    bySymbol,
    openInventory,
    equityCurve,
    recentClosed: [...allClosed].reverse().slice(0, 100),
  };
}

module.exports = {
  matchClosedTradesFifo,
  computePerformanceReport,
};
