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
  let score = 50;
  const notes = [];

  if (rangePosPct <= 30) {
    score += 14;
    notes.push(`Cerca de soporte reciente (${rangePosPct.toFixed(0)}% del rango de ${lookback.length} velas cerradas).`);
  } else if (rangePosPct >= 80) {
    score -= 16;
    notes.push(`Cerca del techo reciente (${rangePosPct.toFixed(0)}% del rango): riesgo de comprar extendido.`);
  } else {
    notes.push(`En zona media del rango reciente (${rangePosPct.toFixed(0)}%).`);
  }

  if (rsi14 !== null) {
    if (rsi14 < 35) {
      score += 12;
      notes.push(`RSI(14) en enfriamiento (${rsi14.toFixed(1)}). Ojo: en caída fuerte puede seguir bajando.`);
    } else if (rsi14 > 70) {
      score -= 18;
      notes.push(`RSI(14) en sobrecompra (${rsi14.toFixed(1)}): posible retroceso corto.`);
    } else if (rsi14 >= 45 && rsi14 <= 62) {
      score += 6;
      notes.push(`RSI(14) equilibrado (${rsi14.toFixed(1)}).`);
    }
  }

  if (distEma20Pct !== null) {
    if (distEma20Pct > 2.0) {
      score -= 12;
      notes.push(`Estirado +${distEma20Pct.toFixed(2)}% sobre EMA20: un offset LIMIT puede dar mejor entrada.`);
    } else if (distEma20Pct < -2.5) {
      score -= 4;
      notes.push(`Muy por debajo de EMA20 (${distEma20Pct.toFixed(2)}%): confirmar estabilidad.`);
    } else {
      score += 5;
      notes.push(`Cerca de EMA20 (${distEma20Pct >= 0 ? '+' : ''}${distEma20Pct.toFixed(2)}%).`);
    }
  }

  // Confluencia 3TF
  if (validTfs.length >= 2 && bullishCount === validTfs.length) {
    score += 16;
    notes.push(`Confluencia fuerte: ${confluenceLabel} (${tfList.map((t) => `${t.tf}:${t.trend}`).join(' · ')}).`);
  } else if (bullishCount >= 2) {
    score += 10;
    notes.push(`Mayoría alcista: ${confluenceLabel} (${htfInterval}:${htf1Trend.label}, ${htf2Interval}:${htf2Trend.label}).`);
  } else if (bearishCount >= 2) {
    score -= 14;
    notes.push(`Mayoría bajista (${bearishCount}/${validTfs.length}): una compra iría contra tendencia.`);
  }

  // Soportes/resistencias cercanos
  if (sr.resistanceDistPct !== null && sr.resistanceDistPct < 0.7) {
    score -= 8;
    notes.push(`Resistencia muy cerca (+${sr.resistanceDistPct}%): espacio corto antes de techo.`);
  }
  if (sr.supportDistPct !== null && sr.supportDistPct <= 0.8) {
    score += 6;
    notes.push(`Soporte cercano (-${sr.supportDistPct}%).`);
  }

  // Order book (spread + presion)
  if (orderBook) {
    if (orderBook.spreadPct > 0.08) {
      score -= 6;
      notes.push(`Spread amplio (${orderBook.spreadPct}%): baja liquidez momentánea.`);
    }
    if (orderBook.buyPressurePct >= 62) {
      score += 5;
      notes.push(`Presión compradora en libro (${orderBook.buyPressurePct}% bids).`);
    } else if (orderBook.buyPressurePct <= 38) {
      score -= 5;
      notes.push(`Presión vendedora en libro (${(100 - orderBook.buyPressurePct).toFixed(1)}% asks).`);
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
    score -= 8;
    notes.push(`Volatilidad alta (ATR ${atrPct.toFixed(2)}%): conviene ampliar el Stop Loss.`);
  } else if (atrPct <= 0.35) {
    volatilityLevel = 'Baja';
  }

  if (relVol >= 1.6) {
    notes.push(`Volumen activo (${relVol.toFixed(2)}× sobre promedio de 20 velas).`);
  }

  // Advertencia especifica: zona extendida con volumen bajo (posible agotamiento)
  const extendedLowVolWarning = rangePosPct > 85 && relVol < 0.7;
  if (extendedLowVolWarning) {
    score -= 10;
    notes.push(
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
    score,
    statusLabel,
    statusTone,
    volatilityLevel,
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
    },
    notes,
    updatedAt: new Date().toISOString(),
  };
}

module.exports = {
  analyzeEntryContext,
  findNearbySupportResistance,
  calcEMA,
  calcRSI,
  calcATR,
};
