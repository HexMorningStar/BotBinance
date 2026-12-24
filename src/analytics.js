/**
 * Motor de "Contexto de entrada" (SOLO INFORMATIVO — NO genera ordenes ni señales autonomas).
 * Calcula metricas objetivas a partir de velas historicas ya cargadas:
 *  - Posicion en el rango reciente (50 velas)
 *  - EMA 20 / EMA 50 y distancia porcentual
 *  - RSI (14) suavizado (Wilder)
 *  - ATR (14) en precio y en porcentaje (%)
 *  - Volumen relativo (vs. promedio de 20 velas)
 *  - Tendencia en temporalidad mayor (HTF)
 *  - Sugerencia orientativa de Stop Loss basada en volatilidad (ATR)
 */

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function calcEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = 0;
  for (let i = 0; i < period; i += 1) {
    ema += values[i];
  }
  ema /= period;
  for (let i = period; i < values.length; i += 1) {
    ema = values[i] * k + ema * (1 - k);
  }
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
    const gain = diff >= 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function calcATR(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;

  const trs = [];
  for (let i = 1; i < candles.length; i += 1) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    trs.push(tr);
  }

  let atr = 0;
  for (let i = 0; i < period; i += 1) {
    atr += trs[i];
  }
  atr /= period;
  for (let i = period; i < trs.length; i += 1) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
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
 * Calcula el contexto informativo completo para un par y temporalidad.
 */
function analyzeEntryContext({ symbol, interval, candles, htfInterval, htfCandles }) {
  if (!Array.isArray(candles) || candles.length < 30) {
    return {
      symbol,
      interval,
      available: false,
      message: 'Se necesitan al menos 30 velas históricas para calcular contexto.',
    };
  }

  const closes = candles.map((c) => c.close);
  const lastPrice = closes[closes.length - 1];

  // Rango reciente (ultimas 50 velas o disponibles)
  const lookback = candles.slice(-Math.min(50, candles.length));
  let rangeHigh = -Infinity;
  let rangeLow = Infinity;
  for (const c of lookback) {
    if (c.high > rangeHigh) rangeHigh = c.high;
    if (c.low < rangeLow) rangeLow = c.low;
  }
  const rangeSpan = rangeHigh - rangeLow;
  const rangePosPct = rangeSpan > 0 ? clamp(((lastPrice - rangeLow) / rangeSpan) * 100, 0, 100) : 50;

  // EMA 20 / 50
  const ema20 = calcEMA(closes, 20);
  const ema50 = calcEMA(closes, 50);
  const distEma20Pct = ema20 ? ((lastPrice - ema20) / ema20) * 100 : null;

  // RSI 14
  const rsi14 = calcRSI(closes, 14);

  // ATR 14 (%)
  const atr14 = calcATR(candles, 14);
  const atrPct = atr14 && lastPrice > 0 ? (atr14 / lastPrice) * 100 : 0.6;

  // Volumen relativo (ultimas 20 velas cerradas)
  const volSlice = candles.slice(-21, -1);
  const avgVol =
    volSlice.length > 0
      ? volSlice.reduce((sum, c) => sum + Number(c.volume || 0), 0) / volSlice.length
      : 0;
  const lastVol = Number(candles[candles.length - 1].volume || 0);
  const relVol = avgVol > 0 ? lastVol / avgVol : 1;

  // Tendencia mayor (HTF)
  const htfTrend = inferTrend(htfCandles || []);

  // --- Puntuacion orientativa (0-100) y razones ---
  let score = 50;
  const notes = [];

  // 1. Posicion en rango reciente
  if (rangePosPct <= 30) {
    score += 14;
    notes.push(`Cerca de soporte reciente (${rangePosPct.toFixed(0)}% del rango de ${lookback.length} velas).`);
  } else if (rangePosPct >= 80) {
    score -= 16;
    notes.push(`Cerca del techo reciente (${rangePosPct.toFixed(0)}% del rango): riesgo de comprar extendido.`);
  } else {
    notes.push(`En zona media del rango reciente (${rangePosPct.toFixed(0)}%).`);
  }

  // 2. RSI 14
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
    } else {
      notes.push(`RSI(14) en ${rsi14.toFixed(1)}.`);
    }
  }

  // 3. Distancia a EMA 20
  if (distEma20Pct !== null) {
    if (distEma20Pct > 2.0) {
      score -= 12;
      notes.push(`Estirado +${distEma20Pct.toFixed(2)}% sobre EMA20: un offset LIMIT puede dar mejor entrada.`);
    } else if (distEma20Pct < -2.5) {
      score -= 4;
      notes.push(`Muy por debajo de EMA20 (${distEma20Pct.toFixed(2)}%): confirmar estabilidad antes de entrar.`);
    } else {
      score += 5;
      notes.push(`Cerca de EMA20 (${distEma20Pct >= 0 ? '+' : ''}${distEma20Pct.toFixed(2)}%).`);
    }
  }

  // 4. Tendencia en temporalidad mayor
  if (htfTrend.label === 'Alcista') {
    score += 12;
    notes.push(`Estructura en ${htfInterval} alcista (precio > EMA20 > EMA50).`);
  } else if (htfTrend.label === 'Bajista') {
    score -= 12;
    notes.push(`Estructura en ${htfInterval} bajista: una compra iría contra tendencia.`);
  } else if (htfTrend.label === 'Lateral') {
    notes.push(`Estructura en ${htfInterval} lateral.`);
  }

  // 5. Volatilidad (ATR%) y SL sugerido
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
    notes.push(`Volatilidad baja (ATR ${atrPct.toFixed(2)}%): movimientos más lentos.`);
  } else {
    notes.push(`Volatilidad moderada (ATR ${atrPct.toFixed(2)}%).`);
  }

  // 6. Volumen relativo
  if (relVol >= 1.6) {
    notes.push(`Volumen activo (${relVol.toFixed(2)}× sobre el promedio de 20 velas).`);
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
    available: true,
    lastPrice,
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
      htfTrend: htfTrend.label,
    },
    suggestion: {
      slTriggerPct: slTriggerSuggestedPct,
      slLimitPct: slLimitSuggestedPct,
      tpPct: tpSuggestedPct,
      note: `Basado en 1.8× ATR (${atrPct.toFixed(2)}%) con margen para evitar ruido normal.`,
    },
    notes,
    updatedAt: new Date().toISOString(),
  };
}

module.exports = {
  analyzeEntryContext,
  calcEMA,
  calcRSI,
  calcATR,
};
