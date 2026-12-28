(() => {
  const $ = (id) => document.getElementById(id);

  const state = {
    status: null,
    symbol: 'BTCUSDT',
    interval: '15m',
    side: 'LONG',
    leverage: 2,
    minNotional: 100,
    stepSize: '0.001',
    lastPrice: 0,
    lastContext: null,
    lastFundingPct: 0.01,
    chart: null,
    candleSeries: null,
    ema20Series: null,
    ema50Series: null,
    priceLines: [],
    ws: null,
  };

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

  function calcEmaSeries(candles, period) {
    const out = [];
    if (candles.length < period) return out;
    const k = 2 / (period + 1);
    let ema = 0;
    for (let i = 0; i < period; i += 1) ema += candles[i].close;
    ema /= period;
    out.push({ time: candles[period - 1].time, value: ema });
    for (let i = period; i < candles.length; i += 1) {
      ema = candles[i].close * k + ema * (1 - k);
      out.push({ time: candles[i].time, value: ema });
    }
    return out;
  }

  function initChart() {
    if (state.chart || !window.LightweightCharts) return;
    const LWC = window.LightweightCharts;
    const el = $('fut-chart');
    if (!el) return;
    state.chart = LWC.createChart(el, {
      layout: { background: { type: LWC.ColorType.Solid, color: '#ffffff' }, textColor: '#344054', fontSize: 11 },
      grid: { vertLines: { color: '#f2f4f7' }, horzLines: { color: '#eaecf0' } },
      rightPriceScale: { borderColor: '#e4e7ec' },
      timeScale: { borderColor: '#e4e7ec', timeVisible: true, rightOffset: 6 },
    });
    state.candleSeries = state.chart.addSeries(LWC.CandlestickSeries, {
      upColor: '#059669', downColor: '#dc2626',
      borderUpColor: '#059669', borderDownColor: '#dc2626',
      wickUpColor: '#059669', wickDownColor: '#dc2626',
    });
    state.ema20Series = state.chart.addSeries(LWC.LineSeries, { color: '#f59e0b', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
    state.ema50Series = state.chart.addSeries(LWC.LineSeries, { color: '#111827', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
    window.addEventListener('resize', () => {
      if (state.chart && el.clientWidth > 0) state.chart.applyOptions({ width: el.clientWidth });
    });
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

  let wsReconnectTimer = null;
  let restPollTimer = null;
  let lastWsTickMs = 0;

  function stopRestPoll() {
    if (restPollTimer) {
      clearInterval(restPollTimer);
      restPollTimer = null;
    }
  }

  async function pollLiveCandleOnce() {
    try {
      const data = await api(`/api/futures/klines?symbol=${encodeURIComponent(state.symbol)}&interval=${encodeURIComponent(state.interval)}&limit=20`);
      const rows = data.candles || [];
      if (rows.length && state.candleSeries) {
        const last = rows[rows.length - 1];
        const bar = {
          time: Math.floor(last.openTime / 1000),
          open: last.open, high: last.high, low: last.low, close: last.close,
        };
        state.candleSeries.update(bar);
        $('fc-price').textContent = String(bar.close);
        state.lastPrice = bar.close;
      }
    } catch (_) {}
  }

  function startRestPoll() {
    stopRestPoll();
    $('fc-live-badge').className = 'live-badge on';
    $('fc-live-text').textContent = 'LIVE (5s)';
    pollLiveCandleOnce();
    restPollTimer = setInterval(pollLiveCandleOnce, 5000);
  }

  function connectWs() {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    stopRestPoll();
    if (state.ws) {
      try { state.ws.onclose = null; state.ws.onerror = null; state.ws.close(); } catch (_) {}
      state.ws = null;
    }
    const stream = `${state.symbol.toLowerCase()}@kline_${state.interval}`;
    let opened = false;
    lastWsTickMs = 0;
    $('fc-live-badge').className = 'live-badge warn';
    $('fc-live-text').textContent = 'CONECTANDO';

    // Watchdog: si el WS no entrega velas en 4s (bloqueo ISP o stream silencioso), activar LIVE (5s) via servidor Frankfurt
    const fallbackTimer = setTimeout(() => {
      if (!opened || Date.now() - lastWsTickMs > 4000) {
        startRestPoll();
      }
    }, 4000);

    try {
      const ws = new WebSocket(`wss://fstream.binance.com/ws/${stream}`);
      state.ws = ws;

      ws.onopen = () => {
        opened = true;
        $('fc-live-badge').className = 'live-badge on';
        $('fc-live-text').textContent = 'LIVE';
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          const k = msg.k;
          if (!k || !state.candleSeries) return;
          lastWsTickMs = Date.now();
          stopRestPoll();
          $('fc-live-badge').className = 'live-badge on';
          $('fc-live-text').textContent = 'LIVE';
          const bar = {
            time: Math.floor(Number(k.t) / 1000),
            open: Number(k.o), high: Number(k.h), low: Number(k.l), close: Number(k.c),
          };
          state.candleSeries.update(bar);
          $('fc-price').textContent = String(bar.close);
          state.lastPrice = bar.close;
        } catch (_) {}
      };
      ws.onerror = () => {
        clearTimeout(fallbackTimer);
        if (!lastWsTickMs) startRestPoll();
      };
      ws.onclose = () => {
        clearTimeout(fallbackTimer);
        if (!lastWsTickMs) {
          startRestPoll();
        } else {
          startRestPoll();
          wsReconnectTimer = setTimeout(connectWs, 15000);
        }
      };
    } catch (_) {
      clearTimeout(fallbackTimer);
      startRestPoll();
    }
  }

  async function loadKlines(limit = 300) {
    initChart();
    $('fc-symbol').textContent = state.symbol;
    const data = await api(`/api/futures/klines?symbol=${encodeURIComponent(state.symbol)}&interval=${encodeURIComponent(state.interval)}&limit=${limit}`);
    const candles = (data.candles || []).map((c) => ({
      time: Math.floor(c.openTime / 1000),
      open: c.open, high: c.high, low: c.low, close: c.close,
    }));
    if (state.candleSeries && candles.length) {
      state.candleSeries.setData(candles);
      state.ema20Series.setData(calcEmaSeries(candles, 20));
      state.ema50Series.setData(calcEmaSeries(candles, 50));
      $('fc-price').textContent = String(candles[candles.length - 1].close);
      state.chart.timeScale().fitContent();
    }
    connectWs();
  }

  async function loadMarketAndContext() {
    const [m, ctx] = await Promise.all([
      api(`/api/futures/market?symbol=${encodeURIComponent(state.symbol)}`),
      api(`/api/futures/context?symbol=${encodeURIComponent(state.symbol)}&interval=${encodeURIComponent(state.interval)}`),
    ]);

    const prem = m.premium || {};
    state.minNotional = Number((m.filters && m.filters.minNotional) || state.minNotional || 50);
    state.stepSize = (m.filters && m.filters.stepSize) || state.stepSize || '0.001';
    state.lastPrice = Number(m.lastPrice || prem.markPrice || 0);
    state.lastFundingPct = Number(prem.lastFundingPct || 0);
    state.lastContext = ctx && ctx.available ? ctx : null;
    $('fk-funding').textContent = prem.lastFundingPct !== undefined ? `${prem.lastFundingPct >= 0 ? '+' : ''}${prem.lastFundingPct}%` : '—';
    updateTicketAssistant();
    updateViabilityCalc();
    $('fk-funding').className = `kpi-value mono ${prem.lastFundingPct >= 0.05 ? 'text-amber' : ''}`;
    if (prem.nextFundingTime) {
      const mins = Math.max(0, Math.round((prem.nextFundingTime - Date.now()) / 60000));
      $('fk-next-funding').textContent = `Próximo en ${Math.floor(mins / 60)}h ${mins % 60}m`;
    }
    $('fk-mark').textContent = `${prem.markPrice || '—'} / ${m.lastPrice || '—'}`;
    $('fk-oi').textContent = m.openInterest !== null ? `Open Interest: ${Number(m.openInterest).toLocaleString('es-SV', { maximumFractionDigits: 2 })}` : 'Open Interest: —';

    const fb = $('fut-tbody-funding');
    const fh = m.fundingHistory || [];
    fb.innerHTML = fh.length
      ? fh.slice().reverse().map((f) => `<tr><td class="mono muted">${new Date(f.fundingTime).toISOString().replace('T', ' ').slice(0, 16)}</td><td class="mono ${f.fundingPct >= 0.05 ? 'text-amber' : ''}">${f.fundingPct >= 0 ? '+' : ''}${f.fundingPct}%</td><td class="mono">${f.markPrice || '—'}</td></tr>`).join('')
      : '<tr><td colspan="3" class="empty">Sin datos de funding.</td></tr>';

    if (ctx && ctx.available) {
      const b = $('fctx-badge');
      b.textContent = ctx.statusLabel.toUpperCase();
      b.className = `badge ${ctx.statusTone === 'ok' ? 'badge-green' : ctx.statusTone === 'warn' ? 'badge-warn' : ctx.statusTone === 'err' ? 'badge-red' : 'badge-neutral'}`;
      $('fctx-score').textContent = `${ctx.score}/100`;
      $('fctx-range').textContent = `${ctx.metrics.rangePosPct}%`;
      $('fctx-rsi').textContent = ctx.metrics.rsi14 ?? '—';
      $('fctx-atr').textContent = `${ctx.metrics.atrPct}%`;
      $('fctx-ema').textContent = `${ctx.metrics.distEma20Pct >= 0 ? '+' : ''}${ctx.metrics.distEma20Pct}%`;
      $('fctx-vol').textContent = `${ctx.metrics.relVol}×`;
      $('fctx-htf').textContent = ctx.metrics.htfTrend;
    }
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

      if (wf) {
        wf.innerHTML = `
          <div class="acct-box"><span>Total operaciones</span><b class="mono">${s.totalTrades || 0}</b><small>TP ${s.tpHits || 0} · SL ${s.slHits || 0} · En curso ${s.inProgress || 0}</small></div>
          <div class="acct-box"><span>Win Rate (cerradas)</span><b class="mono ${s.winRatePct >= 50 ? 'text-green' : s.winRatePct !== null ? 'text-red' : ''}">${s.winRatePct !== null && s.winRatePct !== undefined ? `${s.winRatePct}%` : '—'}</b><small>Sobre TP/SL alcanzados</small></div>
          <div class="acct-box acct-box-green"><span>Ganancias brutas</span><b class="mono text-green">${fmt(s.totalGrossProfit)}</b><small>Por precio (sin fee)</small></div>
          <div class="acct-box acct-box-red"><span>Pérdidas brutas</span><b class="mono text-red">${fmt(s.totalGrossLoss)}</b><small>Por precio (sin fee)</small></div>
          <div class="acct-box acct-box-amber"><span>− Fees totales</span><b class="mono text-amber">-$${Number(s.totalFees || 0).toFixed(4)}</b><small>Ida/vuelta ${s.feeRoundTripPct || 0.1}%</small></div>
          <div class="acct-box acct-box-ink"><span>= Resultado neto</span><b class="mono ${Number(s.totalNet || 0) >= 0 ? 'text-green' : 'text-red'}">${fmt(s.totalNet)}</b><small>Incluye en curso</small></div>`;
      }

      const trades = rep.trades || [];
      eBody.innerHTML = trades.length
        ? trades.map((r, idx) => {
            const pill = r.outcome === 'TP' ? 'sim-pill-tp' : r.outcome === 'SL' ? 'sim-pill-sl' : 'sim-pill-time';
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
              <td><button type="button" class="btn btn-outline btn-sm btn-fut-plot" data-idx="${idx}" title="Dibujar entrada, TP, SL y liquidación en el gráfico">Ver</button></td>
            </tr>`;
          }).join('')
        : '<tr><td colspan="14" class="empty">Sin registros aún.</td></tr>';

      // Si no hay vista previa activa, mostrar en el gráfico la operación EN CURSO más reciente del par actual
      if (state.priceLines.length === 0) {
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
    const [st, acct] = await Promise.all([
      api('/api/futures/status'),
      api('/api/futures/account'),
    ]);
    state.status = st;
    $('fut-env-badge').textContent = st.useTestnet ? 'TESTNET' : 'PRODUCCION';
    $('fut-env-badge').className = `badge ${st.useTestnet ? 'badge-warn' : 'badge-red'}`;
    $('fut-mode-badge').textContent = st.dryRun ? 'DRY_RUN' : 'REAL';
    $('fut-lev-cap-badge').textContent = `Tope: ${st.maxLeverage}×`;
    $('fut-safety-banner').classList.toggle('is-prod', !st.useTestnet && !st.dryRun);
    $('fut-btn-exec').textContent = st.dryRun ? `Simular ${state.side}` : `Ejecutar ${state.side}`;

    if (acct.hasCredentials) {
      $('fk-balance').textContent = `$${Number(acct.totalWalletBalance || 0).toFixed(2)}`;
      $('fk-avail').textContent = `Disponible: $${Number(acct.availableBalance || 0).toFixed(2)}`;
      const up = Number(acct.totalUnrealizedProfit || 0);
      $('fk-upnl').textContent = `${up >= 0 ? '+' : ''}$${up.toFixed(4)}`;
      $('fk-upnl').className = `kpi-value mono ${up > 0 ? 'text-green' : up < 0 ? 'text-red' : ''}`;
      $('fk-pos-count').textContent = `${(acct.positions || []).length} posiciones abiertas`;
    } else {
      $('fk-balance').textContent = 'Sin claves';
      $('fk-avail').textContent = 'Configura FUTURES_API_KEY';
      $('fk-upnl').textContent = '—';
      $('fk-pos-count').textContent = 'Modo solo lectura / simulación';
    }

    const pBody = $('fut-tbody-pos');
    const pos = acct.positions || [];
    pBody.innerHTML = pos.length
      ? pos.map((p) => `<tr><td class="mono"><strong>${p.symbol}</strong></td><td class="${p.side === 'LONG' ? 'text-green' : 'text-red'}"><b>${p.side}</b></td><td class="mono">${Math.abs(p.positionAmt)}</td><td class="mono">${p.entryPrice}</td><td class="mono">${p.leverage}× ${p.isolated ? 'ISO' : 'CROSS'}</td><td class="mono ${p.unrealizedProfit >= 0 ? 'text-green' : 'text-red'}">${p.unrealizedProfit >= 0 ? '+' : ''}$${p.unrealizedProfit.toFixed(4)}</td><td><button class="btn btn-danger-outline btn-sm btn-fut-close" data-sym="${p.symbol}">Cerrar</button></td></tr>`).join('')
      : '<tr><td colspan="7" class="empty">Sin posiciones abiertas.</td></tr>';

    await loadFuturesReport();
  }

  function getPayload() {
    return {
      symbol: $('fut-symbol').value.trim().toUpperCase(),
      side: state.side,
      marginUsdt: Number($('fut-margin').value),
      leverage: state.leverage,
      tpPct: Number($('fut-tp').value),
      slPct: Number($('fut-sl').value),
    };
  }

  async function doPreview() {
    try {
      const pv = await api('/api/futures/preview', { method: 'POST', body: JSON.stringify(getPayload()) });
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
    await Promise.all([loadStatusAndAccount(), loadKlines(300), loadMarketAndContext()]);
  }

  document.querySelectorAll('.fut-qp').forEach((b) => b.addEventListener('click', () => {
    state.symbol = b.dataset.symbol;
    $('fut-symbol').value = state.symbol;
    drawPreviewLines(null);
    $('fut-preview')?.classList.add('hidden');
    refreshAll();
  }));
  document.querySelectorAll('#fc-tf-group .tf-btn').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('#fc-tf-group .tf-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.interval = b.dataset.tf;
    loadKlines(300);
    loadMarketAndContext();
  }));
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
  $('fc-fit').addEventListener('click', () => state.chart?.timeScale().fitContent());
  $('fc-history').addEventListener('click', () => loadKlines(1500));

  $('fut-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const pv = await doPreview();
    if (!pv) return;
    if (!pv.canExecute) {
      showFeedback(pv.warnings.join(' ') || 'No cumple filtros de seguridad.', 'err');
      return;
    }
    const modeTxt = pv.dryRun ? 'SIMULACIÓN (DRY_RUN)' : pv.useTestnet ? 'TESTNET REAL' : 'PRODUCCIÓN DINERO REAL';
    if (!confirm(`¿Confirmar ${pv.side} ${pv.symbol} (${modeTxt})?\nMargen: $${pv.marginUsdt} · ${pv.leverage}× ISOLATED (Notional $${pv.notionalUsdt})\nLiq. est.: ${pv.liquidationPrice}\nTP: ${pv.tpPrice} | SL: ${pv.slPrice}`)) return;
    try {
      const res = await api('/api/futures/execute', { method: 'POST', body: JSON.stringify(getPayload()) });
      showFeedback(res.simulated ? `Simulación guardada en registro de Futuros (${pv.side} ${pv.symbol}).` : `Orden ejecutada y protegida con MARK_PRICE (${pv.symbol}).`, 'ok');
      await loadStatusAndAccount();
    } catch (err) {
      showFeedback(err.message, 'err');
    }
  });

  $('fut-tbody-pos').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.btn-fut-close');
    if (!btn) return;
    const sym = btn.dataset.sym;
    if (!confirm(`¿Cerrar posición ${sym} a precio de mercado?`)) return;
    try {
      await api('/api/futures/close-position', { method: 'POST', body: JSON.stringify({ symbol: sym }) });
      showFeedback(`Posición ${sym} cerrada a mercado.`, 'ok');
      await loadStatusAndAccount();
    } catch (err) {
      showFeedback(err.message, 'err');
    }
  });

  $('fsim-run').addEventListener('click', async () => {
    const out = $('fsim-out');
    out.textContent = 'Simulando con velas reales de Binance USDS-M...';
    try {
      const q = new URLSearchParams({
        symbol: state.symbol,
        interval: state.interval,
        candles: $('fsim-candles').value,
        minScore: $('fsim-score').value,
        tpPct: $('fsim-tp').value,
        slPct: $('fsim-sl').value,
      });
      const bt = await api(`/api/futures/backtest?${q.toString()}`);
      if (!bt.available || !bt.totalEvents) {
        out.textContent = bt.message || 'No hubo suficientes entradas simuladas.';
        return;
      }
      out.innerHTML =
        `<div class="ctx-bt-kpis">
          <div class="ctx-bt-kpi"><span>Simuladas</span><b class="mono">${bt.totalEvents}</b></div>
          <div class="ctx-bt-kpi"><span>TP / SL / Tiempo</span><b class="mono">${bt.tpHits} / ${bt.slHits} / ${bt.timeHits}</b></div>
          <div class="ctx-bt-kpi"><span>Win Rate</span><b class="mono ${bt.winRatePct >= 50 ? 'text-green' : 'text-red'}">${bt.winRatePct}%</b></div>
          <div class="ctx-bt-kpi"><span>Expectativa neta</span><b class="mono ${bt.avgRetPct >= 0 ? 'text-green' : 'text-red'}">${bt.avgRetPct >= 0 ? '+' : ''}${bt.avgRetPct}%</b></div>
          <div class="ctx-bt-kpi"><span>Profit Factor</span><b class="mono">${bt.profitFactor ?? '—'}</b></div>
        </div>
        <div class="muted" style="margin-top:5px; font-size:11px;">${bt.candlesTested} velas · Com. ida/vuelta Futuros taker: ${bt.feeRoundTripPct}%. Simulación histórica — no garantiza resultados futuros.</div>`;
    } catch (err) {
      out.textContent = `Error: ${err.message}`;
    }
  });

  function computeSafeMarginForMinNotional(minNotional, leverage, price, stepSize) {
    const step = Number(stepSize) || 0.001;
    const p = Number(price) || 0;
    const lev = Math.max(1, Number(leverage) || 2);
    if (p <= 0 || step <= 0) return Math.ceil(minNotional / lev);
    const minSteps = Math.max(1, Math.ceil((minNotional / p) / step));
    const exactQty = minSteps * step;
    const exactNotional = exactQty * p;
    // Margen redondeado hacia arriba (+1% colchon por movimiento de precio)
    return Math.ceil((exactNotional / lev) * 1.01);
  }

  function buildMarketSuggestion() {
    const ctx = state.lastContext;
    if (!ctx || !ctx.available) return null;
    const m = ctx.metrics || {};
    const atrPct = Number(m.atrPct || 0.6);
    const funding = Number(state.lastFundingPct || 0);

    // Determinar direccion sugerida por tendencia 3TF y score
    let side = 'LONG';
    const curB = m.curTrend === 'Bajista';
    const htfB = m.htfTrend === 'Bajista';
    const htf2B = m.htf2Trend === 'Bajista';
    const bearCount = [curB, htfB, htf2B].filter(Boolean).length;
    const bullCount = [m.curTrend === 'Alcista', m.htfTrend === 'Alcista', m.htf2Trend === 'Alcista'].filter(Boolean).length;

    let tone = 'neutral';
    let title = 'Amarillo · Mercado neutral / esperar';
    let reason = 'Tendencias mixtas. Mantén apalancamiento bajo o espera confirmación.';

    if (ctx.volatilityLevel === 'Alta') {
      tone = 'warn';
      side = bearCount > bullCount ? 'SHORT' : 'LONG';
      title = `Amarillo · Alta volatilidad (${side} cauteloso)`;
      reason = `ATR alto (${atrPct}%). Se sugiere 1×–2× y SL más amplio para evitar cierres por mechas.`;
    } else if (bearCount >= 2 && m.rsi14 > 35 && funding >= -0.04) {
      tone = 'ok';
      side = 'SHORT';
      title = `Verde · Tendencia bajista (${bearCount}/3)`;
      reason = `Mayoría bajista (${m.curTrend}/${m.htfTrend}/${m.htf2Trend}) y RSI ${m.rsi14}. Se sugiere SHORT conservador.`;
    } else if (ctx.score >= 65 && bullCount >= 2 && m.rsi14 < 70 && funding < 0.05) {
      tone = 'ok';
      side = 'LONG';
      title = `Verde · Favorable LONG (${ctx.score}/100)`;
      reason = `Confluencia alcista (${bullCount}/3), RSI ${m.rsi14} equilibrado y funding normal (${funding}%).`;
    } else if (ctx.score <= 38) {
      tone = 'err';
      side = bearCount >= bullCount ? 'SHORT' : 'LONG';
      title = `Rojo · Zona extendida / riesgo (${ctx.score}/100)`;
      reason = 'Precio extendido o en contra de tendencia. Mejor esperar retroceso antes de entrar.';
    } else if (Math.abs(funding) >= 0.05) {
      tone = 'warn';
      side = funding > 0 ? 'SHORT' : 'LONG';
      title = `Amarillo · Funding elevado (${funding}%)`;
      reason = 'El costo por mantener abierta cada 8h está alto. Evita posiciones largas innecesarias.';
    }

    // SL/TP basados en ATR garantizando R:R >= 1.5 bruto (~1.35 neto con fees)
    const slPct = Number(Math.max(0.8, Math.min(3.5, atrPct * 1.6)).toFixed(2));
    const tpPct = Number(Math.max(1.2, Math.min(6.0, slPct * 1.6)).toFixed(2));
    const maxLev = Number(state.status?.maxLeverage || 3);
    const leverage = ctx.volatilityLevel === 'Alta' ? 1 : tone === 'ok' ? Math.min(2, maxLev) : Math.min(2, maxLev);
    const marginUsdt = computeSafeMarginForMinNotional(state.minNotional, leverage, state.lastPrice, state.stepSize);

    return { side, leverage, marginUsdt, tpPct, slPct, tone, title, reason };
  }

  function updateTicketAssistant() {
    const s = buildMarketSuggestion();
    const rDot = $('ft-tl-red');
    const yDot = $('ft-tl-yellow');
    const gDot = $('ft-tl-green');
    const lbl = $('ft-assist-label');
    const rsn = $('ft-assist-reason');
    if (!s || !lbl || !rsn) return;

    if (rDot && yDot && gDot) {
      rDot.classList.toggle('is-active', s.tone === 'err');
      yDot.classList.toggle('is-active', s.tone === 'neutral' || s.tone === 'warn');
      gDot.classList.toggle('is-active', s.tone === 'ok');
    }
    lbl.textContent = s.title;
    rsn.textContent = `${s.reason} · Sugerencia: ${s.side} ${s.leverage}× · $${s.marginUsdt} margen · TP +${s.tpPct}% / SL -${s.slPct}%.`;
  }

  $('ft-btn-assist')?.addEventListener('click', () => {
    const s = buildMarketSuggestion();
    if (!s) {
      showFeedback('Aún se está cargando el análisis de mercado.', 'warn');
      return;
    }
    state.side = s.side;
    $('btn-side-long').classList.toggle('active', s.side === 'LONG');
    $('btn-side-short').classList.toggle('active', s.side === 'SHORT');
    state.leverage = s.leverage;
    document.querySelectorAll('.lev-btn').forEach((x) => {
      x.classList.toggle('active', Number(x.dataset.lev) === s.leverage);
    });
    $('fut-margin').value = s.marginUsdt;
    $('fut-tp').value = s.tpPct;
    $('fut-sl').value = s.slPct;
    $('fut-btn-exec').textContent = state.status?.dryRun ? `Simular ${s.side}` : `Ejecutar ${s.side}`;
    showFeedback(`Ticket asistido (${s.title}): ${s.side} ${s.leverage}× · $${s.marginUsdt} · TP +${s.tpPct}% / SL -${s.slPct}%. Revisa antes de confirmar.`, s.tone === 'ok' ? 'ok' : s.tone === 'err' ? 'err' : 'info');
    doPreview();
  });

  function updateViabilityCalc() {
    const cap = Math.max(1, Number($('fv-capital')?.value || 128));
    const riskPct = Math.max(0.1, Number($('fv-risk-pct')?.value || 1));
    const slPct = Math.max(0.2, Number($('fv-sl')?.value || 1.2));
    const lev = Math.max(1, Math.min(3, Number($('fv-lev')?.value || 2)));
    const feeRoundTripPct = (Number(state.status?.estTakerFeePct || 0.05)) * 2;
    const minNotional = Number(state.minNotional || 100);

    const riskUsd = cap * (riskPct / 100);
    const totalLossPctPerTrade = (slPct + feeRoundTripPct) / 100;
    const idealNotional = totalLossPctPerTrade > 0 ? riskUsd / totalLossPctPerTrade : 0;
    const effectiveNotional = Math.max(idealNotional, minNotional);
    const requiredMargin = effectiveNotional / lev;
    const actualLossUsd = effectiveNotional * totalLossPctPerTrade;
    const actualRiskPct = (actualLossUsd / cap) * 100;
    const streak5Usd = actualLossUsd * 5;
    const streak5Pct = (streak5Usd / cap) * 100;
    const liqDistPct = (1 / lev - 0.004) * 100;
    const minLevForMargin = requiredMargin > 0 ? Math.ceil(minNotional / cap) : 1;

    if ($('fv-risk-usd')) $('fv-risk-usd').textContent = `$${riskUsd.toFixed(2)} (${riskPct}%)`;
    if ($('fv-notional')) $('fv-notional').textContent = `$${effectiveNotional.toFixed(2)}`;
    if ($('fv-margin')) $('fv-margin').textContent = `$${requiredMargin.toFixed(2)} (${lev}×)`;
    if ($('fv-min-notional')) $('fv-min-notional').textContent = `$${minNotional} (${state.symbol})`;
    if ($('fv-liq')) $('fv-liq').textContent = `~-${liqDistPct.toFixed(1)}%`;
    if ($('fv-streak5')) $('fv-streak5').textContent = `-$${streak5Usd.toFixed(2)} (${streak5Pct.toFixed(1)}%)`;

    const badge = $('fv-badge');
    const verdict = $('fv-verdict');
    if (!badge || !verdict) return;

    const reasons = [];
    let tone = 'ok';

    if (requiredMargin > cap) {
      tone = 'err';
      reasons.push(`Tu capital ($${cap}) no alcanza el margen mínimo ($${requiredMargin.toFixed(2)}) para abrir ${state.symbol} ($${minNotional} notional) a ${lev}×. Necesitarías ≥${minLevForMargin}× o cambiar a un par con mínimo menor (ej. ETH/SOL).`);
    } else if (actualRiskPct > 4 || streak5Pct > 20) {
      tone = 'err';
      reasons.push(`El riesgo real por SL ($${actualLossUsd.toFixed(2)} = ${actualRiskPct.toFixed(1)}% del capital) es demasiado alto para una cuenta de $${cap}. Una racha de 5 SL te quitaría ${streak5Pct.toFixed(1)}%.`);
    } else if (actualRiskPct > 2 || Math.abs(state.lastFundingPct) >= 0.05) {
      tone = 'warn';
      if (actualRiskPct > 2) reasons.push(`Riesgo real por SL: ${actualRiskPct.toFixed(1)}% ($${actualLossUsd.toFixed(2)}), ligeramente arriba del rango ideal (1%–2%).`);
      if (Math.abs(state.lastFundingPct) >= 0.05) reasons.push(`Funding rate elevado (${state.lastFundingPct}% cada 8h).`);
    } else {
      reasons.push(`Configuración equilibrada: con $${requiredMargin.toFixed(2)} de margen ISOLATED a ${lev}× cubres $${effectiveNotional.toFixed(2)} notional, tu pérdida real en SL sería ~$${actualLossUsd.toFixed(2)} (${actualRiskPct.toFixed(1)}% de $${cap}) y te quedan $${Math.max(0, cap - requiredMargin).toFixed(2)} libres a salvo.`);
    }

    if (tone === 'ok') {
      badge.textContent = 'VIABLE · CONSERVADOR';
      badge.className = 'badge badge-green';
    } else if (tone === 'warn') {
      badge.textContent = 'PRECAUCIÓN';
      badge.className = 'badge badge-warn';
    } else {
      badge.textContent = 'NO VIABLE CON ESTOS PARÁMETROS';
      badge.className = 'badge badge-red';
    }
    verdict.textContent = reasons.join(' ');
    state.lastViability = { margin: Number(requiredMargin.toFixed(2)), lev, slPct };
  }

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
    const safeMargin = Math.max(
      Math.ceil(v.margin),
      computeSafeMarginForMinNotional(state.minNotional, v.lev, state.lastPrice, state.stepSize)
    );
    $('fut-margin').value = safeMargin;
    $('fut-sl').value = v.slPct;
    $('fut-tp').value = Number(Math.max(Number($('fut-tp').value || 1.5), v.slPct * 1.5).toFixed(2));
    state.leverage = v.lev;
    document.querySelectorAll('.lev-btn').forEach((x) => {
      x.classList.toggle('active', Number(x.dataset.lev) === v.lev);
    });
    showFeedback(`Parámetros del estudio aplicados (ajustado al stepSize real): Margen $${safeMargin} · ${v.lev}× ISOLATED · TP ${$('fut-tp').value}% / SL ${v.slPct}%.`, 'ok');
    doPreview();
  });

  $('fut-btn-report-refresh')?.addEventListener('click', loadFuturesReport);
  $('fut-btn-csv')?.addEventListener('click', () => {
    const trades = state.lastReport?.trades || [];
    if (!trades.length) return showFeedback('No hay operaciones para exportar.', 'info');
    const header = ['fecha', 'par', 'lado', 'apalancamiento', 'margen_usdt', 'entrada', 'salida_actual', 'tp', 'sl', 'bruto_usdt', 'fee_usdt', 'neto_usdt', 'roe_pct', 'resultado'];
    const rows = trades.map((r) => [r.ts, r.symbol, r.side, r.leverage, r.margin_usdt, r.entry_price, r.exitPrice, r.tp_price, r.sl_price, r.grossPnl, r.feesUsdt, r.netPnl, r.roePct, r.outcome]);
    const csv = [header.join(','), ...rows.map((x) => x.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `informe-futuros-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $('fut-tbody-events')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.btn-fut-plot');
    if (!btn) return;
    const t = state.lastReport?.trades?.[Number(btn.dataset.idx)];
    if (!t) return;
    if (t.symbol !== state.symbol) {
      state.symbol = t.symbol;
      $('fut-symbol').value = t.symbol;
      await loadKlines(300);
    }
    drawPreviewLines({
      symbol: t.symbol,
      side: t.side,
      entryPrice: t.entry_price,
      tpPrice: t.tp_price,
      slPrice: t.sl_price,
      liquidationPrice: t.liq_price,
    });
    document.querySelector('#fut-chart')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  // Auto-actualizar informe contable de operaciones cada 10s
  setInterval(() => {
    if (!document.hidden) loadFuturesReport().catch(() => {});
  }, 10000);

  refreshAll().catch((err) => showFeedback(err.message, 'err'));
})();
