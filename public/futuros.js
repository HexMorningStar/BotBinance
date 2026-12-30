(() => {
  const $ = (id) => document.getElementById(id);

  const state = {
    status: null,
    symbol: 'BTCUSDT',
    interval: '15m',
    contextMode: 'normal',
    side: 'LONG',
    orderType: 'LIMIT',
    leverage: 2,
    minNotional: 50,
    stepSize: '0.001',
    lastPrice: 0,
    firstOpenPrice: null,
    lastCandleCount: 0,
    showEma: localStorage.getItem('fut_show_ema') !== '0',
    lastContext: null,
    lastFundingPct: 0.01,
    lastReport: null,
    lastViability: null,
    chart: null,
    candleSeries: null,
    volumeSeries: null,
    ema20Series: null,
    ema50Series: null,
    priceLines: [],
    ws: null,
    wsReconnectTimer: null,
    restPollTimer: null,
    lastWsTickMs: 0,
    manualPreview: false,
  };

  function formatPrice(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '—';
    if (n >= 1000) return n.toFixed(2);
    if (n >= 10) return n.toFixed(3);
    if (n >= 1) return n.toFixed(4);
    return n.toFixed(6);
  }

  async function api(url, opts = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'BinanceBotUI',
      ...(opts.headers || {}),
    };
    const res = await fetch(url, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      window.location.href = '/login.html';
      throw new Error('Sesión expirada.');
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function showFeedback(msg, kind = 'info') {
    const el = $('fut-feedback');
    if (!el) return;
    el.textContent = msg;
    el.className = `alert ${kind === 'err' ? 'alert-err' : kind === 'ok' ? 'alert-ok' : 'alert-warn'}`;
    el.classList.remove('hidden');
  }

  // --- Navegacion lateral (identica a Spot) ---
  const VIEW_TITLES = {
    overview: 'Futuros USDS-M · Resumen y Operar',
    viability: 'Futuros USDS-M · Viabilidad y Riesgo',
    positions: 'Futuros USDS-M · Posiciones y Funding',
    accounting: 'Futuros USDS-M · Informe contable',
  };

  function showSection(name) {
    document.querySelectorAll('.side-link[data-section]').forEach((b) => {
      b.classList.toggle('active', b.dataset.section === name);
    });
    document.querySelectorAll('.view-section').forEach((s) => {
      s.classList.toggle('active', s.id === `view-${name}`);
    });
    if ($('view-title')) $('view-title').textContent = VIEW_TITLES[name] || 'Futuros USDS-M';
    $('sidebar')?.classList.remove('mobile-open');
    $('sidebar-backdrop')?.classList.add('hidden');
    if (name === 'accounting') loadFuturesReport();
    if (name === 'overview' && state.chart) {
      setTimeout(() => {
        const c = $('fut-chart');
        if (c && c.clientWidth > 0 && c.clientHeight > 0) {
          state.chart.applyOptions({ width: c.clientWidth, height: c.clientHeight });
        }
      }, 60);
    }
  }

  document.querySelectorAll('.side-link[data-section]').forEach((b) => {
    b.addEventListener('click', () => showSection(b.dataset.section));
  });
  $('btn-menu')?.addEventListener('click', () => {
    $('sidebar')?.classList.add('mobile-open');
    $('sidebar-backdrop')?.classList.remove('hidden');
  });
  $('btn-sidebar-close')?.addEventListener('click', () => {
    $('sidebar')?.classList.remove('mobile-open');
    $('sidebar-backdrop')?.classList.add('hidden');
  });
  $('sidebar-backdrop')?.addEventListener('click', () => {
    $('sidebar')?.classList.remove('mobile-open');
    $('sidebar-backdrop')?.classList.add('hidden');
  });
  const shellEl = document.querySelector('.layout-shell');
  if (localStorage.getItem('fut_sidebar_collapsed') === '1') {
    shellEl?.classList.add('sidebar-collapsed');
  }
  $('btn-collapse')?.addEventListener('click', () => {
    shellEl?.classList.toggle('sidebar-collapsed');
    localStorage.setItem('fut_sidebar_collapsed', shellEl?.classList.contains('sidebar-collapsed') ? '1' : '0');
  });

  // --- Grafico TradingView Lightweight Charts v5 (identico a Spot) ---
  function computeEmaSeries(candles, period) {
    if (!candles || candles.length < period) return [];
    const k = 2 / (period + 1);
    let ema = 0;
    for (let i = 0; i < period; i += 1) ema += candles[i].close;
    ema /= period;
    const out = [{ time: candles[period - 1].time, value: Number(ema.toFixed(6)) }];
    for (let i = period; i < candles.length; i += 1) {
      ema = candles[i].close * k + ema * (1 - k);
      out.push({ time: candles[i].time, value: Number(ema.toFixed(6)) });
    }
    return out;
  }

  function setIdealChartView() {
    if (!state.chart || !state.lastCandleCount) return;
    const total = state.lastCandleCount;
    const visible = Math.min(total, 95);
    state.chart.timeScale().setVisibleLogicalRange({
      from: Math.max(0, total - visible),
      to: total + 6,
    });
  }

  function updateHeaderPrice(lastClose) {
    if (!Number.isFinite(lastClose)) return;
    state.lastPrice = lastClose;
    $('fc-price').textContent = formatPrice(lastClose);
    if (state.firstOpenPrice && state.firstOpenPrice > 0) {
      const pct = ((lastClose - state.firstOpenPrice) / state.firstOpenPrice) * 100;
      const ch = $('fc-change');
      if (ch) {
        ch.textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% (${state.interval})`;
        ch.className = `chart-change mono ${pct >= 0 ? 'text-green' : 'text-red'}`;
      }
    }
  }

  function initChart() {
    if (state.chart || !window.LightweightCharts) return;
    const container = $('fut-chart');
    if (!container) return;
    const LWC = window.LightweightCharts;

    const chart = LWC.createChart(container, {
      width: container.clientWidth || 720,
      height: container.clientHeight || 420,
      layout: {
        background: { type: LWC.ColorType.Solid, color: '#ffffff' },
        textColor: '#344054',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#f2f4f7' },
        horzLines: { color: '#eaecf0' },
      },
      crosshair: {
        mode: LWC.CrosshairMode.Normal,
        vertLine: { color: '#98a2b3', labelBackgroundColor: '#101828' },
        horzLine: { color: '#98a2b3', labelBackgroundColor: '#101828' },
      },
      rightPriceScale: {
        borderColor: '#e4e7ec',
        scaleMargins: { top: 0.12, bottom: 0.22 },
      },
      timeScale: {
        borderColor: '#e4e7ec',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 8,
        barSpacing: 9,
        minBarSpacing: 3,
      },
    });

    const candleSeries = chart.addSeries(LWC.CandlestickSeries, {
      upColor: '#059669',
      downColor: '#dc2626',
      borderUpColor: '#059669',
      borderDownColor: '#dc2626',
      wickUpColor: '#059669',
      wickDownColor: '#dc2626',
    });

    const volumeSeries = chart.addSeries(LWC.HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      lastValueVisible: false,
      priceLineVisible: false,
    });
    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.84, bottom: 0 },
    });

    const ema20Series = chart.addSeries(LWC.LineSeries, {
      color: '#eab308',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      visible: state.showEma,
    });
    const ema50Series = chart.addSeries(LWC.LineSeries, {
      color: '#0d0d0d',
      lineWidth: 1.5,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      visible: state.showEma,
    });

    const ohlcTip = $('fc-ohlc');
    chart.subscribeCrosshairMove((param) => {
      if (!ohlcTip) return;
      if (!param || !param.time || !param.seriesData) {
        ohlcTip.classList.add('hidden');
        return;
      }
      const c = param.seriesData.get(candleSeries);
      if (!c) {
        ohlcTip.classList.add('hidden');
        return;
      }
      const v = param.seriesData.get(volumeSeries);
      const up = c.close >= c.open;
      ohlcTip.innerHTML =
        `O: <b>${formatPrice(c.open)}</b> · H: <b class="text-green">${formatPrice(c.high)}</b> · ` +
        `L: <b class="text-red">${formatPrice(c.low)}</b> · C: <b class="${up ? 'text-green' : 'text-red'}">${formatPrice(c.close)}</b>` +
        (v ? ` · Vol: <b>${Number(v.value).toFixed(2)}</b>` : '');
      ohlcTip.classList.remove('hidden');
    });

    const ro = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0 && h > 0) chart.applyOptions({ width: w, height: h });
    });
    ro.observe(container);

    state.chart = chart;
    state.candleSeries = candleSeries;
    state.volumeSeries = volumeSeries;
    state.ema20Series = ema20Series;
    state.ema50Series = ema50Series;
  }

  function drawPreviewLines(pv) {
    if (!state.candleSeries || !window.LightweightCharts) return;
    for (const pl of state.priceLines) {
      try { state.candleSeries.removePriceLine(pl); } catch (_) {}
    }
    state.priceLines = [];
    if (!pv || pv.symbol !== state.symbol) return;
    const LWC = window.LightweightCharts;
    const defs = [
      { price: Number(pv.tpPrice), title: 'TP', color: '#059669', style: LWC.LineStyle.Solid },
      { price: Number(pv.entryPrice), title: pv.side, color: '#2563eb', style: LWC.LineStyle.Dashed },
      { price: Number(pv.slPrice), title: 'SL', color: '#dc2626', style: LWC.LineStyle.Solid },
      { price: Number(pv.liquidationPrice), title: 'LIQ', color: '#7f1d1d', style: LWC.LineStyle.Dotted },
    ];
    for (const d of defs) {
      if (!Number.isFinite(d.price) || d.price <= 0) continue;
      state.priceLines.push(state.candleSeries.createPriceLine({
        price: d.price, color: d.color, lineWidth: 1, lineStyle: d.style, axisLabelVisible: true, title: d.title,
      }));
    }
  }

  // --- Feed LIVE con polling de respaldo desde servidor Frankfurt ---
  function stopRestPoll() {
    if (state.restPollTimer) {
      clearInterval(state.restPollTimer);
      state.restPollTimer = null;
    }
  }

  async function pollLiveCandleOnce() {
    try {
      const data = await api(`/api/futures/klines?symbol=${encodeURIComponent(state.symbol)}&interval=${encodeURIComponent(state.interval)}&limit=60`);
      const rows = data.candles || [];
      if (rows.length && state.candleSeries) {
        const last = rows[rows.length - 1];
        const bar = {
          time: Math.floor(last.openTime / 1000),
          open: last.open, high: last.high, low: last.low, close: last.close,
        };
        state.candleSeries.update(bar);
        if (state.volumeSeries) {
          state.volumeSeries.update({
            time: bar.time,
            value: last.volume,
            color: bar.close >= bar.open ? 'rgba(5,150,105,0.32)' : 'rgba(220,38,38,0.32)',
          });
        }
        updateHeaderPrice(bar.close);
      }
    } catch (_) {}
  }

  function startRestPoll() {
    stopRestPoll();
    $('fc-live-badge').className = 'live-badge on';
    $('fc-live-text').textContent = 'LIVE (3s)';
    pollLiveCandleOnce();
    state.restPollTimer = setInterval(pollLiveCandleOnce, 3000);
  }

  function connectWs() {
    if (state.wsReconnectTimer) {
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = null;
    }
    stopRestPoll();
    if (state.ws) {
      try { state.ws.onclose = null; state.ws.onerror = null; state.ws.close(); } catch (_) {}
      state.ws = null;
    }
    const stream = `${state.symbol.toLowerCase()}@kline_${state.interval}`;
    state.lastWsTickMs = 0;
    $('fc-live-badge').className = 'live-badge warn';
    $('fc-live-text').textContent = 'CONECTANDO';

    const fallbackTimer = setTimeout(() => {
      if (Date.now() - state.lastWsTickMs > 3000) startRestPoll();
    }, 3000);

    try {
      const ws = new WebSocket(`wss://fstream.binance.com/ws/${stream}`);
      state.ws = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          const k = msg.k;
          if (!k || !state.candleSeries) return;
          state.lastWsTickMs = Date.now();
          stopRestPoll();
          $('fc-live-badge').className = 'live-badge on';
          $('fc-live-text').textContent = 'LIVE';
          const bar = {
            time: Math.floor(Number(k.t) / 1000),
            open: Number(k.o), high: Number(k.h), low: Number(k.l), close: Number(k.c),
          };
          state.candleSeries.update(bar);
          if (state.volumeSeries) {
            state.volumeSeries.update({
              time: bar.time,
              value: Number(k.v || 0),
              color: bar.close >= bar.open ? 'rgba(5,150,105,0.32)' : 'rgba(220,38,38,0.32)',
            });
          }
          updateHeaderPrice(bar.close);
        } catch (_) {}
      };
      ws.onerror = () => {
        clearTimeout(fallbackTimer);
        if (!state.lastWsTickMs) startRestPoll();
      };
      ws.onclose = () => {
        clearTimeout(fallbackTimer);
        startRestPoll();
      };
    } catch (_) {
      clearTimeout(fallbackTimer);
      startRestPoll();
    }
  }

  function syncPairButtons() {
    document.querySelectorAll('.qp-btn, .fut-qp').forEach((b) => {
      b.classList.toggle('active', b.dataset.symbol === state.symbol);
    });
  }

  async function loadKlines(limit = 300, fitIdeal = true) {
    initChart();
    $('fc-symbol').textContent = state.symbol;
    syncPairButtons();
    const data = await api(`/api/futures/klines?symbol=${encodeURIComponent(state.symbol)}&interval=${encodeURIComponent(state.interval)}&limit=${limit}`);
    const raw = data.candles || [];
    if (state.candleSeries && raw.length > 0) {
      const candles = raw.map((c) => ({
        time: Math.floor(c.openTime / 1000),
        open: c.open, high: c.high, low: c.low, close: c.close,
      }));
      const volumes = raw.map((c) => ({
        time: Math.floor(c.openTime / 1000),
        value: c.volume,
        color: c.close >= c.open ? 'rgba(5,150,105,0.32)' : 'rgba(220,38,38,0.32)',
      }));
      state.candleSeries.setData(candles);
      state.volumeSeries.setData(volumes);
      state.ema20Series.setData(computeEmaSeries(candles, 20));
      state.ema50Series.setData(computeEmaSeries(candles, 50));
      state.firstOpenPrice = candles[0].open;
      state.lastCandleCount = candles.length;
      updateHeaderPrice(candles[candles.length - 1].close);
      if (fitIdeal) setIdealChartView();
    }
    connectWs();
  }

  function computeSafeMarginForMinNotional(minNotional, leverage, price, stepSize) {
    const step = Number(stepSize) || 0.001;
    const p = Number(price) || 0;
    const lev = Math.max(1, Number(leverage) || 2);
    if (p <= 0 || step <= 0) return Math.ceil(minNotional / lev);
    const minSteps = Math.max(1, Math.ceil((minNotional / p) / step));
    return Math.ceil(((minSteps * step * p) / lev) * 1.01);
  }

  function buildMarketSuggestion() {
    const ctx = state.lastContext;
    if (!ctx || !ctx.available) return null;
    const m = ctx.metrics || {};
    const atrPct = Number(m.atrPct || 0.6);
    const funding = Number(state.lastFundingPct || 0);
    const bearCount = [m.curTrend === 'Bajista', m.htfTrend === 'Bajista', m.htf2Trend === 'Bajista'].filter(Boolean).length;
    const bullCount = [m.curTrend === 'Alcista', m.htfTrend === 'Alcista', m.htf2Trend === 'Alcista'].filter(Boolean).length;

    let side = 'LONG';
    let tone = 'neutral';
    let title = 'Amarillo · Mercado neutral / esperar';
    let reason = 'Tendencias mixtas. Mantén apalancamiento bajo o espera confirmación.';

    if (ctx.volatilityLevel === 'Alta') {
      tone = 'warn';
      side = bearCount > bullCount ? 'SHORT' : 'LONG';
      title = `Amarillo · Alta volatilidad (${side} cauteloso)`;
      reason = `ATR alto (${atrPct}%). Se sugiere 1×–2× y SL amplio.`;
    } else if (bearCount >= 2 && m.rsi14 > 35 && funding >= -0.04) {
      tone = 'ok';
      side = 'SHORT';
      title = `Verde · Tendencia bajista (${bearCount}/3)`;
      reason = `Mayoría bajista (${m.curTrend}/${m.htfTrend}/${m.htf2Trend}) y RSI ${m.rsi14}.`;
    } else if (ctx.score >= 65 && bullCount >= 2 && m.rsi14 < 70 && funding < 0.05) {
      tone = 'ok';
      side = 'LONG';
      title = `Verde · Favorable LONG (${ctx.score}/100)`;
      reason = `Confluencia alcista (${bullCount}/3), RSI ${m.rsi14} equilibrado.`;
    } else if (ctx.score <= 38) {
      tone = 'err';
      side = bearCount >= bullCount ? 'SHORT' : 'LONG';
      title = `Rojo · Zona extendida / riesgo (${ctx.score}/100)`;
      reason = 'Precio extendido o en contra de tendencia. Mejor esperar retroceso.';
    } else if (Math.abs(funding) >= 0.05) {
      tone = 'warn';
      side = funding > 0 ? 'SHORT' : 'LONG';
      title = `Amarillo · Funding elevado (${funding}%)`;
      reason = 'Costo cada 8h alto.';
    }

    const slPct = Number(Math.max(0.8, Math.min(3.5, atrPct * 1.6)).toFixed(2));
    const tpPct = Number(Math.max(1.2, Math.min(6.0, slPct * 1.6)).toFixed(2));
    const maxLev = Number(state.status?.maxLeverage || 3);
    const leverage = ctx.volatilityLevel === 'Alta' ? 1 : Math.min(2, maxLev);
    const marginUsdt = computeSafeMarginForMinNotional(state.minNotional, leverage, state.lastPrice, state.stepSize);
    return { side, leverage, marginUsdt, tpPct, slPct, tone, title, reason };
  }

  function updateTicketAssistant() {
    const s = buildMarketSuggestion();
    if (!s) return;
    ['ft-tl-red', 'fctx-tl-red'].forEach((id) => $(id)?.classList.toggle('is-active', s.tone === 'err'));
    ['ft-tl-yellow', 'fctx-tl-yellow'].forEach((id) => $(id)?.classList.toggle('is-active', s.tone === 'neutral' || s.tone === 'warn'));
    ['ft-tl-green', 'fctx-tl-green'].forEach((id) => $(id)?.classList.toggle('is-active', s.tone === 'ok'));
    if ($('ft-assist-label')) $('ft-assist-label').textContent = s.title;
    if ($('ft-assist-reason')) $('ft-assist-reason').textContent = `${s.reason} · Sug.: ${s.side} ${s.leverage}× · $${s.marginUsdt} · TP +${s.tpPct}% / SL -${s.slPct}%.`;
    updateScalpingChecklist();
  }

  function updateScalpingChecklist() {
    const box = $('ft-scalp-check');
    const ctx = state.lastContext;
    if (!box || !ctx || !ctx.available) return;
    const m = ctx.metrics || {};
    const atr = Number(m.atrPct || 0);
    const spread = Number(state.lastSpreadPct || m.spreadPct || 0);
    const funding = Math.abs(Number(state.lastFundingPct || 0));
    const slVal = Number($('fut-sl')?.value || 0);

    const aligned = m.curTrend !== 'Lateral' && m.curTrend === m.htfTrend;
    const spreadOk = spread <= 0.03;
    const atrOk = atr >= 0.15 && atr <= 0.90;
    const fundingOk = funding < 0.05;
    const slOk = slVal >= atr * 1.2;

    const checks = [
      { ok: spreadOk, label: `Spread ${spread.toFixed(3)}% (≤0.03%)` },
      { ok: aligned, label: `Tendencia ${state.interval}=${m.curTrend} · 1h=${m.htfTrend}` },
      { ok: atrOk, label: `ATR ${atr}% (0.15–0.90%)` },
      { ok: fundingOk, label: `Funding ${state.lastFundingPct}% (<0.05%)` },
      { ok: slOk, label: `SL ${slVal}% ≥ 1.2× ATR (${(atr * 1.2).toFixed(2)}%)` },
    ];
    const score = checks.filter((c) => c.ok).length;
    const badgeCls = score === 5 ? 'badge-green' : score >= 3 ? 'badge-warn' : 'badge-red';
    const badgeTxt = score === 5 ? 'SCALP OK (5/5)' : score >= 3 ? `SCALP PRECAUCIÓN (${score}/5)` : `SCALP NO RECOMENDADO (${score}/5)`;

    box.classList.remove('hidden');
    box.innerHTML =
      `<div style="margin-bottom:3px;"><span class="badge ${badgeCls}">${badgeTxt}</span></div>` +
      checks.map((c) => `<span style="margin-right:8px; display:inline-block;">${c.ok ? '✅' : '⚠️'} ${c.label}</span>`).join('');
  }

  function updateViabilityCalc() {
    const cap = Math.max(1, Number($('fv-capital')?.value || 128));
    const riskPct = Math.max(0.1, Number($('fv-risk-pct')?.value || 1));
    const slPct = Math.max(0.2, Number($('fv-sl')?.value || 1.2));
    const lev = Math.max(1, Math.min(3, Number($('fv-lev')?.value || 2)));
    const feeRoundTripPct = Number(state.status?.estTakerFeePct || 0.05) * 2;
    const minNotional = Number(state.minNotional || 50);

    const riskUsd = cap * (riskPct / 100);
    const totalLossPctPerTrade = (slPct + feeRoundTripPct) / 100;
    const idealNotional = totalLossPctPerTrade > 0 ? riskUsd / totalLossPctPerTrade : 0;
    const effectiveNotional = Math.max(idealNotional, minNotional);
    const requiredMargin = computeSafeMarginForMinNotional(effectiveNotional, lev, state.lastPrice, state.stepSize);
    const actualLossUsd = effectiveNotional * totalLossPctPerTrade;
    const actualRiskPct = (actualLossUsd / cap) * 100;
    const streak5Usd = actualLossUsd * 5;
    const streak5Pct = (streak5Usd / cap) * 100;
    const liqDistPct = (1 / lev - 0.004) * 100;

    if ($('fv-risk-usd')) $('fv-risk-usd').textContent = `$${riskUsd.toFixed(2)} (${riskPct}%)`;
    if ($('fv-notional')) $('fv-notional').textContent = `$${effectiveNotional.toFixed(2)}`;
    if ($('fv-margin')) $('fv-margin').textContent = `$${requiredMargin.toFixed(2)} (${lev}×)`;
    if ($('fv-min-notional')) $('fv-min-notional').textContent = `$${minNotional} (${state.symbol})`;
    if ($('fv-liq')) $('fv-liq').textContent = `~-${liqDistPct.toFixed(1)}%`;
    if ($('fv-streak5')) $('fv-streak5').textContent = `-$${streak5Usd.toFixed(2)} (${streak5Pct.toFixed(1)}%)`;

    const badge = $('fv-badge');
    const verdict = $('fv-verdict');
    if (!badge || !verdict) return;
    if (requiredMargin > cap) {
      badge.textContent = 'NO VIABLE';
      badge.className = 'badge badge-red';
      verdict.textContent = `Tu capital ($${cap}) no cubre el margen mínimo ($${requiredMargin}) para ${state.symbol} a ${lev}×. Prueba ETHUSDT/SOLUSDT.`;
    } else if (actualRiskPct > 2 || Math.abs(state.lastFundingPct) >= 0.05) {
      badge.textContent = 'PRECAUCIÓN';
      badge.className = 'badge badge-warn';
      verdict.textContent = `Riesgo real por SL: ${actualRiskPct.toFixed(1)}% ($${actualLossUsd.toFixed(2)}). Funding: ${state.lastFundingPct}%.`;
    } else {
      badge.textContent = 'VIABLE · CONSERVADOR';
      badge.className = 'badge badge-green';
      verdict.textContent = `Margen $${requiredMargin} ISOLATED a ${lev}× · Pérdida SL ~$${actualLossUsd.toFixed(2)} (${actualRiskPct.toFixed(1)}% de $${cap}) · Reserva libre: $${Math.max(0, cap - requiredMargin).toFixed(2)}.`;
    }
    state.lastViability = { margin: requiredMargin, lev, slPct };
  }

  async function loadMarketAndContext() {
    const [m, ctx] = await Promise.all([
      api(`/api/futures/market?symbol=${encodeURIComponent(state.symbol)}`),
      api(`/api/futures/context?symbol=${encodeURIComponent(state.symbol)}&interval=${encodeURIComponent(state.interval)}&mode=${encodeURIComponent(state.contextMode)}`),
    ]);
    const prem = m.premium || {};
    state.minNotional = Number((m.filters && m.filters.minNotional) || state.minNotional || 50);
    state.stepSize = (m.filters && m.filters.stepSize) || state.stepSize || '0.001';
    state.lastPrice = Number(m.lastPrice || prem.markPrice || state.lastPrice || 0);
    state.lastFundingPct = Number(prem.lastFundingPct || 0);
    state.lastContext = ctx && ctx.available ? ctx : null;

    $('fk-funding').textContent = prem.lastFundingPct !== undefined ? `${prem.lastFundingPct >= 0 ? '+' : ''}${prem.lastFundingPct}%` : '—';
    $('fk-funding').className = `kpi-value mono ${prem.lastFundingPct >= 0.05 ? 'text-amber' : ''}`;
    if (prem.nextFundingTime) {
      const mins = Math.max(0, Math.round((prem.nextFundingTime - Date.now()) / 60000));
      $('fk-next-funding').textContent = `Próximo en ${Math.floor(mins / 60)}h ${mins % 60}m`;
    }
    $('fk-mark').textContent = `${prem.markPrice || '—'} / ${m.lastPrice || '—'}`;
    $('fk-oi').textContent = m.openInterest !== null ? `Open Interest: ${Number(m.openInterest).toLocaleString('es-SV', { maximumFractionDigits: 2 })}` : 'Open Interest: —';

    const fb = $('fut-tbody-funding');
    const fh = m.fundingHistory || [];
    if (fb) {
      fb.innerHTML = fh.length
        ? fh.slice().reverse().map((f) => `<tr><td class="mono muted">${new Date(f.fundingTime).toISOString().replace('T', ' ').slice(0, 16)}</td><td class="mono ${f.fundingPct >= 0.05 ? 'text-amber' : ''}">${f.fundingPct >= 0 ? '+' : ''}${f.fundingPct}%</td><td class="mono">${f.markPrice || '—'}</td></tr>`).join('')
        : '<tr><td colspan="3" class="empty">Sin datos de funding.</td></tr>';
    }
    if ($('fctx-lsr')) {
      $('fctx-lsr').textContent = m.longShortRatio
        ? `L/S Ratio: ${m.longShortRatio.longShortRatio} (${m.longShortRatio.longAccountPct}% L / ${m.longShortRatio.shortAccountPct}% S)`
        : 'L/S Ratio: —';
    }
    if ($('fctx-basis')) {
      $('fctx-basis').textContent = `Basis: ${Number(m.basisPct || 0) >= 0 ? '+' : ''}${Number(m.basisPct || 0)}%`;
    }
    if ($('fctx-spread')) {
      state.lastSpreadPct = m.spreadPct !== null && m.spreadPct !== undefined ? Number(m.spreadPct) : 0;
      $('fctx-spread').textContent = m.spreadPct !== null && m.spreadPct !== undefined ? `Spread: ${m.spreadPct}%` : 'Spread: —';
    }

    if (ctx && ctx.available) {
      const b = $('fctx-badge');
      b.textContent = ctx.statusLabel.toUpperCase();
      b.className = `badge ${ctx.statusTone === 'ok' ? 'badge-green' : ctx.statusTone === 'warn' ? 'badge-warn' : ctx.statusTone === 'err' ? 'badge-red' : 'badge-neutral'}`;
      $('fctx-score').textContent = `${ctx.score}/100`;
      if ($('fctx-mode-pill')) $('fctx-mode-pill').textContent = ctx.modeLabel || state.contextMode;
      $('fctx-range').textContent = `${ctx.metrics.rangePosPct}%`;
      $('fctx-rsi').textContent = ctx.metrics.rsi14 ?? '—';
      $('fctx-atr').textContent = `${ctx.metrics.atrPct}%`;
      $('fctx-ema').textContent = `${ctx.metrics.distEma20Pct >= 0 ? '+' : ''}${ctx.metrics.distEma20Pct}%`;
      $('fctx-vol').textContent = `${ctx.metrics.relVol}×`;
      $('fctx-htf').textContent = ctx.metrics.htfTrend;
      const ul = $('fctx-notes');
      if (ul) {
        ul.innerHTML = (ctx.notes || []).slice(0, 6).map((n) => `<li>${n}</li>`).join('');
      }
    }

    updateTicketAssistant();
    updateViabilityCalc();
  }

  async function loadFuturesReport() {
    const wf = $('fut-acct-waterfall');
    const eBody = $('fut-tbody-events');
    try {
      const rep = await api('/api/futures/report');
      state.lastReport = rep;
      const s = rep.summary || {};
      const fmt = (v) => {
        const n = Number(v || 0);
        return `${n >= 0 ? '+' : '-'}$${Math.abs(n).toFixed(4)}`;
      };
      if ($('nav-fut-rep-count')) $('nav-fut-rep-count').textContent = String(s.totalTrades || 0);

      if (wf) {
        wf.innerHTML = `
          <div class="acct-box"><span>Total operaciones</span><b class="mono">${s.totalTrades || 0}</b><small>TP ${s.tpHits || 0} · SL ${s.slHits || 0} · En curso ${s.inProgress || 0}</small></div>
          <div class="acct-box"><span>Win Rate (cerradas)</span><b class="mono ${s.winRatePct >= 50 ? 'text-green' : s.winRatePct !== null ? 'text-red' : ''}">${s.winRatePct !== null && s.winRatePct !== undefined ? `${s.winRatePct}%` : '—'}</b><small>Sobre TP/SL alcanzados</small></div>
          <div class="acct-box acct-box-green"><span>Ganancias brutas</span><b class="mono text-green">${fmt(s.totalGrossProfit)}</b><small>Por precio (sin fee)</small></div>
          <div class="acct-box acct-box-red"><span>Pérdidas brutas</span><b class="mono text-red">${fmt(s.totalGrossLoss)}</b><small>Por precio (sin fee)</small></div>
          <div class="acct-box acct-box-amber"><span>− Fees totales</span><b class="mono text-amber">-$${Number(s.totalFees || 0).toFixed(4)}</b><small>Ida/vuelta ${s.feeRoundTripPct || 0.1}%</small></div>
          <div class="acct-box acct-box-ink"><span>= Resultado neto</span><b class="mono ${Number(s.totalNet || 0) >= 0 ? 'text-green' : 'text-red'}">${fmt(s.totalNet)}</b><small>Incluye en curso</small></div>`;
      }

      const bsBody = $('fut-tbody-byside');
      if (bsBody && rep.bySide) {
        bsBody.innerHTML = ['LONG', 'SHORT'].map((k) => {
          const b = rep.bySide[k] || { trades: 0, wins: 0, net: 0 };
          return `<tr><td class="${k === 'LONG' ? 'text-green' : 'text-red'}"><b>${k}</b></td><td class="mono">${b.trades}</td><td class="mono">${b.wins}</td><td class="mono ${b.net >= 0 ? 'text-green' : 'text-red'}"><b>${fmt(b.net)}</b></td></tr>`;
        }).join('');
      }
      const btBody = $('fut-tbody-bytag');
      if (btBody) {
        const tags = rep.byTag || [];
        btBody.innerHTML = tags.length
          ? tags.map((t) => `<tr><td>${t.tag}</td><td class="mono">${t.trades}</td><td class="mono">${t.wins}</td><td class="mono ${t.net >= 0 ? 'text-green' : 'text-red'}"><b>${fmt(t.net)}</b></td></tr>`).join('')
          : '<tr><td colspan="4" class="empty">—</td></tr>';
      }

      const trades = rep.trades || [];
      if (eBody) {
        eBody.innerHTML = trades.length
          ? trades.map((r, idx) => {
              const pill = r.outcome === 'TP' ? 'sim-pill-tp' : r.outcome === 'SL' ? 'sim-pill-sl' : 'sim-pill-time';
              const closeBtn = r.outcome === 'EN CURSO' && r.status === 'SIMULACION'
                ? `<button type="button" class="btn btn-danger-outline btn-sm btn-fut-close-sim" data-id="${r.id}" data-sym="${r.symbol}">Cerrar</button>`
                : '';
              return `<tr>
                <td class="mono muted">${String(r.ts).replace('T', ' ').slice(0, 19)}</td>
                <td class="mono"><strong>${r.symbol}</strong></td>
                <td class="${r.side === 'LONG' ? 'text-green' : 'text-red'}"><b>${r.side}</b></td>
                <td class="mono">${r.leverage}×</td>
                <td class="mono">$${Number(r.margin_usdt).toFixed(2)}</td>
                <td class="mono">${r.entry_price}</td>
                <td class="mono">${r.exitPrice}</td>
                <td class="mono muted">${r.tp_price} / ${r.sl_price}</td>
                <td class="mono ${r.grossPnl >= 0 ? 'text-green' : 'text-red'}">${fmt(r.grossPnl)}</td>
                <td class="mono text-amber">$${Number(r.feesUsdt).toFixed(4)}</td>
                <td class="mono ${r.netPnl >= 0 ? 'text-green' : 'text-red'}"><b>${fmt(r.netPnl)}</b></td>
                <td class="mono ${r.roePct >= 0 ? 'text-green' : 'text-red'}">${r.roePct >= 0 ? '+' : ''}${r.roePct}%</td>
                <td><span class="sim-pill ${pill}">${r.outcome}</span></td>
                <td class="row-actions"><button type="button" class="btn btn-outline btn-sm btn-fut-plot" data-idx="${idx}">Ver</button>${closeBtn}</td>
              </tr>`;
            }).join('')
          : '<tr><td colspan="14" class="empty">Sin registros aún.</td></tr>';
      }

      if (!state.manualPreview && state.priceLines.length === 0) {
        const activeTrade = trades.find((t) => t.outcome === 'EN CURSO' && t.symbol === state.symbol);
        if (activeTrade) {
          drawPreviewLines({
            symbol: activeTrade.symbol,
            side: activeTrade.side,
            entryPrice: activeTrade.entry_price,
            tpPrice: activeTrade.tp_price,
            slPrice: activeTrade.sl_price,
            liquidationPrice: activeTrade.liq_price,
          });
        }
      }
    } catch (err) {
      if (eBody) eBody.innerHTML = `<tr><td colspan="14" class="empty text-red">${err.message}</td></tr>`;
    }
  }

  async function loadStatusAndAccount() {
    const [st, acct] = await Promise.all([api('/api/futures/status'), api('/api/futures/account')]);
    state.status = st;
    $('fut-env-badge').textContent = st.useTestnet ? 'TESTNET' : 'PRODUCCION';
    $('fut-env-badge').className = `badge ${st.useTestnet ? 'badge-warn' : 'badge-red'}`;
    $('fut-mode-badge').textContent = st.dryRun ? 'DRY_RUN' : 'REAL';
    $('fut-lev-cap-badge').textContent = `Tope: ${st.maxLeverage}×`;
    $('fut-prod-banner')?.classList.toggle('hidden', st.useTestnet || st.dryRun);
    $('fut-keys-badge').textContent = st.hasCredentials ? 'CLAVES OK' : 'SIN CLAVES';
    $('fut-btn-exec').textContent = st.dryRun ? `Simular ${state.side}` : `Ejecutar ${state.side}`;
    if ($('fut-side-sync')) $('fut-side-sync').textContent = `Sync: ${new Date().toLocaleTimeString('es-SV', { hour12: false })}`;

    if (acct.hasCredentials || acct.isPaper) {
      const labelSuffix = acct.isPaper ? ' (Paper)' : '';
      $('fk-balance').textContent = `$${Number(acct.totalWalletBalance || 0).toFixed(2)}${labelSuffix}`;
      $('fk-avail').textContent = `Disponible: $${Number(acct.availableBalance || 0).toFixed(2)}`;
      const up = Number(acct.totalUnrealizedProfit || 0);
      $('fk-upnl').textContent = `${up >= 0 ? '+' : '-'}$${Math.abs(up).toFixed(4)}`;
      $('fk-upnl').className = `kpi-value mono ${up > 0 ? 'text-green' : up < 0 ? 'text-red' : ''}`;
      $('fk-pos-count').textContent = acct.isPaper ? 'Ambiente de pruebas activo' : `${(acct.positions || []).length} posiciones abiertas`;
      if ($('nav-fut-pos-count')) $('nav-fut-pos-count').textContent = String((acct.positions || []).length);
    } else {
      $('fk-balance').textContent = 'Sin claves';
      $('fk-avail').textContent = 'Solo lectura / simulación';
      $('fk-upnl').textContent = '—';
      $('fk-pos-count').textContent = '0 abiertas';
    }

    const pBody = $('fut-tbody-pos');
    const pos = acct.positions || [];
    if (pBody) {
      pBody.innerHTML = pos.length
        ? pos.map((p) => `<tr><td class="mono"><strong>${p.symbol}</strong></td><td class="${p.side === 'LONG' ? 'text-green' : 'text-red'}"><b>${p.side}</b></td><td class="mono">${Math.abs(p.positionAmt)}</td><td class="mono">${p.entryPrice}</td><td class="mono">${p.leverage}× ${p.isolated ? 'ISO' : 'CROSS'}</td><td class="mono ${p.unrealizedProfit >= 0 ? 'text-green' : 'text-red'}">${p.unrealizedProfit >= 0 ? '+' : '-'}$${Math.abs(p.unrealizedProfit).toFixed(4)}</td><td class="row-actions"><button class="btn btn-outline btn-sm btn-fut-be" data-sym="${p.symbol}" title="Mueve el Stop Loss a tu precio de entrada + comisiones.">SL a BE</button><button class="btn btn-danger-outline btn-sm btn-fut-close" data-sym="${p.symbol}">Cerrar</button></td></tr>`).join('')
        : '<tr><td colspan="7" class="empty">Sin posiciones abiertas.</td></tr>';
    }
    await loadFuturesReport();
  }

  function getPayload() {
    return {
      symbol: $('fut-symbol').value.trim().toUpperCase(),
      side: state.side,
      orderType: state.orderType,
      marginUsdt: Number($('fut-margin').value),
      leverage: state.leverage,
      tpPct: Number($('fut-tp').value),
      slPct: Number($('fut-sl').value),
      entryTag: ($('fut-entry-tag')?.value || '').trim(),
    };
  }

  async function doPreview() {
    try {
      const pv = await api('/api/futures/preview', { method: 'POST', body: JSON.stringify(getPayload()) });
      state.manualPreview = true;
      $('fut-preview').classList.remove('hidden');
      $('fp-notional').textContent = `Notional: $${pv.notionalUsdt}`;
      $('fp-entry').textContent = `${pv.entryPrice}`;
      $('fp-qty').textContent = `${pv.quantity}`;
      $('fp-liq').textContent = `${pv.liquidationPrice} (-${pv.liqDistPct}%)`;
      $('fp-min').textContent = `$${pv.minNotional}`;
      $('fp-tp').textContent = `${pv.tpPrice} (+$${pv.netTpUsdt})`;
      $('fp-sl').textContent = `${pv.slPrice} ($${pv.netSlUsdt})`;
      $('fp-fee-rr').textContent = `$${pv.estimatedFeesUsdt} / 1:${pv.riskReward ?? '—'}`;
      $('fp-funding').textContent = `${pv.fundingRatePct}% ($${pv.fundingCost8hUsdt})`;
      const wb = $('fp-warnings');
      if (pv.warnings && pv.warnings.length) {
        wb.textContent = pv.warnings.join(' ');
        wb.classList.remove('hidden');
      } else {
        wb.classList.add('hidden');
      }
      drawPreviewLines(pv);
      return pv;
    } catch (err) {
      showFeedback(err.message, 'err');
      return null;
    }
  }

  async function refreshAll() {
    await Promise.all([loadStatusAndAccount(), loadKlines(300, true), loadMarketAndContext()]);
  }

  document.querySelectorAll('.qp-btn, .fut-qp').forEach((b) => b.addEventListener('click', () => {
    state.symbol = b.dataset.symbol;
    state.manualPreview = false;
    $('fut-symbol').value = state.symbol;
    drawPreviewLines(null);
    $('fut-preview')?.classList.add('hidden');
    refreshAll();
  }));
  document.querySelectorAll('#fc-tf-group .tf-btn').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('#fc-tf-group .tf-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.interval = b.dataset.tf;
    loadKlines(300, true);
    loadMarketAndContext();
  }));
  $('fc-toggle-ema')?.addEventListener('click', () => {
    state.showEma = !state.showEma;
    localStorage.setItem('fut_show_ema', state.showEma ? '1' : '0');
    $('fc-toggle-ema').classList.toggle('ema-on', state.showEma);
    state.ema20Series?.applyOptions({ visible: state.showEma });
    state.ema50Series?.applyOptions({ visible: state.showEma });
  });
  $('fc-fit')?.addEventListener('click', setIdealChartView);
  $('fc-history')?.addEventListener('click', () => loadKlines(1500, false));
  $('fc-refresh')?.addEventListener('click', () => loadKlines(300, true));
  $('fc-fullscreen')?.addEventListener('click', () => {
    const panel = document.querySelector('.chart-panel');
    if (!panel) return;
    const next = !panel.classList.contains('is-fullscreen');
    panel.classList.toggle('is-fullscreen', next);
    $('fc-fullscreen').textContent = next ? '✕ Salir' : '⛶ Pantalla completa';
    setTimeout(() => {
      const c = $('fut-chart');
      if (state.chart && c && c.clientWidth > 0 && c.clientHeight > 0) {
        state.chart.applyOptions({ width: c.clientWidth, height: c.clientHeight });
      }
    }, 60);
  });

  $('btn-side-long').addEventListener('click', () => {
    state.side = 'LONG';
    $('btn-side-long').classList.add('active');
    $('btn-side-short').classList.remove('active');
    $('fut-btn-exec').textContent = state.status?.dryRun ? 'Simular LONG' : 'Ejecutar LONG';
  });
  $('btn-side-short').addEventListener('click', () => {
    state.side = 'SHORT';
    $('btn-side-short').classList.add('active');
    $('btn-side-long').classList.remove('active');
    $('fut-btn-exec').textContent = state.status?.dryRun ? 'Simular SHORT' : 'Ejecutar SHORT';
  });
  document.querySelectorAll('.lev-btn').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.lev-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.leverage = Number(b.dataset.lev);
    doPreview();
  }));
  $('fut-btn-preview').addEventListener('click', doPreview);
  $('fut-refresh').addEventListener('click', refreshAll);
  $('fctx-refresh').addEventListener('click', loadMarketAndContext);
  $('ft-btn-assist')?.addEventListener('click', () => {
    const s = buildMarketSuggestion();
    if (!s) return showFeedback('Aún cargando el análisis de mercado.', 'info');
    state.side = s.side;
    $('btn-side-long').classList.toggle('active', s.side === 'LONG');
    $('btn-side-short').classList.toggle('active', s.side === 'SHORT');
    state.leverage = s.leverage;
    document.querySelectorAll('.lev-btn').forEach((x) => x.classList.toggle('active', Number(x.dataset.lev) === s.leverage));
    $('fut-margin').value = s.marginUsdt;
    $('fut-tp').value = s.tpPct;
    $('fut-sl').value = s.slPct;
    $('fut-btn-exec').textContent = state.status?.dryRun ? `Simular ${s.side}` : `Ejecutar ${s.side}`;
    showFeedback(`Ticket asistido (${s.title}): ${s.side} ${s.leverage}× · $${s.marginUsdt} · TP +${s.tpPct}% / SL -${s.slPct}%.`, 'ok');
    doPreview();
  });

  function setContextMode(mode) {
    state.contextMode = mode === 'scalping' ? 'scalping' : 'normal';
    $('fctx-mode-normal')?.classList.toggle('btn-primary', state.contextMode === 'normal');
    $('fctx-mode-normal')?.classList.toggle('btn-outline', state.contextMode !== 'normal');
    $('fctx-mode-scalp')?.classList.toggle('btn-primary', state.contextMode === 'scalping');
    $('fctx-mode-scalp')?.classList.toggle('btn-outline', state.contextMode !== 'scalping');
    loadMarketAndContext();
  }
  $('fctx-mode-normal')?.addEventListener('click', () => setContextMode('normal'));
  $('fctx-mode-scalp')?.addEventListener('click', () => setContextMode('scalping'));
  $('fv-reset-paper')?.addEventListener('click', async () => {
    try {
      await api('/api/futures/paper-balance', { method: 'POST', body: JSON.stringify({ amount: 200 }) });
      if ($('fv-capital')) $('fv-capital').value = 200;
      updateViabilityCalc();
      await loadStatusAndAccount();
      showFeedback('Saldo de ambiente de pruebas reiniciado a $200.00 USDT.', 'ok');
    } catch (err) {
      showFeedback(err.message, 'err');
    }
  });

  $('ft-btn-scalp')?.addEventListener('click', async () => {
    state.contextMode = 'scalping';
    $('fctx-mode-normal')?.classList.remove('btn-primary');
    $('fctx-mode-normal')?.classList.add('btn-outline');
    $('fctx-mode-scalp')?.classList.add('btn-primary');
    $('fctx-mode-scalp')?.classList.remove('btn-outline');
    // Cambia a temporalidad 5m si no esta en 5m para leer ATR y tendencia real de scalping
    if (state.interval !== '5m') {
      state.interval = '5m';
      document.querySelectorAll('#fc-tf-group .tf-btn').forEach((x) => x.classList.toggle('active', x.dataset.tf === '5m'));
      await Promise.all([loadKlines(300, true), loadMarketAndContext()]);
    }
    const ctx = state.lastContext;
    if (!ctx || !ctx.available) return showFeedback('Aún cargando velas de 5m.', 'info');
    const m = ctx.metrics || {};
    const atr = Number(m.atrPct || 0.35);
    const bear = m.curTrend === 'Bajista' && m.htfTrend === 'Bajista';
    const side = bear ? 'SHORT' : 'LONG';

    // SL fuera de ruido normal (min 0.65%, 1.25x ATR 5m) y TP equilibrado >=1.55x SL (min 1.0%)
    const slPct = Number(Math.max(0.65, Math.min(1.5, atr * 1.25)).toFixed(2));
    const tpPct = Number(Math.max(1.0, Math.min(2.4, slPct * 1.55)).toFixed(2));
    const lev = atr > 0.9 ? 1 : Math.min(3, Number(state.status?.maxLeverage || 3));
    const riskUsd = Math.max(0.5, Number($('fut-risk-usd')?.value || 1.25));
    const feePct = 0.07; // Maker entrada (0.02%) + Taker salida SL (0.05%)
    const idealNotional = riskUsd / ((slPct + feePct) / 100);
    const effNotional = Math.max(idealNotional, state.minNotional);
    const safeMargin = computeSafeMarginForMinNotional(effNotional, lev, state.lastPrice, state.stepSize);

    state.side = side;
    state.orderType = 'LIMIT';
    state.leverage = lev;
    $('btn-side-long').classList.toggle('active', side === 'LONG');
    $('btn-side-short').classList.toggle('active', side === 'SHORT');
    $('btn-ot-limit')?.classList.add('active');
    $('btn-ot-market')?.classList.remove('active');
    document.querySelectorAll('.lev-btn').forEach((x) => x.classList.toggle('active', Number(x.dataset.lev) === lev));
    $('fut-margin').value = safeMargin;
    $('fut-tp').value = tpPct;
    $('fut-sl').value = slPct;
    if ($('fut-entry-tag')) $('fut-entry-tag').value = 'Scalping 5m';
    $('fut-btn-exec').textContent = state.status?.dryRun ? `Simular ${side}` : `Ejecutar ${side}`;

    updateScalpingChecklist();
    showFeedback(`Preset ⚡ Scalping 5m listo: ${side} ${lev}× LIMIT Maker (0.02%) · $${safeMargin} · TP +${tpPct}% / SL -${slPct}%. Revisa el checklist antes de confirmar.`, 'ok');
    doPreview();
  });

  ['fut-sl', 'fut-tp'].forEach((id) => $(id)?.addEventListener('input', updateScalpingChecklist));

  ['fv-capital', 'fv-risk-pct', 'fv-sl', 'fv-lev'].forEach((id) => {
    $(id)?.addEventListener('input', updateViabilityCalc);
    $(id)?.addEventListener('change', updateViabilityCalc);
  });
  $('fv-preset')?.addEventListener('change', (ev) => {
    if ($('fv-capital')) $('fv-capital').value = ev.target.value;
    updateViabilityCalc();
  });
  $('fv-apply')?.addEventListener('click', () => {
    updateViabilityCalc();
    const v = state.lastViability;
    if (!v) return;
    $('fut-margin').value = v.margin;
    $('fut-sl').value = v.slPct;
    $('fut-tp').value = Number(Math.max(Number($('fut-tp').value || 1.5), v.slPct * 1.5).toFixed(2));
    state.leverage = v.lev;
    document.querySelectorAll('.lev-btn').forEach((x) => x.classList.toggle('active', Number(x.dataset.lev) === v.lev));
    showSection('overview');
    showFeedback(`Parámetros aplicados: Margen $${v.margin} · ${v.lev}× ISOLATED · SL ${v.slPct}%.`, 'ok');
    doPreview();
  });

  $('fut-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const pv = await doPreview();
    if (!pv) return;
    if (!pv.canExecute) return showFeedback(pv.warnings.join(' ') || 'No cumple filtros de seguridad.', 'err');
    const modeTxt = pv.dryRun ? 'SIMULACIÓN (DRY_RUN)' : pv.useTestnet ? 'TESTNET REAL' : 'PRODUCCIÓN DINERO REAL';
    if (!confirm(`¿Confirmar ${pv.side} ${pv.symbol} (${modeTxt})?\nMargen: $${pv.marginUsdt} · ${pv.leverage}× ISOLATED\nLiq. est.: ${pv.liquidationPrice}\nTP: ${pv.tpPrice} | SL: ${pv.slPrice}`)) return;
    try {
      const res = await api('/api/futures/execute', { method: 'POST', body: JSON.stringify(getPayload()) });
      showFeedback(res.simulated ? `Simulación guardada (${pv.side} ${pv.symbol}). Revisa Informe contable.` : `Orden ejecutada y protegida con MARK_PRICE.`, 'ok');
      await loadFuturesReport();
    } catch (err) {
      showFeedback(err.message, 'err');
    }
  });

  $('btn-ot-limit')?.addEventListener('click', () => {
    state.orderType = 'LIMIT';
    $('btn-ot-limit').classList.add('active');
    $('btn-ot-market').classList.remove('active');
    doPreview();
  });
  $('btn-ot-market')?.addEventListener('click', () => {
    state.orderType = 'MARKET';
    $('btn-ot-market').classList.add('active');
    $('btn-ot-limit').classList.remove('active');
    doPreview();
  });
  document.querySelectorAll('.fut-tag-chip').forEach((b) => {
    b.addEventListener('click', () => {
      if ($('fut-entry-tag')) $('fut-entry-tag').value = b.dataset.tag || '';
    });
  });
  $('fut-btn-size')?.addEventListener('click', () => {
    const riskUsd = Math.max(0.2, Number($('fut-risk-usd')?.value || 1.25));
    const slPct = Math.max(0.2, Number($('fut-sl')?.value || 1.2));
    const feePct = state.orderType === 'LIMIT' ? 0.07 : 0.1;
    const idealNotional = riskUsd / ((slPct + feePct) / 100);
    const effNotional = Math.max(idealNotional, state.minNotional);
    const safeMargin = computeSafeMarginForMinNotional(effNotional, state.leverage, state.lastPrice, state.stepSize);
    $('fut-margin').value = safeMargin;
    showFeedback(`Sizer inverso: para arriesgar ~$${riskUsd.toFixed(2)} con SL ${slPct}% (${state.leverage}×), margen sugerido = $${safeMargin} (ajustado al stepSize real).`, 'ok');
    doPreview();
  });

  $('fut-tbody-pos')?.addEventListener('click', async (ev) => {
    const beBtn = ev.target.closest('.btn-fut-be');
    if (beBtn) {
      const sym = beBtn.dataset.sym;
      if (!confirm(`¿Mover Stop Loss de ${sym} a precio de empate (+comisiones)?`)) return;
      try {
        const res = await api('/api/futures/move-sl-be', { method: 'POST', body: JSON.stringify({ symbol: sym }) });
        showFeedback(`SL movido a empate en ${sym}: ${res.bePrice}.`, 'ok');
      } catch (err) {
        showFeedback(err.message, 'err');
      }
      return;
    }
    const closeBtn = ev.target.closest('.btn-fut-close');
    if (closeBtn) {
      const sym = closeBtn.dataset.sym;
      if (!confirm(`¿Cerrar posición ${sym} a precio de mercado?`)) return;
      try {
        await api('/api/futures/close-position', { method: 'POST', body: JSON.stringify({ symbol: sym }) });
        showFeedback(`Posición ${sym} cerrada a mercado.`, 'ok');
        await loadStatusAndAccount();
      } catch (err) {
        showFeedback(err.message, 'err');
      }
    }
  });

  $('fut-tbody-events')?.addEventListener('click', async (ev) => {
    const closeSimBtn = ev.target.closest('.btn-fut-close-sim');
    if (closeSimBtn) {
      const id = Number(closeSimBtn.dataset.id);
      const sym = closeSimBtn.dataset.sym;
      if (!confirm(`¿Cerrar simulación #${id} (${sym}) al precio actual de mercado?`)) return;
      try {
        const res = await api('/api/futures/close-simulation', { method: 'POST', body: JSON.stringify({ id, symbol: sym }) });
        showFeedback(`Simulación #${id} cerrada en ${res.exitPrice}.`, 'ok');
        await loadFuturesReport();
      } catch (err) {
        showFeedback(err.message, 'err');
      }
      return;
    }
    const btn = ev.target.closest('.btn-fut-plot');
    if (!btn) return;
    const t = state.lastReport?.trades?.[Number(btn.dataset.idx)];
    if (!t) return;
    state.manualPreview = true;
    showSection('overview');
    if (t.symbol !== state.symbol) {
      state.symbol = t.symbol;
      $('fut-symbol').value = t.symbol;
      await loadKlines(300, true);
    }
    drawPreviewLines({
      symbol: t.symbol, side: t.side, entryPrice: t.entry_price,
      tpPrice: t.tp_price, slPrice: t.sl_price, liquidationPrice: t.liq_price,
    });
  });

  $('fut-btn-report-refresh')?.addEventListener('click', loadFuturesReport);
  $('fut-btn-csv')?.addEventListener('click', () => {
    const trades = state.lastReport?.trades || [];
    if (!trades.length) return showFeedback('No hay operaciones para exportar.', 'info');
    const header = ['fecha', 'par', 'lado', 'apalancamiento', 'margen_usdt', 'entrada', 'salida_actual', 'tp', 'sl', 'bruto_usdt', 'fee_usdt', 'neto_usdt', 'roe_pct', 'resultado'];
    const rows = trades.map((r) => [r.ts, r.symbol, r.side, r.leverage, r.margin_usdt, r.entry_price, r.exitPrice, r.tp_price, r.sl_price, r.grossPnl, r.feesUsdt, r.netPnl, r.roePct, r.outcome]);
    const csv = [header.join(','), ...rows.map((x) => x.join(','))].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    a.download = `informe-futuros-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
  });

  $('fsim-run')?.addEventListener('click', async () => {
    const out = $('fsim-out');
    out.textContent = 'Simulando con velas reales de Binance USDS-M...';
    try {
      const q = new URLSearchParams({
        symbol: state.symbol, interval: state.interval,
        candles: $('fsim-candles').value, minScore: $('fsim-score').value,
        tpPct: $('fsim-tp').value, slPct: $('fsim-sl').value,
      });
      const bt = await api(`/api/futures/backtest?${q.toString()}`);
      if (!bt.available || !bt.totalEvents) { out.textContent = bt.message || 'Sin suficientes entradas.'; return; }
      out.innerHTML = `<div class="ctx-bt-kpis">
        <div class="ctx-bt-kpi"><span>Simuladas</span><b class="mono">${bt.totalEvents}</b></div>
        <div class="ctx-bt-kpi"><span>TP / SL / Tiempo</span><b class="mono">${bt.tpHits} / ${bt.slHits} / ${bt.timeHits}</b></div>
        <div class="ctx-bt-kpi"><span>Win Rate</span><b class="mono ${bt.winRatePct >= 50 ? 'text-green' : 'text-red'}">${bt.winRatePct}%</b></div>
        <div class="ctx-bt-kpi"><span>Expectativa neta</span><b class="mono ${bt.avgRetPct >= 0 ? 'text-green' : 'text-red'}">${bt.avgRetPct >= 0 ? '+' : ''}${bt.avgRetPct}%</b></div>
        <div class="ctx-bt-kpi"><span>Profit Factor</span><b class="mono">${bt.profitFactor ?? '—'}</b></div>
      </div><div class="muted" style="margin-top:5px; font-size:11px;">${bt.candlesTested} velas · Com. ida/vuelta Futuros taker: ${bt.feeRoundTripPct}%.</div>`;
    } catch (err) {
      out.textContent = `Error: ${err.message}`;
    }
  });

  setInterval(() => {
    if (!document.hidden) loadFuturesReport().catch(() => {});
  }, 10000);

  refreshAll().catch((err) => showFeedback(err.message, 'err'));
})();
