/**
 * Motor de "Contexto de entrada" (SOLO INFORMATIVO — NO genera ordenes ni señales autonomas).
 * Evalua sobre VELA CERRADA (anti-ruido) e incluye:
 *  - Posicion en el rango reciente (50 velas)
 *  - EMA 20 / EMA 50 y distancia porcentual
 *  - RSI (14) suavizado (Wilder)
 *  - ATR (14) en precio y en porcentaje (%)
 *  - Volumen relativo (vs. promedio de 20 velas)
 *  - Confluencia multi-temporalidad (3 TFs: actual + 1h + 4h)
 *  - Soportes y resistencias cercanos (swing highs / swing lows)
 *  - Spread y presion compradora del Order Book (opcional)
 *  - Sugerencia orientativa de Stop Loss basada en volatilidad (ATR)
 */

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function calcEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = 0;
  for (let i = 0; i < period; i += 1) ema += values[i];
  ema /= period;
  for (let i = period; i < values.length; i += 1) ema = values[i] * k + ema * (1 - k);
  return ema;
}

function calcRSI(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (diff >= 0 ? diff : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function calcATR(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i += 1) {
    const cur = candles[i];
    const prev = candles[i - 1];
    trs.push(
      Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close)
      )
    );
  }
  let atr = 0;
  for (let i = 0; i < period; i += 1) atr += trs[i];
  atr /= period;
  for (let i = period; i < trs.length; i += 1) atr = (atr * (period - 1) + trs[i]) / period;
  return atr;
}

function inferTrend(candles) {
  if (!Array.isArray(candles) || candles.length < 50) {
    return { label: 'N/A', ema20: null, ema50: null };
  }
  const closes = candles.map((c) => c.close);
  const last = closes[closes.length - 1];
  const ema20 = calcEMA(closes, 20);
  const ema50 = calcEMA(closes, 50);
  if (last > ema20 && ema20 > ema50) return { label: 'Alcista', ema20, ema50 };
  if (last < ema20 && ema20 < ema50) return { label: 'Bajista', ema20, ema50 };
  return { label: 'Lateral', ema20, ema50 };
}

/**
 * Detecta el soporte cercano mas alto debajo del precio y la resistencia mas cercana arriba.
 */
function findNearbySupportResistance(candles, currentPrice, wing = 2) {
  const slice = candles.slice(-Math.min(120, candles.length));
  const supports = [];
  const resistances = [];

  for (let i = wing; i < slice.length - wing; i += 1) {
    const cur = slice[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - wing; j <= i + wing; j += 1) {
      if (j === i) continue;
      if (slice[j].high >= cur.high) isHigh = false;
      if (slice[j].low <= cur.low) isLow = false;
    }
    if (isLow && cur.low < currentPrice) supports.push(cur.low);
    if (isHigh && cur.high > currentPrice) resistances.push(cur.high);
  }

  const support = supports.length > 0 ? Math.max(...supports) : null;
  const resistance = resistances.length > 0 ? Math.min(...resistances) : null;

  return {
    support,
    resistance,
    supportDistPct:
      support !== null && currentPrice > 0
        ? Number((((currentPrice - support) / currentPrice) * 100).toFixed(2))
        : null,
    resistanceDistPct:
      resistance !== null && currentPrice > 0
        ? Number((((resistance - currentPrice) / currentPrice) * 100).toFixed(2))
        : null,
  };
}

/**
 * Calcula el contexto informativo completo para un par y temporalidad.
 */
function analyzeEntryContext({
  symbol,
  interval,
  candles,
  htfInterval = '1h',
  htfCandles = null,
  htf2Interval = '4h',
  htf2Candles = null,
  orderBook = null,
}) {
  if (!Array.isArray(candles) || candles.length < 35) {
    return {
      symbol,
      interval,
      available: false,
      message: 'Se necesitan al menos 35 velas históricas para calcular contexto.',
    };
  }

  // Evaluar sobre ultima VELA CERRADA para evitar falsas alarmas por mechas en formacion
  const livePrice = candles[candles.length - 1].close;
  const closed = candles.length > 35 ? candles.slice(0, -1) : candles;
  const closes = closed.map((c) => c.close);
  const evalPrice = closes[closes.length - 1];

  // Rango reciente (50 velas cerradas)
  const lookback = closed.slice(-Math.min(50, closed.length));
  let rangeHigh = -Infinity;
  let rangeLow = Infinity;
  for (const c of lookback) {
    if (c.high > rangeHigh) rangeHigh = c.high;
    if (c.low < rangeLow) rangeLow = c.low;
  }
  const rangeSpan = rangeHigh - rangeLow;
  const rangePosPct = rangeSpan > 0 ? clamp(((livePrice - rangeLow) / rangeSpan) * 100, 0, 100) : 50;

  // Indicadores base sobre velas cerradas
  const curTrend = inferTrend(closed);
  const htf1Trend = inferTrend(htfCandles && htfCandles.length > 50 ? htfCandles.slice(0, -1) : htfCandles || []);
  const htf2Trend = inferTrend(htf2Candles && htf2Candles.length > 50 ? htf2Candles.slice(0, -1) : htf2Candles || []);

  const ema20 = calcEMA(closes, 20);
  const ema50 = calcEMA(closes, 50);
  const distEma20Pct = ema20 ? ((livePrice - ema20) / ema20) * 100 : null;
  const rsi14 = calcRSI(closes, 14);
  const atr14 = calcATR(closed, 14);
  const atrPct = atr14 && evalPrice > 0 ? (atr14 / evalPrice) * 100 : 0.6;

  // Volumen relativo (ultima vela cerrada vs 20 anteriores)
  const volSlice = closed.slice(-21, -1);
  const avgVol =
    volSlice.length > 0
      ? volSlice.reduce((s, c) => s + Number(c.volume || 0), 0) / volSlice.length
      : 0;
  const lastVol = Number(closed[closed.length - 1].volume || 0);
  const relVol = avgVol > 0 ? lastVol / avgVol : 1;

  // Soportes y resistencias cercanos
  const sr = findNearbySupportResistance(closed, livePrice, 2);

  // Confluencia 3 temporalidades
  const tfList = [
    { tf: interval, trend: curTrend.label },
    { tf: htfInterval, trend: htf1Trend.label },
    { tf: htf2Interval, trend: htf2Trend.label },
  ];
  const validTfs = tfList.filter((t) => t.trend !== 'N/A');
  const bullishCount = validTfs.filter((t) => t.trend === 'Alcista').length;
  const bearishCount = validTfs.filter((t) => t.trend === 'Bajista').length;
  const confluenceLabel =
    validTfs.length > 0
      ? `${bullishCount}/${validTfs.length} alcistas`
      : 'N/A';

  // --- Puntuacion orientativa (0-100) y observaciones ---
  const baseScore = 50;
  let score = baseScore;
  const notes = [];
  const factors = [];
  const addFactor = (key, label, impact, detail) => {
    score += impact;
    const kind = impact > 0 ? 'pro' : impact < 0 ? 'con' : 'neutral';
    factors.push({ key, label, impact, kind, detail });
    notes.push(detail);
  };

  if (rangePosPct <= 30) {
    addFactor(
      'range',
      'Rango 50v bajo',
      14,
      `Cerca de soporte reciente (${rangePosPct.toFixed(0)}% del rango de ${lookback.length} velas cerradas).`
    );
  } else if (rangePosPct >= 80) {
    addFactor(
      'range',
      'Rango 50v alto',
      -16,
      `Cerca del techo reciente (${rangePosPct.toFixed(0)}% del rango): riesgo de comprar extendido.`
    );
  } else {
    addFactor(
      'range',
      'Rango 50v medio',
      0,
      `En zona media del rango reciente (${rangePosPct.toFixed(0)}%).`
    );
  }

  if (rsi14 !== null) {
    if (rsi14 < 35) {
      addFactor(
        'rsi',
        'RSI enfriado',
        12,
        `RSI(14) en enfriamiento (${rsi14.toFixed(1)}). Ojo: en caída fuerte puede seguir bajando.`
      );
    } else if (rsi14 > 70) {
      addFactor(
        'rsi',
        'RSI sobrecompra',
        -18,
        `RSI(14) en sobrecompra (${rsi14.toFixed(1)}): posible retroceso corto.`
      );
    } else if (rsi14 >= 45 && rsi14 <= 62) {
      addFactor(
        'rsi',
        'RSI equilibrado',
        6,
        `RSI(14) equilibrado (${rsi14.toFixed(1)}).`
      );
    } else {
      factors.push({
        key: 'rsi',
        label: 'RSI neutral',
        impact: 0,
        kind: 'neutral',
        detail: `RSI(14) en ${rsi14.toFixed(1)} (sin aporte extra; suma entre 45–62 o <35, resta >70).`,
      });
    }
  }

  if (distEma20Pct !== null) {
    if (distEma20Pct > 2.0) {
      addFactor(
        'ema20',
        'Estirado sobre EMA20',
        -12,
        `Estirado +${distEma20Pct.toFixed(2)}% sobre EMA20: un offset LIMIT puede dar mejor entrada.`
      );
    } else if (distEma20Pct < -2.5) {
      addFactor(
        'ema20',
        'Bajo EMA20',
        -4,
        `Muy por debajo de EMA20 (${distEma20Pct.toFixed(2)}%): confirmar estabilidad.`
      );
    } else {
      addFactor(
        'ema20',
        'Cerca de EMA20',
        5,
        `Cerca de EMA20 (${distEma20Pct >= 0 ? '+' : ''}${distEma20Pct.toFixed(2)}%).`
      );
    }
  }

  // Confluencia 3TF
  if (validTfs.length >= 2 && bullishCount === validTfs.length) {
    addFactor(
      '3tf',
      'Confluencia 3TF alcista',
      16,
      `Confluencia fuerte: ${confluenceLabel} (${tfList.map((t) => `${t.tf}:${t.trend}`).join(' · ')}).`
    );
  } else if (bullishCount >= 2) {
    addFactor(
      '3tf',
      'Mayoría alcista 3TF',
      10,
      `Mayoría alcista: ${confluenceLabel} (${htfInterval}:${htf1Trend.label}, ${htf2Interval}:${htf2Trend.label}).`
    );
  } else if (bearishCount >= 2) {
    addFactor(
      '3tf',
      'Mayoría bajista 3TF',
      -14,
      `Mayoría bajista (${bearishCount}/${validTfs.length}): una compra iría contra tendencia.`
    );
  }

  // Soportes/resistencias cercanos
  if (sr.resistanceDistPct !== null && sr.resistanceDistPct < 0.7) {
    addFactor(
      'sr_res',
      'Resistencia muy cerca',
      -8,
      `Resistencia muy cerca (+${sr.resistanceDistPct}%): espacio corto antes de techo.`
    );
  }
  if (sr.supportDistPct !== null && sr.supportDistPct <= 0.8) {
    addFactor(
      'sr_sup',
      'Soporte cercano',
      6,
      `Soporte cercano (-${sr.supportDistPct}%).`
    );
  }

  // Order book (spread + presion)
  if (orderBook) {
    if (orderBook.spreadPct > 0.08) {
      addFactor(
        'spread',
        'Spread amplio',
        -6,
        `Spread amplio (${orderBook.spreadPct}%): baja liquidez momentánea.`
      );
    }
    if (orderBook.buyPressurePct >= 62) {
      addFactor(
        'orderbook',
        'Presión compradora',
        5,
        `Presión compradora en libro (${orderBook.buyPressurePct}% bids).`
      );
    } else if (orderBook.buyPressurePct <= 38) {
      addFactor(
        'orderbook',
        'Presión vendedora',
        -5,
        `Presión vendedora en libro (${(100 - orderBook.buyPressurePct).toFixed(1)}% asks).`
      );
    }
  }

  // Volatilidad y SL sugerido
  const slTriggerSuggestedPct = Number(clamp(atrPct * 1.8, 0.8, 5.0).toFixed(2));
  const slMargin = Math.max(0.15, atrPct * 0.35);
  const slLimitSuggestedPct = Number((slTriggerSuggestedPct + slMargin).toFixed(2));
  const tpSuggestedPct = Number(clamp(slTriggerSuggestedPct * 1.8, 1.5, 10.0).toFixed(2));

  let volatilityLevel = 'Moderada';
  if (atrPct >= 1.2) {
    volatilityLevel = 'Alta';
    addFactor(
      'atr',
      'Volatilidad alta',
      -8,
      `Volatilidad alta (ATR ${atrPct.toFixed(2)}%): conviene ampliar el Stop Loss.`
    );
  } else if (atrPct <= 0.35) {
    volatilityLevel = 'Baja';
  }

  if (relVol >= 1.6) {
    notes.push(`Volumen activo (${relVol.toFixed(2)}× sobre promedio de 20 velas).`);
    factors.push({
      key: 'vol',
      label: 'Volumen activo',
      impact: 0,
      kind: 'neutral',
      detail: `Volumen activo (${relVol.toFixed(2)}× sobre promedio de 20 velas).`,
    });
  }

  // Advertencia especifica: zona extendida con volumen bajo (posible agotamiento)
  const extendedLowVolWarning = rangePosPct > 85 && relVol < 0.7;
  if (extendedLowVolWarning) {
    addFactor(
      'ext_low_vol',
      'Extendido + vol. bajo',
      -10,
      `⚠️ Zona extendida (${rangePosPct.toFixed(0)}%) con volumen bajo (${relVol.toFixed(2)}×): posible agotamiento o ruptura falsa.`
    );
  }

  score = Math.round(clamp(score, 0, 100));

  let statusLabel = 'Neutral';
  let statusTone = 'neutral';
  if (atrPct >= 1.2) {
    statusLabel = 'Alta volatilidad';
    statusTone = 'warn';
  } else if (score >= 65) {
    statusLabel = 'Favorable';
    statusTone = 'ok';
  } else if (score <= 38) {
    statusLabel = 'Extendido / Riesgo';
    statusTone = 'err';
  }

  return {
    symbol,
    interval,
    htfInterval,
    htf2Interval,
    available: true,
    closedCandleUsed: true,
    lastPrice: livePrice,
    baseScore,
    thresholds: { favorable: 65, risk: 38, highAtrPct: 1.2 },
    score,
    statusLabel,
    statusTone,
    volatilityLevel,
    factors,
    pros: factors.filter((f) => f.impact > 0),
    cons: factors.filter((f) => f.impact < 0),
    metrics: {
      rangePosPct: Number(rangePosPct.toFixed(1)),
      rangeHigh,
      rangeLow,
      rsi14: rsi14 !== null ? Number(rsi14.toFixed(1)) : null,
      atr14: atr14 !== null ? Number(atr14.toFixed(4)) : null,
      atrPct: Number(atrPct.toFixed(2)),
      ema20,
      ema50,
      distEma20Pct: distEma20Pct !== null ? Number(distEma20Pct.toFixed(2)) : null,
      relVol: Number(relVol.toFixed(2)),
      curTrend: curTrend.label,
      htfTrend: htf1Trend.label,
      htf2Trend: htf2Trend.label,
      confluenceLabel,
      support: sr.support,
      resistance: sr.resistance,
      supportDistPct: sr.supportDistPct,
      resistanceDistPct: sr.resistanceDistPct,
      spreadPct: orderBook ? orderBook.spreadPct : null,
      buyPressurePct: orderBook ? orderBook.buyPressurePct : null,
    },
    suggestion: {
      slTriggerPct: slTriggerSuggestedPct,
      slLimitPct: slLimitSuggestedPct,
      tpPct: tpSuggestedPct,
      note: `Basado en 1.8× ATR (${atrPct.toFixed(2)}%) sobre velas cerradas.`,
      quickWin: (() => {
        const qSl = Number(clamp(atrPct * 1.25, 0.75, 1.35).toFixed(2));
        const qSlLim = Number((qSl + 0.15).toFixed(2));
        const qTp = Number(clamp(Math.max(qSl * 1.25, 1.0), 1.0, 1.8).toFixed(2));
        return {
          slTriggerPct: qSl,
          slLimitPct: qSlLim,
          tpPct: qTp,
          note: 'Enfoque pequeñas victorias (R:R equilibrado ≥1.25): meta corta sin dejar un SL más grande que tu TP.',
        };
      })(),
    },
    notes,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Simulador historico sobre velas cerradas (SOLO LECTURA — no opera ni toca bitacora).
 * Evalua entradas simuladas con TP/SL real y comisiones ida/vuelta (conservador: si en
 * una misma vela tocan TP y SL, cuenta SL primero). Tambien compara el rendimiento por
 * rango de score (50-64 Neutral, 65-74 Favorable, 75+ Muy favorable).
 */
function runContextBacktest({
  symbol,
  interval,
  candles,
  horizonBars = 16,
  minScore = 65,
  tpPct = 2.5,
  slPct = 1.2,
  feePct = 0.1,
}) {
  if (!Array.isArray(candles) || candles.length < 70 + horizonBars) {
    return {
      symbol,
      interval,
      available: false,
      message: `Se necesitan al menos ${70 + horizonBars} velas para simular.`,
    };
  }

  const safeTp = Math.max(0.2, Number(tpPct) || 2.5);
  const safeSl = Math.max(0.2, Number(slPct) || 1.2);
  const roundTripFeePct = Math.max(0, Number(feePct) || 0) * 2;
  const stepGap = Math.max(4, Math.floor(horizonBars / 2));

  const simulateFrom = (i, score) => {
    const entry = candles[i].close;
    const tpPrice = entry * (1 + safeTp / 100);
    const slPrice = entry * (1 - safeSl / 100);
    let minLow = entry;
    let maxHigh = entry;
    let outcome = 'TIME';
    let exitPrice = candles[i + horizonBars].close;
    let barsHeld = horizonBars;

    for (let j = i + 1; j <= i + horizonBars; j += 1) {
      const b = candles[j];
      if (b.low < minLow) minLow = b.low;
      if (b.high > maxHigh) maxHigh = b.high;
      // Regla conservadora: si ambos tocan en la misma vela, cuenta SL
      if (b.low <= slPrice) {
        outcome = 'SL';
        exitPrice = slPrice;
        barsHeld = j - i;
        break;
      }
      if (b.high >= tpPrice) {
        outcome = 'TP';
        exitPrice = tpPrice;
        barsHeld = j - i;
        break;
      }
    }

    const grossPct = ((exitPrice - entry) / entry) * 100;
    const netPct = grossPct - roundTripFeePct;
    return {
      openTime: candles[i].openTime || candles[i].time || null,
      score,
      entry,
      exit: Number(exitPrice.toFixed(6)),
      outcome,
      barsHeld,
      retPct: Number(netPct.toFixed(2)),
      maxDrawdownPct: Number((((minLow - entry) / entry) * 100).toFixed(2)),
      maxGainPct: Number((((maxHigh - entry) / entry) * 100).toFixed(2)),
    };
  };

  const summarize = (list) => {
    const total = list.length;
    if (!total) {
      return {
        total: 0, tpHits: 0, slHits: 0, timeHits: 0,
        winRatePct: null, avgRetPct: null, avgDrawdownPct: null,
        avgMaxGainPct: null, profitFactor: null,
      };
    }
    const wins = list.filter((e) => e.retPct > 0);
    const losses = list.filter((e) => e.retPct <= 0);
    const sumWin = wins.reduce((s, e) => s + e.retPct, 0);
    const sumLoss = Math.abs(losses.reduce((s, e) => s + e.retPct, 0));
    return {
      total,
      tpHits: list.filter((e) => e.outcome === 'TP').length,
      slHits: list.filter((e) => e.outcome === 'SL').length,
      timeHits: list.filter((e) => e.outcome === 'TIME').length,
      wins: wins.length,
      winRatePct: Math.round((wins.length / total) * 100),
      avgRetPct: Number((list.reduce((s, e) => s + e.retPct, 0) / total).toFixed(2)),
      avgDrawdownPct: Number((list.reduce((s, e) => s + e.maxDrawdownPct, 0) / total).toFixed(2)),
      avgMaxGainPct: Number((list.reduce((s, e) => s + e.maxGainPct, 0) / total).toFixed(2)),
      profitFactor: sumLoss > 0 ? Number((sumWin / sumLoss).toFixed(2)) : (sumWin > 0 ? 9.99 : null),
    };
  };

  const events = [];
  const allBucketSamples = {
    '50-64': [],
    '65-74': [],
    '75+': [],
  };
  let lastTriggerIdx = -horizonBars;
  const lastBucketIdx = { '50-64': -horizonBars, '65-74': -horizonBars, '75+': -horizonBars };

  const startIdx = 60;
  const endIdx = candles.length - horizonBars - 1;

  for (let i = startIdx; i <= endIdx; i += 1) {
    const slice = candles.slice(Math.max(0, i - 120), i + 1);
    const ctx = analyzeEntryContext({ symbol, interval, candles: slice });
    if (!ctx || !ctx.available || ctx.volatilityLevel === 'Alta') continue;

    // Registro por rango de score para comparar efectividad real
    const bKey = ctx.score >= 75 ? '75+' : ctx.score >= 65 ? '65-74' : ctx.score >= 50 ? '50-64' : null;
    if (bKey && i - lastBucketIdx[bKey] >= stepGap) {
      allBucketSamples[bKey].push(simulateFrom(i, ctx.score));
      lastBucketIdx[bKey] = i;
    }

    if (ctx.score >= minScore && i - lastTriggerIdx >= stepGap) {
      events.push(simulateFrom(i, ctx.score));
      lastTriggerIdx = i;
    }
  }

  const s = summarize(events);
  const firstTime = candles[0].openTime || null;
  const lastTime = candles[candles.length - 1].openTime || null;

  return {
    symbol,
    interval,
    available: true,
    candlesTested: candles.length,
    rangeStart: firstTime ? new Date(firstTime).toISOString() : null,
    rangeEnd: lastTime ? new Date(lastTime).toISOString() : null,
    horizonBars,
    minScore,
    tpPct: safeTp,
    slPct: safeSl,
    feeRoundTripPct: Number(roundTripFeePct.toFixed(3)),
    totalEvents: s.total,
    wins: s.wins || 0,
    tpHits: s.tpHits,
    slHits: s.slHits,
    timeHits: s.timeHits,
    winRatePct: s.winRatePct,
    avgRetPct: s.avgRetPct,
    avgDrawdownPct: s.avgDrawdownPct,
    avgMaxGainPct: s.avgMaxGainPct,
    profitFactor: s.profitFactor,
    buckets: {
      '50-64': summarize(allBucketSamples['50-64']),
      '65-74': summarize(allBucketSamples['65-74']),
      '75+': summarize(allBucketSamples['75+']),
    },
    recentEvents: events.slice(-8).reverse(),
  };
}

/**
 * Contexto de entrada especializado para Futuros USDS-M segun el estilo:
 *  - mode='normal': intradia/swing (15m + 1h + 4h), peso en tendencia, rango, funding y S/R.
 *  - mode='scalping': rapido (5m + 15m + 1h), peso en spread, volumen activo, ATR operable y alineacion corta.
 * Ambos devuelven desglose transparente (base 50 + factors/pros/cons) y sugerencia TP/SL acorde.
 */
function analyzeFuturesContext({
  symbol,
  interval = '15m',
  mode = 'normal',
  candles,
  htfCandles = null,
  htf2Candles = null,
  htfInterval = null,
  htf2Interval = null,
  orderBook = null,
  premium = null,
}) {
  const isScalp = String(mode || '').toLowerCase() === 'scalping';
  const tf1 = htfInterval || (isScalp ? '15m' : '1h');
  const tf2 = htf2Interval || (isScalp ? '1h' : '4h');

  const base = analyzeEntryContext({
    symbol,
    interval,
    candles,
    htfInterval: tf1,
    htfCandles,
    htf2Interval: tf2,
    htf2Candles,
    orderBook,
  });
  if (!base || !base.available) return base;

  const m = base.metrics;
  const factors = [...(base.factors || [])];
  let score = base.score;
  const fundingPct = premium ? Number(premium.lastFundingPct || 0) : 0;
  const spreadPct = orderBook ? Number(orderBook.spreadPct || 0) : Number(m.spreadPct || 0);

  const pushAdj = (key, label, impact, detail) => {
    score += impact;
    factors.push({ key, label, impact, kind: impact > 0 ? 'pro' : impact < 0 ? 'con' : 'neutral', detail });
  };

  if (isScalp) {
    // Reglas estrictas de Scalping 5m
    if (spreadPct <= 0.02) {
      pushAdj('sc_spread', 'Spread muy bajo', 8, `Spread excelente (${spreadPct.toFixed(3)}%) para entradas cortas Maker.`);
    } else if (spreadPct >= 0.04) {
      pushAdj('sc_spread', 'Spread alto (scalp)', -14, `Spread amplio (${spreadPct.toFixed(3)}%): erosiona el margen en scalping.`);
    }

    if (m.atrPct >= 0.15 && m.atrPct <= 0.75) {
      pushAdj('sc_atr', 'Volatilidad ideal scalp', 6, `ATR(${interval}) ${m.atrPct}%: rango sano para metas cortas sin ruido extremo.`);
    } else if (m.atrPct < 0.15) {
      pushAdj('sc_atr', 'Mercado muy quieto', -10, `ATR(${interval}) ${m.atrPct}%: poco movimiento para alcanzar TP antes de comisiones.`);
    } else if (m.atrPct > 0.90) {
      pushAdj('sc_atr', 'Mechas peligrosas', -14, `ATR(${interval}) ${m.atrPct}%: demasiado volátil para SL corto de scalping.`);
    }

    if (m.relVol >= 1.2) {
      pushAdj('sc_vol', 'Volumen activo', 7, `Volumen ${m.relVol}× facilita ejecuciones limpias LIMIT Maker.`);
    } else if (m.relVol < 0.65) {
      pushAdj('sc_vol', 'Volumen muy bajo', -8, `Volumen ${m.relVol}×: riesgo de falsas rupturas o quedar lateral.`);
    }

    if (m.curTrend === 'Lateral') {
      pushAdj('sc_chop', 'Mercado lateral (chop)', -12, `Sin dirección clara en ${interval}: el scalping suele desgastarse en rangos.`);
    }

    if (Math.abs(fundingPct) >= 0.05) {
      pushAdj('sc_fund', 'Funding elevado', -6, `Funding ${fundingPct}% alto para la dirección saturada.`);
    }
  } else {
    // Reglas adicionales de Futuros Normal (intradia / swing)
    if (Math.abs(fundingPct) >= 0.08) {
      pushAdj('fn_fund', 'Funding extremo', -14, `Funding ${fundingPct}%/8h: drenaje fuerte si mantienes la posición.`);
    } else if (Math.abs(fundingPct) >= 0.05) {
      pushAdj('fn_fund', 'Funding elevado', -6, `Funding ${fundingPct}%/8h: vigila el costo por mantener abierta.`);
    } else if (Math.abs(fundingPct) <= 0.015) {
      pushAdj('fn_fund', 'Funding saludable', 4, `Funding bajo (${fundingPct}%/8h): costo de mantenimiento mínimo.`);
    }
  }

  score = Math.round(clamp(score, 0, 100));

  let statusLabel = 'Neutral';
  let statusTone = 'neutral';
  if (isScalp && (m.atrPct > 0.90 || spreadPct >= 0.04)) {
    statusLabel = 'No apto scalp';
    statusTone = 'err';
  } else if (!isScalp && m.atrPct >= 1.2) {
    statusLabel = 'Alta volatilidad';
    statusTone = 'warn';
  } else if (score >= 65) {
    statusLabel = isScalp ? 'Scalp favorable' : 'Favorable';
    statusTone = 'ok';
  } else if (score <= 38) {
    statusLabel = 'Extendido / Riesgo';
    statusTone = 'err';
  }

  const slPct = isScalp
    ? Number(clamp(m.atrPct * 1.25, 0.65, 1.5).toFixed(2))
    : Number(clamp(m.atrPct * 1.6, 0.8, 3.5).toFixed(2));
  const tpPct = isScalp
    ? Number(clamp(Math.max(slPct * 1.55, 1.0), 1.0, 2.4).toFixed(2))
    : Number(clamp(Math.max(slPct * 1.6, 1.2), 1.2, 6.0).toFixed(2));

  return {
    ...base,
    mode: isScalp ? 'scalping' : 'normal',
    modeLabel: isScalp ? 'Scalping 5m (5m / 15m / 1h)' : 'Futuros normal (15m / 1h / 4h)',
    score,
    statusLabel,
    statusTone,
    factors,
    pros: factors.filter((f) => f.impact > 0),
    cons: factors.filter((f) => f.impact < 0),
    notes: factors.filter((f) => f.impact !== 0).map((f) => `${f.impact > 0 ? `+${f.impact}` : f.impact} ${f.label}: ${f.detail}`),
    suggestion: {
      ...base.suggestion,
      slTriggerPct: slPct,
      slLimitPct: Number((slPct + 0.12).toFixed(2)),
      tpPct,
      note: isScalp
        ? `Scalping: SL 1.25× ATR(${interval}) · TP ≥1.55× SL · usar LIMIT Maker (0.02%).`
        : `Normal: SL 1.6× ATR(${interval}) · TP ≥1.6× SL · ISOLATED 2×–3×.`,
    },
  };
}

module.exports = {
  analyzeEntryContext,
  analyzeFuturesContext,
  runContextBacktest,
  findNearbySupportResistance,
  inferTrend,
  calcEMA,
  calcRSI,
  calcATR,
};
