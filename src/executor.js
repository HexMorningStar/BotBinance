/**
 * Motor principal de ejecucion segura para Binance Spot.
 * Incluye:
 *  - Bloqueo de doble ejecucion (inFlight lock) e idempotencia (newClientOrderId)
 *  - Kill Switch (pausa inmediata de nuevas compras)
 *  - Topes maximos por orden (MAX_ORDER_USDT) y por dia (MAX_DAILY_USDT)
 *  - Calculo de comisiones estimadas y punto de equilibrio (break-even)
 *  - Reintento automatico inteligente de OCO (OCO_MAX_RETRIES)
 *  - Proteccion OCO manual para saldos existentes
 *  - Cierre de emergencia a mercado (MARKET SELL)
 *  - Alertas opcionales por Telegram
 */
const crypto = require('crypto');
const config = require('./config');
const exchange = require('./exchange');
const logger = require('./logger');
const db = require('./db');
const notifier = require('./notifier');

// Estado de control (persistido en SQLite para sobrevivir reinicios de PM2)
let inFlight = false;
let killSwitchActive = db.getState('kill_switch', 'false') === 'true';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeClientId(prefix = 'bot') {
  const rand = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${Date.now()}-${rand}`.slice(0, 36);
}

function isKillSwitchActive() {
  return killSwitchActive;
}

function setKillSwitch(active) {
  killSwitchActive = Boolean(active);
  db.setState('kill_switch', killSwitchActive ? 'true' : 'false');
  logger.warn(`Kill Switch ${killSwitchActive ? 'ACTIVADO (nuevas compras pausadas)' : 'DESACTIVADO (operacion habilitada)'}.`);
  return killSwitchActive;
}

function isBusy() {
  return inFlight;
}

/**
 * Calcula metricas de comision, break-even y PnL neto estimado (ida y vuelta).
 */
function calcularMetricasNetas({ buyPrice, tpPrice, slLimitPrice, qty, feePct = config.estimatedFeePct }) {
  const feeRate = Number(feePct || 0) / 100;
  const entryNotional = buyPrice * qty;
  const exitTpNotional = tpPrice * qty;
  const exitSlNotional = slLimitPrice * qty;

  const grossPnlTp = exitTpNotional - entryNotional;
  const grossPnlSl = exitSlNotional - entryNotional;

  const feesTp = (entryNotional + exitTpNotional) * feeRate;
  const feesSl = (entryNotional + exitSlNotional) * feeRate;

  const netPnlTp = grossPnlTp - feesTp;
  const netPnlSl = grossPnlSl - feesSl;
  const breakEvenPrice = buyPrice * ((1 + feeRate) / Math.max(0.0001, 1 - feeRate));

  return {
    feePct: Number(feePct || 0),
    estimatedFeesUsdt: Number(feesTp.toFixed(4)),
    breakEvenPrice,
    grossPnlTp: Number(grossPnlTp.toFixed(4)),
    grossPnlSl: Number(grossPnlSl.toFixed(4)),
    netPnlTp: Number(netPnlTp.toFixed(4)),
    netPnlSl: Number(netPnlSl.toFixed(4)),
  };
}

/**
 * Calcula la comision cobrada en el activo base para una orden ejecutada.
 */
async function calcularComisionesOrden(symbol, orderId, baseAsset, fills) {
  let trades = Array.isArray(fills) && fills.length > 0 ? fills : [];

  if (trades.length === 0) {
    try {
      trades = await exchange.signedRequest('GET', '/api/v3/myTrades', {
        symbol,
        orderId,
      });
    } catch (err) {
      logger.warn(`No se pudieron leer comisiones detalladas en myTrades (${err.message}).`);
      return { totalBaseCommission: 0, commissionEntries: [] };
    }
  }

  let totalBaseCommission = 0;
  const commissionEntries = [];

  for (const t of trades) {
    const comm = Number(t.commission || 0);
    const asset = String(t.commissionAsset || '').toUpperCase();
    if (comm > 0) {
      commissionEntries.push({ amount: comm, asset });
      if (asset === baseAsset.toUpperCase()) {
        totalBaseCommission += comm;
      }
    }
  }

  return { totalBaseCommission, commissionEntries };
}

function resumirComisiones(commissionEntries) {
  if (!commissionEntries || commissionEntries.length === 0) {
    return { total: '0', asset: '' };
  }
  const byAsset = {};
  for (const item of commissionEntries) {
    byAsset[item.asset] = (byAsset[item.asset] || 0) + item.amount;
  }
  const assets = Object.keys(byAsset);
  if (assets.length === 1) {
    return { total: byAsset[assets[0]].toFixed(8), asset: assets[0] };
  }
  return {
    total: assets.map((a) => `${byAsset[a].toFixed(8)} ${a}`).join(' | '),
    asset: 'MIXTO',
  };
}

/**
 * Intenta colocar la orden OCO de venta con reintentos inteligentes.
 * Si el precio actual se movio y Binance rechaza por direccion de precio,
 * recalcula TP/SL contra el precio actual en el siguiente intento.
 */
async function colocarOcoConReintentos({
  symbol,
  sellQtyStr,
  filters,
  avgEntryPrice,
  tpPct,
  slTriggerPct,
  slLimitPct,
}) {
  let lastErr = null;
  const maxAttempts = config.ocoMaxRetries;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let refPrice = avgEntryPrice;
    if (attempt > 1) {
      try {
        const livePrice = await exchange.getTickerPrice(symbol);
        if (Number.isFinite(livePrice) && livePrice > 0) {
          refPrice = livePrice;
        }
      } catch (_) {
        // Mantiene avgEntryPrice si falla lectura de ticker
      }
    }

    const tpPriceStr = exchange.formatByStep(refPrice * (1 + tpPct / 100), filters.tickSize);
    const slStopPriceStr = exchange.formatByStep(refPrice * (1 - slTriggerPct / 100), filters.tickSize);
    const slLimitPriceStr = exchange.formatByStep(refPrice * (1 - slLimitPct / 100), filters.tickSize);

    // Verifica que las patas sean validas respecto al tickSize
    if (Number(slLimitPriceStr) >= Number(slStopPriceStr)) {
      throw new Error(
        `El precio limite del Stop (${slLimitPriceStr}) quedo >= activador (${slStopPriceStr}). Aumenta la separacion.`
      );
    }

    try {
      logger.info(
        `Enviando OCO SELL (intento ${attempt}/${maxAttempts}) por ${sellQtyStr} ${filters.baseAsset} | ` +
          `TP=${tpPriceStr} | SL=${slStopPriceStr}/${slLimitPriceStr}`
      );
      const ocoResult = await exchange.placeOcoSellOrder({
        symbol,
        quantity: sellQtyStr,
        tpPrice: tpPriceStr,
        slStopPrice: slStopPriceStr,
        slLimitPrice: slLimitPriceStr,
        listClientOrderId: makeClientId('oco'),
      });
      return {
        ocoResult,
        tpPriceStr,
        slStopPriceStr,
        slLimitPriceStr,
        attempts: attempt,
      };
    } catch (err) {
      lastErr = err;
      logger.warn(`Fallo intento ${attempt}/${maxAttempts} al colocar OCO: ${err.message}`);
      if (attempt < maxAttempts) {
        await sleep(1200 * attempt);
      }
    }
  }

  throw lastErr || new Error('No se pudo colocar la orden OCO tras varios intentos.');
}

/**
 * Ejecuta (o simula si DRY_RUN=true) una compra LIMIT seguida de proteccion OCO.
 */
async function ejecutarOperacion({
  symbol,
  usdtAmount,
  tpPct,
  slTriggerPct,
  slLimitPct,
  limitOffsetPct = 0.05,
  entryTag = '',
}) {
  const cleanTag = String(entryTag || '').replace(/[\r\n,]+/g, ' ').trim().slice(0, 50);
  if (killSwitchActive) {
    throw new Error('Kill Switch ACTIVO: las nuevas compras estan pausadas manualmente.');
  }
  if (inFlight) {
    throw new Error('Ya hay una operacion en curso. Espera a que termine antes de enviar otra.');
  }

  inFlight = true;
  try {
    const pair = String(symbol || '').trim().toUpperCase();
    const amount = Number(usdtAmount);
    const tp = Number(tpPct);
    const slTrigger = Number(slTriggerPct);
    const slLimit =
      slLimitPct !== undefined && slLimitPct !== null && slLimitPct !== ''
        ? Number(slLimitPct)
        : Number((slTrigger + 0.2).toFixed(4));
    const offset = Number(limitOffsetPct || 0);

    // --- Validaciones basicas ---
    if (!pair || !/^[A-Z0-9]{5,20}$/.test(pair)) {
      throw new Error(`Par invalido: "${symbol}". Ejemplo valido: BTCUSDT, ETHUSDT, SOLUSDT.`);
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('El monto en USDT debe ser un numero positivo.');
    }
    if (amount > config.maxOrderUsdt) {
      throw new Error(
        `El monto (${amount.toFixed(2)} USDT) supera el tope maximo por orden (MAX_ORDER_USDT=${config.maxOrderUsdt} USDT).`
      );
    }
    if (!Number.isFinite(tp) || tp <= 0) {
      throw new Error('El porcentaje de Take Profit (tpPct) debe ser mayor a 0.');
    }
    if (!Number.isFinite(slTrigger) || slTrigger <= 0 || slTrigger >= 99) {
      throw new Error('El porcentaje de Stop Loss activador (slTriggerPct) debe estar entre 0 y 99.');
    }
    if (!Number.isFinite(slLimit) || slLimit <= slTrigger || slLimit >= 99.5) {
      throw new Error(
        `El porcentaje limite de Stop Loss (slLimitPct=${slLimit}%) debe ser mayor al activador (slTriggerPct=${slTrigger}%).`
      );
    }
    if (!Number.isFinite(offset) || offset < 0 || offset >= 20) {
      throw new Error('El margen de compra limite (limitOffsetPct) debe estar entre 0 y 20.');
    }

    // --- Verificar tope diario y maximo de posiciones simultaneas ---
    const dailyUsedUsdt = logger.getDailyExecutedUsdt();
    if (!config.dryRun && dailyUsedUsdt + amount > config.maxDailyUsdt) {
      throw new Error(
        `Tope diario excedido: usado hoy ${dailyUsedUsdt.toFixed(2)} USDT + ${amount.toFixed(2)} USDT > ` +
          `MAX_DAILY_USDT (${config.maxDailyUsdt} USDT).`
      );
    }

    if (!config.dryRun && config.hasCredentials()) {
      const openOrders = await exchange.getOpenOrders();
      const activeSymbols = new Set((openOrders || []).map((o) => o.symbol));
      if (!activeSymbols.has(pair) && activeSymbols.size >= config.maxOpenPositions) {
        throw new Error(
          `Límite de posiciones simultáneas alcanzado (${activeSymbols.size}/${config.maxOpenPositions}). ` +
            `Cierra una antes de abrir ${pair}.`
        );
      }
    }

    const entorno = config.useTestnet ? 'TESTNET' : 'PRODUCCION';
    logger.info(
      `Preparando operacion en ${entorno} | Modo: ${config.dryRun ? 'DRY_RUN (simulacion)' : 'REAL'} | Par: ${pair}`
    );

    // --- 1. Filtros y precio actual ---
    const [filters, currentPrice] = await Promise.all([
      exchange.getSymbolFilters(pair),
      exchange.getTickerPrice(pair),
    ]);

    const minRequiredByPair = filters.minNotional * (1 + config.notionalSafetyMargin);
    const minAllowedUsdt = Math.max(config.minSafetyUsdt, minRequiredByPair);

    if (amount < minAllowedUsdt) {
      throw new Error(
        `Monto insuficiente (${amount.toFixed(2)} USDT). Minimo seguro para ${pair}: ${minAllowedUsdt.toFixed(2)} USDT ` +
          `(MIN_NOTIONAL del par: ${filters.minNotional} USDT, minimo global: ${config.minSafetyUsdt} USDT).`
      );
    }

    // --- 2. Saldo disponible ---
    let freeUsdt = null;
    if (config.hasCredentials()) {
      freeUsdt = await exchange.getFreeBalance(filters.quoteAsset);
      logger.info(`Saldo libre en ${filters.quoteAsset}: ${freeUsdt.toFixed(4)}`);
      if (!config.dryRun && freeUsdt < amount) {
        throw new Error(
          `Saldo insuficiente en ${filters.quoteAsset}. Disponible: ${freeUsdt.toFixed(4)}, requerido: ${amount.toFixed(2)}.`
        );
      }
      if (config.dryRun && freeUsdt < amount) {
        logger.warn(
          `En simulacion: tu saldo actual (${freeUsdt.toFixed(4)} ${filters.quoteAsset}) es menor al monto pedido.`
        );
      }
    } else if (config.dryRun) {
      logger.warn('Sin claves API en config.env: se omite consulta de saldo real (DRY_RUN=true).');
    } else {
      throw new Error('Configura BINANCE_API_KEY y BINANCE_API_SECRET antes de operar en modo real.');
    }

    // --- 3. Calculo exacto ---
    const rawBuyPrice = currentPrice * (1 - offset / 100);
    const buyPriceStr = exchange.formatByStep(rawBuyPrice, filters.tickSize);
    const buyPrice = Number(buyPriceStr);

    const qtyStr = exchange.formatByStep(amount / buyPrice, filters.stepSize);
    const qty = Number(qtyStr);
    const notionalCompra = qty * buyPrice;

    if (qty <= 0 || qty < filters.minQty) {
      throw new Error(`Cantidad (${qtyStr} ${filters.baseAsset}) menor al minQty (${filters.minQty}) de ${pair}.`);
    }
    if (notionalCompra < filters.minNotional) {
      throw new Error(
        `Total tras redondear (${notionalCompra.toFixed(4)} ${filters.quoteAsset}) bajo MIN_NOTIONAL (${filters.minNotional}).`
      );
    }

    const tpPriceStr = exchange.formatByStep(buyPrice * (1 + tp / 100), filters.tickSize);
    const slStopPriceStr = exchange.formatByStep(buyPrice * (1 - slTrigger / 100), filters.tickSize);
    const slLimitPriceStr = exchange.formatByStep(buyPrice * (1 - slLimit / 100), filters.tickSize);

    const tpPrice = Number(tpPriceStr);
    const slStopPrice = Number(slStopPriceStr);
    const slLimitPrice = Number(slLimitPriceStr);

    if (slLimitPrice >= slStopPrice) {
      throw new Error(
        `El limite del Stop (${slLimitPriceStr}) quedo >= activador (${slStopPriceStr}) tras redondear al tickSize (${filters.tickSize}).`
      );
    }

    const net = calcularMetricasNetas({ buyPrice, tpPrice, slLimitPrice, qty });
    const breakEvenStr = exchange.formatByStep(net.breakEvenPrice, filters.tickSize);

    console.log('\n============================================================');
    console.log(` PLAN DE OPERACION [${entorno}] ${config.dryRun ? '(SIMULACION DRY_RUN)' : '(EJECUCION REAL)'}`);
    console.log('============================================================');
    console.log(` Par:                 ${pair}`);
    console.log(` Precio actual:       ${currentPrice}`);
    console.log(` Compra LIMIT:        ${buyPriceStr} ${filters.quoteAsset} (offset -${offset}%)`);
    console.log(` Cantidad:            ${qtyStr} ${filters.baseAsset} (stepSize: ${filters.stepSize})`);
    console.log(` Total estimado:      ${notionalCompra.toFixed(4)} ${filters.quoteAsset} (usado hoy: ${dailyUsedUsdt.toFixed(2)}/${config.maxDailyUsdt})`);
    console.log(` Break-even (~${net.feePct}%x2): ${breakEvenStr} | Comision est.: ~${net.estimatedFeesUsdt} USDT`);
    console.log('------------------------------------------------------------');
    console.log(` Take Profit (LIMIT_MAKER):   ${tpPriceStr} (+${tp}%) | Neto est.: +${net.netPnlTp} USDT`);
    console.log(` Stop Loss activador (STOP):  ${slStopPriceStr} (-${slTrigger}%)`);
    console.log(` Stop Loss limite (LIMIT):    ${slLimitPriceStr} (-${slLimit}%) | Neto est.: ${net.netPnlSl} USDT`);
    console.log('============================================================\n');

    // --- 4. Modo DRY_RUN ---
    if (config.dryRun) {
      logger.registrarEvento({
        par: pair,
        order_id: 'SIM-BUY',
        tipo: 'LIMIT',
        lado: 'BUY',
        precio: buyPriceStr,
        cantidad: qtyStr,
        total_usdt: notionalCompra.toFixed(4),
        comision: net.estimatedFeesUsdt,
        activo_comision: 'EST',
        estado: 'SIMULACION',
        pnl_estimado: `+${net.netPnlTp} / ${net.netPnlSl}`,
        nota: `DRY_RUN (${entorno}) | BE=${breakEvenStr} | TP=${tpPriceStr} SL=${slStopPriceStr}/${slLimitPriceStr}`,
      });

      return {
        simulated: true,
        environment: entorno,
        symbol: pair,
        buyPrice: buyPriceStr,
        quantity: qtyStr,
        totalUsdt: notionalCompra.toFixed(4),
        tpPrice: tpPriceStr,
        slStopPrice: slStopPriceStr,
        slLimitPrice: slLimitPriceStr,
        breakEvenPrice: breakEvenStr,
        estimatedFeesUsdt: net.estimatedFeesUsdt,
        estimatedPnlTp: net.netPnlTp,
        estimatedPnlSl: net.netPnlSl,
      };
    }

    // --- 5. Enviar orden LIMIT BUY idempotente ---
    const buyClientId = makeClientId('buy');
    logger.info(`Enviando orden LIMIT BUY (${buyClientId}) de ${qtyStr} ${filters.baseAsset} a ${buyPriceStr}...`);
    let buyOrder;
    try {
      buyOrder = await exchange.placeLimitOrder({
        symbol: pair,
        side: 'BUY',
        quantity: qtyStr,
        price: buyPriceStr,
        timeInForce: 'GTC',
        newClientOrderId: buyClientId,
      });
    } catch (err) {
      logger.registrarEvento({
        par: pair,
        order_id: buyClientId,
        tipo: 'LIMIT',
        lado: 'BUY',
        precio: buyPriceStr,
        cantidad: qtyStr,
        total_usdt: notionalCompra.toFixed(4),
        estado: 'ERROR',
        nota: err.message,
      });
      await notifier.enviarAlerta(`Error enviando compra ${pair}`, err.message);
      throw err;
    }

    const buyOrderId = buyOrder.orderId;
    logger.registrarEvento({
      par: pair,
      order_id: buyOrderId,
      tipo: 'LIMIT',
      lado: 'BUY',
      precio: buyPriceStr,
      cantidad: qtyStr,
      total_usdt: notionalCompra.toFixed(4),
      estado: buyOrder.status || 'NEW',
      nota: `Orden LIMIT enviada (${entorno}) | cid=${buyClientId}${cleanTag ? ` | tag=${cleanTag}` : ''}`,
    });

    // --- 6. Monitorear hasta FILLED o timeout ---
    const deadline = Date.now() + config.orderFillTimeoutSec * 1000;
    let currentOrder = buyOrder;

    while (currentOrder.status !== 'FILLED') {
      if (['CANCELED', 'REJECTED', 'EXPIRED'].includes(currentOrder.status)) {
        logger.warn(`La orden de compra ${buyOrderId} termino en estado ${currentOrder.status}.`);
        break;
      }

      if (Date.now() >= deadline) {
        logger.warn(`Timeout (${config.orderFillTimeoutSec}s) en orden ${buyOrderId}. Cancelando de forma segura...`);
        try {
          await exchange.cancelOrder(pair, buyOrderId);
          logger.ok(`Orden ${buyOrderId} cancelada por timeout.`);
        } catch (cancelErr) {
          logger.warn(`No se pudo cancelar (posiblemente llena ahora mismo): ${cancelErr.message}`);
        }
        currentOrder = await exchange.getOrder(pair, buyOrderId);
        break;
      }

      await sleep(config.orderPollIntervalMs);
      currentOrder = await exchange.getOrder(pair, buyOrderId);
      logger.info(
        `Monitoreando compra ${buyOrderId}: estado=${currentOrder.status} | ejecutado=${currentOrder.executedQty}/${qtyStr}`
      );
    }

    const executedQty = Number(currentOrder.executedQty || 0);
    const cummulativeQuoteQty = Number(currentOrder.cummulativeQuoteQty || 0);
    const avgEntryPrice = executedQty > 0 ? cummulativeQuoteQty / executedQty : buyPrice;

    if (executedQty <= 0) {
      logger.registrarEvento({
        par: pair,
        order_id: buyOrderId,
        tipo: 'LIMIT',
        lado: 'BUY',
        precio: buyPriceStr,
        cantidad: '0',
        total_usdt: '0',
        estado: currentOrder.status || 'CANCELED',
        nota: 'Sin ejecucion tras espera/timeout. No se envio OCO.',
      });
      return {
        simulated: false,
        filled: false,
        status: currentOrder.status,
        buyOrderId,
        executedQty: 0,
      };
    }

    // --- 7. Descontar comision en activo base ---
    const { totalBaseCommission, commissionEntries } = await calcularComisionesOrden(
      pair,
      buyOrderId,
      filters.baseAsset,
      buyOrder.fills
    );
    const commSummary = resumirComisiones(commissionEntries);

    logger.registrarEvento({
      par: pair,
      order_id: buyOrderId,
      tipo: 'LIMIT',
      lado: 'BUY',
      precio: avgEntryPrice.toFixed(exchange.countDecimals(filters.tickSize)),
      cantidad: executedQty.toString(),
      total_usdt: cummulativeQuoteQty.toFixed(4),
      comision: commSummary.total,
      activo_comision: commSummary.asset,
      estado: currentOrder.status,
      nota:
        currentOrder.status === 'FILLED'
          ? 'Compra ejecutada totalmente'
          : `Compra parcial ejecutada (${currentOrder.status})`,
    });

    await notifier.enviarAlerta(
      `Compra ejecutada: ${pair}`,
      `Cantidad: ${executedQty} ${filters.baseAsset} | Precio prom.: ${avgEntryPrice.toFixed(exchange.countDecimals(filters.tickSize))}`
    );

    const netSellableQtyRaw = Math.max(0, executedQty - totalBaseCommission);
    let effectiveRawQty = netSellableQtyRaw;
    try {
      const freeBaseNow = await exchange.getFreeBalance(filters.baseAsset);
      if (Number.isFinite(freeBaseNow) && freeBaseNow > 0) {
        effectiveRawQty = Math.min(netSellableQtyRaw, freeBaseNow);
      }
    } catch (_) {
      // usa calculo de orden si falla lectura de saldo libre
    }

    const sellQtyStr = exchange.formatByStep(effectiveRawQty, filters.stepSize);
    const sellQty = Number(sellQtyStr);
    const dustDelta = Number((effectiveRawQty - sellQty).toFixed(10));
    if (dustDelta > 0) {
      db.recordDust({
        par: pair,
        baseAsset: filters.baseAsset,
        dustDelta,
        sourceOrderId: buyOrderId,
        nota: 'DUST_CARRYOVER tras floorToStep',
      });
    }

    const estSlLimitPrice = Number(
      exchange.formatByStep(avgEntryPrice * (1 - slLimit / 100), filters.tickSize)
    );
    const slNotional = sellQty * estSlLimitPrice;

    if (sellQty <= 0 || sellQty < filters.minQty || slNotional < filters.minNotional) {
      const msg =
        `ATENCION: Posicion descubierta! Cantidad neta (${sellQtyStr} ${filters.baseAsset}) ` +
        `tiene valor en SL (${slNotional.toFixed(4)} USDT) bajo MIN_NOTIONAL (${filters.minNotional}).`;
      logger.error(msg);
      logger.registrarEvento({
        par: pair,
        order_id: buyOrderId,
        tipo: 'OCO',
        lado: 'SELL',
        precio: '',
        cantidad: sellQtyStr,
        total_usdt: slNotional.toFixed(4),
        estado: 'ERROR',
        nota: msg,
      });
      await notifier.enviarAlerta(`ALERTA CRITICA: ${pair} sin OCO`, msg);
      throw new Error(msg);
    }

    // --- 8. Colocar OCO con reintentos inteligentes ---
    let placed;
    try {
      placed = await colocarOcoConReintentos({
        symbol: pair,
        sellQtyStr,
        filters,
        avgEntryPrice,
        tpPct: tp,
        slTriggerPct: slTrigger,
        slLimitPct: slLimit,
      });
    } catch (err) {
      const alertMsg = `FALLO AL COLOCAR OCO tras ${config.ocoMaxRetries} intentos (posicion DESCUBIERTA!): ${err.message}`;
      logger.registrarEvento({
        par: pair,
        order_id: buyOrderId,
        tipo: 'OCO',
        lado: 'SELL',
        precio: '',
        cantidad: sellQtyStr,
        total_usdt: (sellQty * avgEntryPrice).toFixed(4),
        estado: 'ERROR',
        nota: alertMsg,
      });
      await notifier.enviarAlerta(`ALERTA CRITICA: ${pair} sin OCO`, alertMsg);
      throw new Error(alertMsg);
    }

    const { ocoResult, tpPriceStr: fTp, slStopPriceStr: fSlStop, slLimitPriceStr: fSlLimit, attempts } = placed;
    const realNet = calcularMetricasNetas({
      buyPrice: avgEntryPrice,
      tpPrice: Number(fTp),
      slLimitPrice: Number(fSlLimit),
      qty: sellQty,
    });

    logger.registrarEvento({
      par: pair,
      order_id: ocoResult.orderListId || '',
      tipo: 'OCO',
      lado: 'SELL',
      precio: fTp,
      cantidad: sellQtyStr,
      total_usdt: (sellQty * avgEntryPrice).toFixed(4),
      estado: 'NEW',
      pnl_estimado: `+${realNet.netPnlTp} / ${realNet.netPnlSl}`,
      nota: `OCO creada (intento ${attempts}) | TP=${fTp} | SL=${fSlStop}/${fSlLimit}`,
    });

    await notifier.enviarAlerta(
      `OCO protegida: ${pair}`,
      `ID: ${ocoResult.orderListId}\nTP: ${fTp} (neto +${realNet.netPnlTp})\nSL: ${fSlStop}/${fSlLimit} (neto ${realNet.netPnlSl})`
    );

    logger.ok(`Operacion completada y protegida con OCO (orderListId=${ocoResult.orderListId}).`);

    return {
      simulated: false,
      filled: true,
      buyOrderId,
      ocoOrderListId: ocoResult.orderListId,
      symbol: pair,
      avgEntryPrice,
      executedQty,
      sellQty: sellQtyStr,
      tpPrice: fTp,
      slStopPrice: fSlStop,
      slLimitPrice: fSlLimit,
      estimatedPnlTp: realNet.netPnlTp,
      estimatedPnlSl: realNet.netPnlSl,
    };
  } finally {
    inFlight = false;
  }
}

/**
 * Protege manualmente un saldo Spot existente colocando una orden OCO de venta.
 */
async function protegerConOco({ symbol, tpPct, slTriggerPct, slLimitPct, quantity }) {
  if (inFlight) {
    throw new Error('Hay otra operacion en curso. Intenta de nuevo en unos segundos.');
  }
  inFlight = true;
  try {
    const pair = String(symbol || '').trim().toUpperCase();
    const tp = Number(tpPct);
    const slTrigger = Number(slTriggerPct);
    const slLimit =
      slLimitPct !== undefined && slLimitPct !== ''
        ? Number(slLimitPct)
        : Number((slTrigger + 0.2).toFixed(4));

    if (!pair) throw new Error('Debes indicar el par Spot (ej. BTCUSDT).');
    if (!Number.isFinite(tp) || tp <= 0) throw new Error('% TP invalido.');
    if (!Number.isFinite(slTrigger) || slTrigger <= 0 || slLimit <= slTrigger) {
      throw new Error('Parametros de SL invalidos (slLimitPct debe ser mayor a slTriggerPct).');
    }

    const [filters, currentPrice] = await Promise.all([
      exchange.getSymbolFilters(pair),
      exchange.getTickerPrice(pair),
    ]);

    let qtyRaw = Number(quantity);
    if (!Number.isFinite(qtyRaw) || qtyRaw <= 0) {
      qtyRaw = await exchange.getFreeBalance(filters.baseAsset);
    }

    const sellQtyStr = exchange.formatByStep(qtyRaw, filters.stepSize);
    const sellQty = Number(sellQtyStr);
    if (sellQty <= 0 || sellQty < filters.minQty) {
      throw new Error(`Cantidad insuficiente (${sellQtyStr} ${filters.baseAsset}) para proteger con OCO.`);
    }

    const placed = await colocarOcoConReintentos({
      symbol: pair,
      sellQtyStr,
      filters,
      avgEntryPrice: currentPrice,
      tpPct: tp,
      slTriggerPct: slTrigger,
      slLimitPct: slLimit,
    });

    const { ocoResult, tpPriceStr, slStopPriceStr, slLimitPriceStr } = placed;
    logger.registrarEvento({
      par: pair,
      order_id: ocoResult.orderListId || '',
      tipo: 'OCO',
      lado: 'SELL',
      precio: tpPriceStr,
      cantidad: sellQtyStr,
      total_usdt: (sellQty * currentPrice).toFixed(4),
      estado: 'NEW',
      nota: `OCO manual | TP=${tpPriceStr} | SL=${slStopPriceStr}/${slLimitPriceStr}`,
    });

    return {
      symbol: pair,
      ocoOrderListId: ocoResult.orderListId,
      quantity: sellQtyStr,
      tpPrice: tpPriceStr,
      slStopPrice: slStopPriceStr,
      slLimitPrice: slLimitPriceStr,
    };
  } finally {
    inFlight = false;
  }
}

/**
 * Cierre de emergencia a mercado (MARKET SELL) de un saldo Spot.
 * Primero intenta cancelar ordenes abiertas en ese par para liberar el saldo.
 */
async function cierreEmergenciaMercado({ symbol, quantity }) {
  if (inFlight) {
    throw new Error('Hay otra operacion en curso. Intenta de nuevo en unos segundos.');
  }
  inFlight = true;
  try {
    const pair = String(symbol || '').trim().toUpperCase();
    if (!pair) throw new Error('Debes indicar el par Spot (ej. BTCUSDT).');

    const filters = await exchange.getSymbolFilters(pair);

    // Cancela ordenes abiertas de venta en ese par para liberar saldo bloqueado
    const open = await exchange.getOpenOrders(pair);
    for (const o of open) {
      if (o.side === 'SELL') {
        try {
          await exchange.cancelOrder(pair, o.orderId);
          logger.info(`Orden abierta ${o.orderId} (${pair}) cancelada previo a cierre de emergencia.`);
        } catch (_) {
          // continuar
        }
      }
    }

    let qtyRaw = Number(quantity);
    if (!Number.isFinite(qtyRaw) || qtyRaw <= 0) {
      qtyRaw = await exchange.getFreeBalance(filters.baseAsset);
    }

    const sellQtyStr = exchange.formatByStep(qtyRaw, filters.stepSize);
    const sellQty = Number(sellQtyStr);
    if (sellQty <= 0 || sellQty < filters.minQty) {
      throw new Error(`Cantidad insuficiente (${sellQtyStr} ${filters.baseAsset}) para vender a mercado.`);
    }

    const res = await exchange.placeMarketSellOrder({
      symbol: pair,
      quantity: sellQtyStr,
      newClientOrderId: makeClientId('emg'),
    });

    const execQty = Number(res.executedQty || sellQty);
    const cumQuote = Number(res.cummulativeQuoteQty || 0);
    const avgPrice = execQty > 0 && cumQuote > 0 ? cumQuote / execQty : 0;

    logger.registrarEvento({
      par: pair,
      order_id: res.orderId || '',
      tipo: 'MARKET',
      lado: 'SELL',
      precio: avgPrice > 0 ? avgPrice.toFixed(exchange.countDecimals(filters.tickSize)) : '',
      cantidad: String(execQty),
      total_usdt: cumQuote.toFixed(4),
      estado: res.status || 'FILLED',
      nota: 'CIERRE DE EMERGENCIA A MERCADO',
    });

    await notifier.enviarAlerta(
      `CIERRE DE EMERGENCIA: ${pair}`,
      `Vendido ${execQty} ${filters.baseAsset} | Total: ${cumQuote.toFixed(4)} USDT`
    );

    return {
      symbol: pair,
      orderId: res.orderId,
      executedQty: execQty,
      totalUsdt: cumQuote.toFixed(4),
      status: res.status,
    };
  } finally {
    inFlight = false;
  }
}

/**
 * Mueve el Stop Loss de una OCO activa al punto de equilibrio (Break-even).
 * Solo procede si el precio actual ya esta por encima del Break-even.
 */
async function moverSlABreakEven({ symbol, tpPrice, quantity, breakEvenPrice }) {
  if (inFlight) {
    throw new Error('Hay otra operacion en curso. Intenta de nuevo en unos segundos.');
  }
  inFlight = true;
  try {
    const pair = String(symbol || '').trim().toUpperCase();
    const targetBe = Number(breakEvenPrice);
    const keepTp = Number(tpPrice);
    if (!pair) throw new Error('Debes indicar el par Spot.');
    if (!Number.isFinite(targetBe) || targetBe <= 0) throw new Error('Break-even invalido.');
    if (!Number.isFinite(keepTp) || keepTp <= targetBe) throw new Error('El Take Profit debe ser mayor al Break-even.');

    const [filters, livePrice] = await Promise.all([
      exchange.getSymbolFilters(pair),
      exchange.getTickerPrice(pair),
    ]);

    if (livePrice <= targetBe) {
      throw new Error(
        `El precio actual (${livePrice}) aun no supera el Break-even (${targetBe.toFixed(4)}). Espera a estar en ganancia neta.`
      );
    }

    const slStopStr = exchange.formatByStep(targetBe, filters.tickSize);
    const slLimitStr = exchange.formatByStep(targetBe * 0.9985, filters.tickSize);
    const tpStr = exchange.formatByStep(keepTp, filters.tickSize);

    if (Number(slStopStr) >= livePrice) {
      throw new Error(
        `El precio actual (${livePrice}) esta demasiado pegado al Break-even (${slStopStr}). Espera un pequeño margen extra.`
      );
    }
    if (Number(slLimitStr) >= Number(slStopStr)) {
      throw new Error(`El limite del SL (${slLimitStr}) quedo >= activador (${slStopStr}) tras redondear.`);
    }

    // Pre-validacion MIN_NOTIONAL ANTES de cancelar la OCO anterior
    const estQty = Number(quantity) > 0 ? Number(quantity) : 0;
    if (estQty > 0 && estQty * Number(slLimitStr) < filters.minNotional) {
      throw new Error(
        `El total al precio SL límite (${(estQty * Number(slLimitStr)).toFixed(4)} USDT) queda bajo MIN_NOTIONAL (${filters.minNotional}). No se canceló la OCO actual.`
      );
    }

    // Cancela las ordenes abiertas SELL de ese par (OCO actual)
    const open = await exchange.getOpenOrders(pair);
    for (const o of open) {
      if (o.side === 'SELL') {
        try {
          await exchange.cancelOrder(pair, o.orderId);
        } catch (err) {
          logger.warn(`No se pudo cancelar orden ${o.orderId}: ${err.message}`);
        }
      }
    }

    // Espera minima para que Binance libere el saldo bloqueado
    await sleep(350);
    const freeBase = await exchange.getFreeBalance(filters.baseAsset);
    const desiredQty = Number(quantity) > 0 ? Math.min(Number(quantity), freeBase) : freeBase;
    const sellQtyStr = exchange.formatByStep(desiredQty, filters.stepSize);
    if (Number(sellQtyStr) <= 0 || Number(sellQtyStr) < filters.minQty) {
      throw new Error(`Saldo libre insuficiente (${sellQtyStr} ${filters.baseAsset}) tras cancelar la OCO anterior.`);
    }

    let ocoResult = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= config.ocoMaxRetries; attempt += 1) {
      try {
        ocoResult = await exchange.placeOcoSellOrder({
          symbol: pair,
          quantity: sellQtyStr,
          tpPrice: tpStr,
          slStopPrice: slStopStr,
          slLimitPrice: slLimitStr,
          listClientOrderId: makeClientId('be'),
        });
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < config.ocoMaxRetries) await sleep(1000 * attempt);
      }
    }

    if (!ocoResult) {
      const critMsg =
        `POSICIÓN DESCUBIERTA en ${pair}: se canceló la OCO anterior pero falló la nueva tras ${config.ocoMaxRetries} intentos. ` +
        `Cantidad libre sin protección: ${sellQtyStr} ${filters.baseAsset}. Usa "Proteger OCO" de inmediato.`;
      logger.error(critMsg);
      await notifier.enviarAlerta(`🚨 ALERTA CRÍTICA: ${pair} SIN OCO`, critMsg);
      throw new Error(`${critMsg} (${lastErr ? lastErr.message : ''})`);
    }

    logger.registrarEvento({
      par: pair,
      order_id: ocoResult.orderListId || '',
      tipo: 'OCO',
      lado: 'SELL',
      precio: tpStr,
      cantidad: sellQtyStr,
      total_usdt: (Number(sellQtyStr) * livePrice).toFixed(4),
      estado: 'NEW',
      nota: `SL movido a BREAK-EVEN | TP=${tpStr} | SL=${slStopStr}/${slLimitStr}`,
    });

    await notifier.enviarAlerta(
      `SL movido a Break-even: ${pair}`,
      `OCO #${ocoResult.orderListId}\nTP: ${tpStr} | SL BE: ${slStopStr}/${slLimitStr}`
    );

    return {
      symbol: pair,
      ocoOrderListId: ocoResult.orderListId,
      quantity: sellQtyStr,
      tpPrice: tpStr,
      slStopPrice: slStopStr,
      slLimitPrice: slLimitStr,
    };
  } finally {
    inFlight = false;
  }
}

/**
 * Edita una OCO existente permitiendo ajustar libremente TP y SL (activador y limite).
 */
async function editarOcoCompleta({ symbol, tpPrice, slStopPrice, slLimitPrice, quantity }) {
  if (inFlight) {
    throw new Error('Hay otra operacion en curso. Intenta de nuevo en unos segundos.');
  }
  inFlight = true;
  try {
    const pair = String(symbol || '').trim().toUpperCase();
    const newTp = Number(tpPrice);
    const newSlStop = Number(slStopPrice);
    const newSlLimit =
      slLimitPrice !== undefined && slLimitPrice !== ''
        ? Number(slLimitPrice)
        : Number((newSlStop * 0.998).toFixed(8));

    if (!pair) throw new Error('Debes indicar el par Spot.');
    if (!Number.isFinite(newTp) || newTp <= 0) throw new Error('Precio TP invalido.');
    if (!Number.isFinite(newSlStop) || newSlStop <= 0) throw new Error('Precio SL activador invalido.');
    if (!Number.isFinite(newSlLimit) || newSlLimit <= 0 || newSlLimit >= newSlStop) {
      throw new Error('El SL limite debe ser menor al SL activador.');
    }

    const [filters, livePrice] = await Promise.all([
      exchange.getSymbolFilters(pair),
      exchange.getTickerPrice(pair),
    ]);

    if (newTp <= livePrice) {
      throw new Error(`El nuevo TP (${newTp}) debe estar POR ENCIMA del precio actual (${livePrice}).`);
    }
    if (newSlStop >= livePrice) {
      throw new Error(`El nuevo SL activador (${newSlStop}) debe estar POR DEBAJO del precio actual (${livePrice}).`);
    }

    const tpStr = exchange.formatByStep(newTp, filters.tickSize);
    const slStopStr = exchange.formatByStep(newSlStop, filters.tickSize);
    const slLimitStr = exchange.formatByStep(newSlLimit, filters.tickSize);
    if (Number(slLimitStr) >= Number(slStopStr)) {
      throw new Error(`Tras redondear al tickSize (${filters.tickSize}), el SL limite quedo >= activador.`);
    }

    const estQty = Number(quantity) > 0 ? Number(quantity) : 0;
    if (estQty > 0 && estQty * Number(slLimitStr) < filters.minNotional) {
      throw new Error(
        `El total al precio SL límite (${(estQty * Number(slLimitStr)).toFixed(4)} USDT) queda bajo MIN_NOTIONAL (${filters.minNotional}). No se canceló la OCO actual.`
      );
    }

    const open = await exchange.getOpenOrders(pair);
    for (const o of open) {
      if (o.side === 'SELL') {
        try {
          await exchange.cancelOrder(pair, o.orderId);
        } catch (err) {
          logger.warn(`No se pudo cancelar orden ${o.orderId}: ${err.message}`);
        }
      }
    }

    await sleep(350);
    const freeBase = await exchange.getFreeBalance(filters.baseAsset);
    const desiredQty = Number(quantity) > 0 ? Math.min(Number(quantity), freeBase) : freeBase;
    const sellQtyStr = exchange.formatByStep(desiredQty, filters.stepSize);
    if (Number(sellQtyStr) <= 0 || Number(sellQtyStr) < filters.minQty) {
      throw new Error(`Saldo libre insuficiente (${sellQtyStr} ${filters.baseAsset}) tras cancelar la OCO anterior.`);
    }

    let ocoResult = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= config.ocoMaxRetries; attempt += 1) {
      try {
        ocoResult = await exchange.placeOcoSellOrder({
          symbol: pair,
          quantity: sellQtyStr,
          tpPrice: tpStr,
          slStopPrice: slStopStr,
          slLimitPrice: slLimitStr,
          listClientOrderId: makeClientId('edit'),
        });
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < config.ocoMaxRetries) await sleep(1000 * attempt);
      }
    }

    if (!ocoResult) {
      const critMsg =
        `POSICIÓN DESCUBIERTA en ${pair}: se canceló la OCO anterior pero falló la nueva tras ${config.ocoMaxRetries} intentos. ` +
        `Cantidad libre sin protección: ${sellQtyStr} ${filters.baseAsset}. Usa "Proteger OCO" de inmediato.`;
      logger.error(critMsg);
      await notifier.enviarAlerta(`🚨 ALERTA CRÍTICA: ${pair} SIN OCO`, critMsg);
      throw new Error(`${critMsg} (${lastErr ? lastErr.message : ''})`);
    }

    logger.registrarEvento({
      par: pair,
      order_id: ocoResult.orderListId || '',
      tipo: 'OCO',
      lado: 'SELL',
      precio: tpStr,
      cantidad: sellQtyStr,
      total_usdt: (Number(sellQtyStr) * livePrice).toFixed(4),
      estado: 'NEW',
      nota: `OCO editada | TP=${tpStr} | SL=${slStopStr}/${slLimitStr}`,
    });

    await notifier.enviarAlerta(
      `✏️ OCO actualizada: ${pair}`,
      `OCO #${ocoResult.orderListId}\n🎯 TP: <code>${tpStr}</code>\n🛡️ SL: <code>${slStopStr} / ${slLimitStr}</code>`,
      { rawHtml: true }
    );

    return {
      symbol: pair,
      ocoOrderListId: ocoResult.orderListId,
      quantity: sellQtyStr,
      tpPrice: tpStr,
      slStopPrice: slStopStr,
      slLimitPrice: slLimitStr,
    };
  } finally {
    inFlight = false;
  }
}

module.exports = {
  ejecutarOperacion,
  protegerConOco,
  moverSlABreakEven,
  editarOcoCompleta,
  cierreEmergenciaMercado,
  calcularMetricasNetas,
  isKillSwitchActive,
  setKillSwitch,
  isBusy,
};
