(() => {
  const $ = (id) => document.getElementById(id);

  const state = {
    status: null,
    symbol: 'BTCUSDT',
    interval: '15m',
    side: 'LONG',
    leverage: 2,
    minNotional: 100,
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

  function connectWs() {
    if (state.ws) {
      try { state.ws.onclose = null; state.ws.close(); } catch (_) {}
      state.ws = null;
    }
    const stream = `${state.symbol.toLowerCase()}@kline_${state.interval}`;
    const ws = new WebSocket(`wss://fstream.binance.com/ws/${stream}`);
    state.ws = ws;
    ws.onopen = () => {
      $('fc-live-badge').className = 'live-badge on';
      $('fc-live-text').textContent = 'LIVE';
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        const k = msg.k;
        if (!k || !state.candleSeries) return;
        const bar = {
          time: Math.floor(Number(k.t) / 1000),
          open: Number(k.o), high: Number(k.h), low: Number(k.l), close: Number(k.c),
        };
        state.candleSeries.update(bar);
        $('fc-price').textContent = String(bar.close);
      } catch (_) {}
    };
    ws.onclose = () => {
      $('fc-live-badge').className = 'live-badge off';
      $('fc-live-text').textContent = 'OFF';
    };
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
    state.minNotional = Number((m.filters && m.filters.minNotional) || state.minNotional || 100);
    state.lastFundingPct = Number(prem.lastFundingPct || 0);
    $('fk-funding').textContent = prem.lastFundingPct !== undefined ? `${prem.lastFundingPct >= 0 ? '+' : ''}${prem.lastFundingPct}%` : '—';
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

  async function loadStatusAndAccount() {
    const [st, acct, ev] = await Promise.all([
      api('/api/futures/status'),
      api('/api/futures/account'),
      api('/api/futures/events'),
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

    const eBody = $('fut-tbody-events');
    const evs = ev.events || [];
    eBody.innerHTML = evs.length
      ? evs.map((r) => `<tr><td class="mono muted">${String(r.ts).replace('T', ' ').slice(0, 19)}</td><td class="mono"><strong>${r.symbol}</strong></td><td><b>${r.side}</b></td><td class="mono">${r.leverage}×</td><td class="mono">$${Number(r.margin_usdt).toFixed(2)}</td><td class="mono">$${Number(r.notional_usdt).toFixed(2)}</td><td class="mono">${r.entry_price}</td><td class="mono">${r.tp_price} / ${r.sl_price}</td><td class="mono text-red">${r.liq_price}</td><td><span class="badge badge-neutral">${r.status}</span></td><td class="muted">${r.nota || ''}</td></tr>`).join('')
      : '<tr><td colspan="11" class="empty">Sin registros aún.</td></tr>';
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
    $('fut-margin').value = Math.max(5, Math.ceil(v.margin));
    $('fut-sl').value = v.slPct;
    state.leverage = v.lev;
    document.querySelectorAll('.lev-btn').forEach((x) => {
      x.classList.toggle('active', Number(x.dataset.lev) === v.lev);
    });
    showFeedback(`Parámetros del estudio aplicados: Margen $${$('fut-margin').value} · ${v.lev}× ISOLATED · SL ${v.slPct}%.`, 'ok');
    doPreview();
  });

  refreshAll().catch((err) => showFeedback(err.message, 'err'));
})();
