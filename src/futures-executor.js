/**
 * Ejecutor manual seguro para Binance USDS-M Futures (aislado de Spot).
 * Invariantes obligatorios:
 *  - Siempre ISOLATED (nunca CROSSED)
 *  - Tope duro de apalancamiento (FUTURES_MAX_LEVERAGE, default 3x)
 *  - FUTURES_DRY_RUN=true y FUTURES_USE_TESTNET=true por defecto
 *  - Proteccion TP/SL con workingType=MARK_PRICE y closePosition=true (evita posiciones fantasma al reves)
 *  - Calculo previo exacto de precio de liquidacion estimado, funding, comisiones y R:R
 */
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');
const fx = require('./futures-exchange');
const notifier = require('./notifier');
const spotExecutor = require('./executor');

let inFlight = false;

function estimateLiquidationPrice(entryPrice, leverage, side, mmr = 0.004) {
  const e = Number(entryPrice);
  const lev = Math.max(1, Number(leverage));
  if (!Number.isFinite(e) || e <= 0) return 0;
  if (side === 'LONG') {
    const liq = e * (1 - 1 / lev + mmr);
    return Math.max(0, liq);
  }
  return e * (1 + 1 / lev - mmr);
}

async function previewFuturesOrder({
  symbol = 'BTCUSDT',
  side = 'LONG',
  marginUsdt = 50,
  leverage = 2,
  tpPct = 1.5,
  slPct = 1.0,
  orderType = 'MARKET',
  entryTag = '',
}) {
  const pair = String(symbol || 'BTCUSDT').trim().toUpperCase();
  const dir = String(side || 'LONG').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
  const mode = String(orderType || 'MARKET').toUpperCase() === 'LIMIT' ? 'LIMIT' : 'MARKET';
  const margin = Number(marginUsdt);
  const lev = Math.floor(Number(leverage));
  const tp = Number(tpPct);
  const sl = Number(slPct);
  const cleanTag = String(entryTag || '').replace(/[\r\n,]+/g, ' ').trim().slice(0, 50);

  if (!Number.isFinite(margin) || margin <= 0) throw new Error('El margen debe ser mayor a 0 USDT.');
  if (!Number.isFinite(lev) || lev < 1 || lev > config.futuresMaxLeverage) {
    throw new Error(`Apalancamiento fuera del tope seguro (1× – ${config.futuresMaxLeverage}×).`);
  }
  if (!Number.isFinite(tp) || tp < 0.2) throw new Error('TP% debe ser al menos 0.2%.');
  if (!Number.isFinite(sl) || sl < 0.2) throw new Error('SL% debe ser al menos 0.2%.');

  const [filters, premium, lastPrice, book] = await Promise.all([
    fx.getContractFilters(pair),
    fx.getPremiumIndex(pair),
    fx.getLastPrice(pair),
    fx.getOrderBookSnapshot(pair, 5).catch(() => null),
  ]);

  const rawRef = lastPrice > 0 ? lastPrice : premium.markPrice;
  const isLong = dir === 'LONG';
  // Si es LIMIT post-only (GTX), coloca 0.02% mejor que el precio actual para asegurar maker
  const entryRef = mode === 'LIMIT'
    ? Number(fx.formatByStep(isLong ? rawRef * 0.9998 : rawRef * 1.0002, filters.tickSize))
    : rawRef;
  const rawNotional = margin * lev;
  const rawQty = rawNotional / entryRef;
  const qty = fx.floorToStep(rawQty, filters.stepSize);
  const qtyStr = fx.formatByStep(qty, filters.stepSize);
  const actualNotional = qty * entryRef;

  const tpPriceRaw = isLong ? entryRef * (1 + tp / 100) : entryRef * (1 - tp / 100);
  const slPriceRaw = isLong ? entryRef * (1 - sl / 100) : entryRef * (1 + sl / 100);
  const tpPriceStr = fx.formatByStep(tpPriceRaw, filters.tickSize);
  const slPriceStr = fx.formatByStep(slPriceRaw, filters.tickSize);
  const tpPrice = Number(tpPriceStr);
  const slPrice = Number(slPriceStr);

  const liqRaw = estimateLiquidationPrice(entryRef, lev, dir, 0.004);
  const liqPrice = Number(fx.formatByStep(liqRaw, filters.tickSize));
  const liqDistPct = entryRef > 0 ? Number((Math.abs(entryRef - liqPrice) / entryRef * 100).toFixed(2)) : 0;

  const entryFeeRate = mode === 'LIMIT' ? config.futuresEstMakerFeePct / 100 : config.futuresEstTakerFeePct / 100;
  const exitFeeRate = config.futuresEstTakerFeePct / 100;
  const estFeesUsdt = actualNotional * (entryFeeRate + exitFeeRate);
  const grossTpUsdt = Math.abs(tpPrice - entryRef) * qty;
  const grossSlUsdt = Math.abs(entryRef - slPrice) * qty;
  const netTpUsdt = grossTpUsdt - estFeesUsdt;
  const netSlUsdt = -(grossSlUsdt + estFeesUsdt);
  const riskReward = Math.abs(netSlUsdt) > 0 ? Number((netTpUsdt / Math.abs(netSlUsdt)).toFixed(2)) : null;

  const markDiffPct = premium.markPrice > 0
    ? Number(((Math.abs(entryRef - premium.markPrice) / premium.markPrice) * 100).toFixed(3))
    : 0;
  const basisPct = premium.indexPrice > 0
    ? Number((((premium.markPrice - premium.indexPrice) / premium.indexPrice) * 100).toFixed(4))
    : 0;
  const spreadPct = book ? Number(book.spreadPct || 0) : 0;

  const fundingCost8hUsdt = Number((actualNotional * premium.lastFundingRate * (isLong ? 1 : -1)).toFixed(4));

  const warnings = [];
  if (margin > config.futuresMaxMarginUsdt) {
    warnings.push(`Margen ($${margin}) supera tu tope seguro FUTURES_MAX_MARGIN_USDT ($${config.futuresMaxMarginUsdt}).`);
  }
  if (actualNotional < filters.minNotional) {
    warnings.push(`Notional ($${actualNotional.toFixed(2)}) menor al mínimo del contrato ($${filters.minNotional}). Sube margen o elige ETHUSDT/SOLUSDT.`);
  }
  if (qty < filters.minQty || qty <= 0) {
    warnings.push(`Cantidad calculada (${qtyStr}) menor al mínimo (${filters.minQty}).`);
  }
  if (sl >= liqDistPct * 0.7) {
    warnings.push(`Tu SL (${sl}%) está demasiado cerca del precio estimado de liquidación (${liqDistPct}%).`);
  }
  if (riskReward !== null && riskReward < 1.2) {
    warnings.push(`Relación R:R neta baja (1:${riskReward}). Busca idealmente ≥ 1:1.3.`);
  }
  if (Math.abs(premium.lastFundingPct) >= 0.08) {
    warnings.push(`⚠️ Funding EXTREMO (${premium.lastFundingPct}% cada 8h): alto costo de mantenimiento.`);
  } else if (Math.abs(premium.lastFundingPct) >= 0.05) {
    warnings.push(`Funding rate elevado (${premium.lastFundingPct}% cada 8h).`);
  }
  if (spreadPct >= 0.08) {
    warnings.push(`Spread amplio (${spreadPct}%): baja liquidez momentánea.`);
  } else if (tp <= 1.2 && spreadPct >= 0.04) {
    warnings.push(`Scalping: spread (${spreadPct}%) elevado para un TP corto (${tp}%).`);
  }
  if (tp < 0.7) {
    warnings.push(`TP muy corto (${tp}%): comisiones + slippage pueden comerse >15% de la ganancia.`);
  }
  if (markDiffPct >= 0.25) {
    warnings.push(`Diferencia alta entre Mark Price y Last Price (${markDiffPct}%).`);
  }

  if (isLong) {
    if (tpPrice <= entryRef) warnings.push('TP inválido para LONG (debe ser mayor a la entrada).');
    if (slPrice >= entryRef) warnings.push('SL inválido para LONG (debe ser menor a la entrada).');
    if (slPrice <= liqPrice) warnings.push('Tu SL está por debajo de la liquidación estimada: te liquidaría antes de activarse el SL.');
  } else {
    if (tpPrice >= entryRef) warnings.push('TP inválido para SHORT (debe ser menor a la entrada).');
    if (slPrice <= entryRef) warnings.push('SL inválido para SHORT (debe ser mayor a la entrada).');
    if (slPrice >= liqPrice) warnings.push('Tu SL está por arriba de la liquidación estimada: te liquidaría antes de activarse el SL.');
  }

  const priceGeometryOk = isLong
    ? tpPrice > entryRef && slPrice < entryRef && slPrice > liqPrice
    : tpPrice < entryRef && slPrice > entryRef && slPrice < liqPrice;

  return {
    symbol: pair,
    side: dir,
    marginMode: 'ISOLATED',
    leverage: lev,
    marginUsdt: Number(margin.toFixed(2)),
    notionalUsdt: Number(actualNotional.toFixed(2)),
    minNotional: filters.minNotional,
    stepSize: filters.stepSize,
    tickSize: filters.tickSize,
    quantity: qtyStr,
    entryPrice: entryRef,
    markPrice: premium.markPrice,
    indexPrice: premium.indexPrice,
    basisPct,
    spreadPct,
    markDiffPct,
    orderType: mode,
    entryTag: cleanTag,
    tpPrice: tpPriceStr,
    slPrice: slPriceStr,
    liquidationPrice: liqPrice,
    liqDistPct,
    fundingRatePct: premium.lastFundingPct,
    nextFundingTime: premium.nextFundingTime,
    fundingCost8hUsdt,
    estimatedFeesUsdt: Number(estFeesUsdt.toFixed(4)),
    netTpUsdt: Number(netTpUsdt.toFixed(4)),
    netSlUsdt: Number(netSlUsdt.toFixed(4)),
    riskReward,
    dryRun: config.futuresDryRun,
    useTestnet: config.futuresUseTestnet,
    warnings,
    canExecute:
      priceGeometryOk &&
      actualNotional >= filters.minNotional &&
      qty >= filters.minQty &&
      margin <= config.futuresMaxMarginUsdt,
  };
}

async function executeFuturesOrder(params) {
  if (spotExecutor.isKillSwitchActive()) {
    throw new Error('Kill Switch ACTIVO: las nuevas entradas en Spot y Futuros están pausadas manualmente.');
  }
  if (inFlight) throw new Error('Ya hay una operación de Futuros en curso.');
  inFlight = true;
  try {
    const pv = await previewFuturesOrder(params);
    const env = pv.useTestnet ? 'TESTNET' : 'PRODUCCION';

    if (!pv.canExecute) {
      throw new Error(pv.warnings.join(' ') || 'La orden no cumple los filtros de seguridad de Futuros.');
    }

    if (pv.dryRun) {
      db.recordFuturesEvent({
        symbol: pv.symbol,
        side: pv.side,
        leverage: pv.leverage,
        marginUsdt: pv.marginUsdt,
        notionalUsdt: pv.notionalUsdt,
        qty: pv.quantity,
        entryPrice: pv.entryPrice,
        tpPrice: Number(pv.tpPrice),
        slPrice: Number(pv.slPrice),
        liqPrice: pv.liquidationPrice,
        status: 'SIMULACION',
        env,
        entryTag: pv.entryTag,
        orderType: pv.orderType,
        nota: `DRY_RUN (${env}) | ${pv.orderType} ISOLATED ${pv.leverage}x | liq=${pv.liquidationPrice}${pv.entryTag ? ` | tag=${pv.entryTag}` : ''}`,
      });
      return { simulated: true, preview: pv };
    }

    // Freno por racha de 2 SL seguidos en el dia UTC (anti revenge-trading) + tope diario anti-sobreoperar
    const todayUtc = new Date().toISOString().slice(0, 10);
    const recentToday = db.getFuturesEvents(50).filter((r) => String(r.ts).slice(0, 10) === todayUtc && r.status !== 'SIMULACION');
    const slStreak = recentToday.slice(0, 2).filter((r) => String(r.close_reason || '').toUpperCase().includes('SL')).length;
    if (slStreak >= 2) {
      throw new Error('Freno diario activo: 2 Stop Loss seguidos hoy (UTC). Descansa y retoma mañana.');
    }
    const maxTradesDay = Math.max(1, Number(process.env.FUTURES_MAX_TRADES_DAY || 8));
    if (recentToday.length >= maxTradesDay) {
      throw new Error(`Tope diario anti-sobreoperar alcanzado (${recentToday.length}/${maxTradesDay} operaciones reales hoy UTC).`);
    }

    if (!config.hasFuturesCredentials()) {
      throw new Error('Faltan FUTURES_API_KEY y FUTURES_API_SECRET en config.env.');
    }

    // 1. Validar saldo disponible y limite de perdida diaria real
    const [acct, dualMode, income] = await Promise.all([
      fx.getAccountOverview(),
      fx.getPositionModeDual().catch(() => false),
      fx.getIncomeHistory(50).catch(() => []),
    ]);
    if (acct.availableBalance < pv.marginUsdt) {
      throw new Error(
        `Margen disponible insuficiente en Futuros ($${acct.availableBalance.toFixed(2)} < $${pv.marginUsdt.toFixed(2)}).`
      );
    }
    const utcDay = new Date().toISOString().slice(0, 10);
    const dayPnl = (Array.isArray(income) ? income : [])
      .filter((r) => new Date(Number(r.time || 0)).toISOString().slice(0, 10) === utcDay)
      .reduce((s, r) => s + Number(r.income || 0), 0);
    if (dayPnl <= -Math.abs(config.futuresMaxDailyLossUsdt)) {
      throw new Error(
        `Freno diario de pérdida en Futuros alcanzado (${dayPnl.toFixed(2)} USDT <= -$${config.futuresMaxDailyLossUsdt}). Espera al reinicio UTC.`
      );
    }

    // 2. Forzar ISOLATED y tope de apalancamiento
    await fx.setMarginTypeIsolated(pv.symbol);
    await fx.setLeverage(pv.symbol, pv.leverage);

    const openSide = pv.side === 'LONG' ? 'BUY' : 'SELL';
    const closeSide = pv.side === 'LONG' ? 'SELL' : 'BUY';
    const posSideParam = dualMode ? { positionSide: pv.side } : {};
    const entryCid = `fut-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

    // 3. Enviar entrada MARKET o LIMIT post-only (GTX) con clientOrderId idempotente
    const entryParams = {
      symbol: pv.symbol,
      side: openSide,
      type: pv.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
      quantity: pv.quantity,
      newClientOrderId: entryCid,
      ...posSideParam,
    };
    if (pv.orderType === 'LIMIT') {
      entryParams.price = String(pv.entryPrice);
      entryParams.timeInForce = 'GTX';
    }
    const entryOrder = await fx.placeOrder(entryParams);

    // 4. Colocar TP y SL protegidos con MARK_PRICE y closePosition=true (evita posiciones fantasma)
    let tpOrder = null;
    let slOrder = null;
    try {
      [tpOrder, slOrder] = await Promise.all([
        fx.placeOrder({
          symbol: pv.symbol,
          side: closeSide,
          type: 'TAKE_PROFIT_MARKET',
          stopPrice: pv.tpPrice,
          closePosition: 'true',
          workingType: 'MARK_PRICE',
          ...posSideParam,
        }),
        fx.placeOrder({
          symbol: pv.symbol,
          side: closeSide,
          type: 'STOP_MARKET',
          stopPrice: pv.slPrice,
          closePosition: 'true',
          workingType: 'MARK_PRICE',
          ...posSideParam,
        }),
      ]);
    } catch (protErr) {
      await notifier.enviarAlerta(
        `🚨 URGENTE FUTUROS: ${pv.symbol} SIN TP/SL COMPLETO`,
        `Se abrió ${pv.side} ${pv.quantity} (entry #${entryOrder.orderId}) pero falló la protección MARK_PRICE: ${protErr.message}.\nRevisa /futuros de inmediato y cierra o protege la posición.`,
        { priority: 'critical', category: 'futures', symbol: pv.symbol }
      );
      throw protErr;
    }

    db.recordFuturesEvent({
      symbol: pv.symbol,
      side: pv.side,
      leverage: pv.leverage,
      marginUsdt: pv.marginUsdt,
      notionalUsdt: pv.notionalUsdt,
      qty: pv.quantity,
      entryPrice: pv.entryPrice,
      tpPrice: Number(pv.tpPrice),
      slPrice: Number(pv.slPrice),
      liqPrice: pv.liquidationPrice,
      status: 'OPEN',
      env,
      nota: `entry=#${entryOrder.orderId} tp=#${tpOrder?.orderId} sl=#${slOrder?.orderId}`,
    });

    return { simulated: false, preview: pv, entryOrder, tpOrder, slOrder };
  } finally {
    inFlight = false;
  }
}

async function closePositionMarket(symbol) {
  if (inFlight) throw new Error('Hay otra operación de Futuros en curso.');
  inFlight = true;
  try {
    const pair = String(symbol || '').trim().toUpperCase();
    const [acct, dualMode] = await Promise.all([
      fx.getAccountOverview(),
      fx.getPositionModeDual().catch(() => false),
    ]);
    const pos = acct.positions.find((p) => p.symbol === pair);
    if (!pos) throw new Error(`No hay posición abierta en ${pair}.`);

    await fx.cancelAllOpenOrders(pair).catch(() => {});
    const closeSide = pos.side === 'LONG' ? 'SELL' : 'BUY';
    const qty = String(Math.abs(pos.positionAmt));
    const closeParams = {
      symbol: pair,
      side: closeSide,
      type: 'MARKET',
      quantity: qty,
      newClientOrderId: `fut-close-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    };
    if (dualMode) closeParams.positionSide = pos.side;
    else closeParams.reduceOnly = 'true';
    const order = await fx.placeOrder(closeParams);

    db.recordFuturesEvent({
      symbol: pair,
      side: pos.side,
      leverage: pos.leverage,
      marginUsdt: pos.marginUsed,
      notionalUsdt: Math.abs(pos.positionAmt) * pos.entryPrice,
      qty,
      entryPrice: pos.entryPrice,
      status: 'CLOSED_MARKET',
      env: config.futuresUseTestnet ? 'TESTNET' : 'PRODUCCION',
      nota: `Cierre manual a mercado #${order.orderId}`,
    });

    return order;
  } finally {
    inFlight = false;
  }
}

async function moveSlToBreakEvenFutures(symbol) {
  if (inFlight) throw new Error('Hay otra operación de Futuros en curso.');
  inFlight = true;
  try {
    const pair = String(symbol || '').trim().toUpperCase();
    const [acct, filters, openOrders, dualMode] = await Promise.all([
      fx.getAccountOverview(),
      fx.getContractFilters(pair),
      fx.getOpenOrders(pair),
      fx.getPositionModeDual().catch(() => false),
    ]);
    const pos = acct.positions.find((p) => p.symbol === pair);
    if (!pos) throw new Error(`No hay posición abierta en ${pair}.`);

    const feeRoundTrip = (config.futuresEstTakerFeePct / 100) * 2;
    const isLong = pos.side === 'LONG';
    const beRaw = isLong
      ? pos.entryPrice * (1 + feeRoundTrip + 0.0002)
      : pos.entryPrice * (1 - feeRoundTrip - 0.0002);
    const bePriceStr = fx.formatByStep(beRaw, filters.tickSize);

    // Cancelar solo las ordenes STOP_MARKET previas (conservando TP)
    const oldStops = (openOrders || []).filter((o) => o.type === 'STOP_MARKET');
    for (const o of oldStops) {
      await fx.cancelOrder(pair, o.orderId).catch(() => {});
    }

    const closeSide = isLong ? 'SELL' : 'BUY';
    const slParams = {
      symbol: pair,
      side: closeSide,
      type: 'STOP_MARKET',
      stopPrice: bePriceStr,
      closePosition: 'true',
      workingType: 'MARK_PRICE',
    };
    if (dualMode) slParams.positionSide = pos.side;
    const newSl = await fx.placeOrder(slParams);

    return { ok: true, symbol: pair, bePrice: bePriceStr, orderId: newSl.orderId };
  } finally {
    inFlight = false;
  }
}

async function auditOpenPositionsSafety() {
  if (!config.hasFuturesCredentials() || config.futuresDryRun) return { checked: false };
  try {
    const [acct, openOrders] = await Promise.all([
      fx.getAccountOverview(),
      fx.getOpenOrders(),
    ]);
    const missingSl = [];
    for (const pos of acct.positions || []) {
      const hasStop = (openOrders || []).some(
        (o) => o.symbol === pos.symbol && o.type === 'STOP_MARKET'
      );
      if (!hasStop) {
        missingSl.push(pos);
        await notifier.enviarAlerta(
          `🚨 URGENTE FUTUROS: ${pos.symbol} SIN STOP LOSS`,
          `Tienes una posición abierta (${pos.side} ${Math.abs(pos.positionAmt)}) sin orden STOP_MARKET de protección.\nEntra a /futuros de inmediato para protegerla o cerrarla.`,
          { priority: 'critical', category: 'futures_orphan', symbol: pos.symbol }
        );
      }
    }
    return { checked: true, openCount: (acct.positions || []).length, missingSl: missingSl.length };
  } catch (_) {
    return { checked: false };
  }
}

module.exports = {
  estimateLiquidationPrice,
  previewFuturesOrder,
  executeFuturesOrder,
  closePositionMarket,
  moveSlToBreakEvenFutures,
  auditOpenPositionsSafety,
};
