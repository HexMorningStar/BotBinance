(() => {
  const CHART_STATE_KEY = 'binance_bot_chart_state_v1';

  function loadChartState() {
    try {
      const raw = localStorage.getItem(CHART_STATE_KEY);
      if (!raw) return {};
      return JSON.parse(raw) || {};
    } catch (_) {
      return {};
    }
  }

  function saveChartState() {
    try {
      const payload = {
        symbol: state.chartSymbol,
        interval: state.chartInterval,
        visibleRange: state.tvChart ? state.tvChart.timeScale().getVisibleRange() : null,
      };
      localStorage.setItem(CHART_STATE_KEY, JSON.stringify(payload));
    } catch (_) { }
  }

  const savedChart = loadChartState();

  const state = {
    status: null,
    balances: [],
    openOrders: [],
    bitacora: [],
    lastPreview: null,
    pendingPayload: null,
    // Grafico TradingView Lightweight Charts + WebSocket LIVE
    chartSymbol: savedChart.symbol || 'BTCUSDT',
    chartInterval: savedChart.interval || '15m',
    savedVisibleRange: savedChart.visibleRange || null,
    hasRestoredRange: false,
    firstOpenPrice: null,
    tvChart: null,
    candleSeries: null,
    volumeSeries: null,
    ema20Series: null,
    ema50Series: null,
    showEma: localStorage.getItem('bot_show_ema') !== '0',
    lastCandleCount: 0,
    priceLines: [],
    klineWs: null,
    klineReconnectTimer: null,
    trackerItems: [],
    trackerAuto: true,
    trackerTimer: null,
    freeUsdt: null,
    lastContext: null,
    multiWs: null,
    multiWsKey: '',
    perfChart: null,
    perfSeries: null,
    readOnly: false,
    soundEnabled: false,
    lastChartPrice: null,
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(message, type = 'ok') {
    const container = $('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateX(14px)';
      toast.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
      setTimeout(() => toast.remove(), 220);
    }, 4000);
  }

  function flashElement(el, newVal, prevVal) {
    if (!el || !Number.isFinite(newVal) || !Number.isFinite(prevVal) || newVal === prevVal) return;
    const cls = newVal > prevVal ? 'flash-up' : 'flash-down';
    el.classList.remove('flash-up', 'flash-down');
    void el.offsetWidth; // trigger reflow to restart animation
    el.classList.add(cls);
  }

  function showFeedback(message, type = 'ok') {
    const box = $('feedback-box');
    box.className = `alert alert-${type}`;
    box.textContent = message;
    box.classList.remove('hidden');
    showToast(message, type);
  }

  function hideFeedback() {
    $('feedback-box').classList.add('hidden');
  }

  function statusPillClass(st) {
    const s = String(st || '').toUpperCase();
    if (['FILLED', 'SIMULACION', 'OK'].includes(s)) return 'st-ok';
    if (['NEW', 'PARTIALLY_FILLED'].includes(s)) return 'st-info';
    if (['CANCELED', 'EXPIRED'].includes(s)) return 'st-warn';
    if (['ERROR', 'REJECTED'].includes(s)) return 'st-err';
    return 'st-info';
  }

  function appendFeed(level, message) {
    const feed = $('live-feed');
    const empty = feed.querySelector('.empty');
    if (empty) empty.remove();

    const item = document.createElement('div');
    item.className = 'feed-item';
    const time = new Date().toLocaleTimeString('es-SV', { hour12: false });
    const cls = level === 'error' ? 'text-red' : level === 'ok' ? 'text-green' : 'text-blue';
    item.className = `feed-item ${level === 'error' ? 'feed-error' : level === 'ok' ? 'feed-ok' : ''}`;
    item.innerHTML = `<span class="mono muted">${escapeHtml(time)}</span><span class="${cls}">${escapeHtml(message)}</span>`;
    feed.prepend(item);

    while (feed.children.length > 60) {
      feed.lastChild.remove();
    }
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'BinanceBotUI',
      },
      ...options,
    });
    if (res.status === 401 && path !== '/api/login') {
      window.location.href = '/login.html';
      throw new Error('Sesión expirada. Redirigiendo al inicio de sesión...');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Error HTTP ${res.status}`);
    }
    return data;
  }

  function getFormPayload() {
    const tagEl = $('input-entry-tag');
    return {
      symbol: $('input-symbol').value.trim().toUpperCase(),
      usdtAmount: Number($('input-amount').value),
      tpPct: Number($('input-tp').value),
      slTriggerPct: Number($('input-sl-trigger').value),
      slLimitPct: Number($('input-sl-limit').value),
      limitOffsetPct: Number($('input-offset').value),
      entryTag: tagEl ? tagEl.value.trim() : '',
    };
  }

  function renderStatus() {
    const s = state.status;
    if (!s) return;

    $('prod-banner').classList.toggle('hidden', s.useTestnet);

    const envBadge = $('badge-env');
    envBadge.textContent = s.environment;
    envBadge.className = `badge ${s.useTestnet ? 'badge-info' : 'badge-red'}`;

    const modeBadge = $('badge-mode');
    modeBadge.textContent = s.dryRun ? 'DRY_RUN (SIMULACIÓN)' : 'REAL';
    modeBadge.className = `badge ${s.dryRun ? 'badge-green' : 'badge-warn'}`;

    const keysBadge = $('badge-keys');
    keysBadge.textContent = s.hasCredentials ? 'CLAVES OK' : 'SIN CLAVES';
    keysBadge.className = `badge ${s.hasCredentials ? 'badge-green' : 'badge-warn'}`;

    const tgBadge = $('badge-tg');
    tgBadge.textContent = s.hasTelegram ? 'TG: ON' : 'TG: OFF';
    tgBadge.className = `badge ${s.hasTelegram ? 'badge-green' : 'badge-neutral'}`;

    const killBtn = $('btn-kill');
    killBtn.textContent = s.killSwitch ? 'Kill Switch: ON' : 'Kill Switch: Off';
    killBtn.classList.toggle('btn-kill-on', Boolean(s.killSwitch));

    const dot = $('btn-stream').querySelector('.dot');
    dot.className = `dot ${s.streamRunning ? 'on' : ''}`;
    $('btn-stream-label').textContent = s.streamRunning
      ? `Stream: On (${s.streamMode || 'ws'})`
      : 'Stream: Off';

    $('kpi-caps').textContent = `Tope orden: $${s.maxOrderUsdt} · Diario: $${s.maxDailyUsdt}`;
    const dailyUsed = s.summary ? Number(s.summary.dailyUsedUsdt || 0) : 0;
    const dailyPct = s.maxDailyUsdt > 0 ? Math.min(100, (dailyUsed / s.maxDailyUsdt) * 100) : 0;
    $('kpi-daily').textContent = `$${dailyUsed.toFixed(2)}`;
    const barEl = $('kpi-daily-bar');
    if (barEl) {
      barEl.style.width = `${dailyPct.toFixed(1)}%`;
      barEl.className = `kpi-meter-fill ${dailyPct >= 85 ? 'danger' : dailyPct >= 55 ? 'warn' : ''}`;
    }
    $('kpi-daily-hint').textContent = `${dailyPct.toFixed(0)}% de $${s.maxDailyUsdt} USDT`;
    $('kpi-logfile').textContent = s.logFile || 'bitacora.csv';
    const syncEl = $('side-sync');
    if (syncEl) syncEl.textContent = `Sync: ${new Date().toLocaleTimeString('es-SV', { hour12: false })}`;

    const cfgStrip = $('cfg-strip');
    if (cfgStrip) {
      cfgStrip.textContent =
        `MAX_ORDER=$${s.maxOrderUsdt} · MAX_DAILY=$${s.maxDailyUsdt} · MAX_OPEN=${s.maxOpenPositions || 3} · ` +
        `FEE=${s.estimatedFeePct}%/lado · OCO_RETRIES=${s.ocoMaxRetries} · DB=${s.sqliteEnabled ? 'SQLite+CSV' : 'CSV'}`;
    }

    const shEl = $('side-stream-health');
    if (shEl && s.streamHealth) {
      const h = s.streamHealth;
      shEl.textContent = h.running
        ? `Stream: OK${h.lastEventAgoSec !== null ? ` · ${h.lastEventAgoSec}s` : ''}`
        : h.downForSec > 0
          ? `Stream: OFF (${h.downForSec}s)`
          : 'Stream: OFF';
      shEl.className = `side-sync mono ${h.running ? 'text-green' : h.downForSec > 120 ? 'text-red' : ''}`;
    }

    const logoutBtn = $('btn-logout');
    if (logoutBtn) logoutBtn.classList.toggle('hidden', !s.authEnabled);
    const secBtn = $('btn-security');
    if (secBtn) secBtn.classList.toggle('hidden', !s.authEnabled);
  }

  function renderBalances() {
    const filter = $('filter-asset').value.trim().toUpperCase();
    const tbody = $('tbody-balances');
    const list = state.balances.filter((b) => !filter || b.asset.includes(filter));

    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="empty">No hay saldos para mostrar</td></tr>';
      return;
    }

    const disabledAttr = state.readOnly ? 'disabled' : '';
    tbody.innerHTML = list
      .map((b) => {
        const isUsdt = b.asset === 'USDT';
        const actions = isUsdt || Number(b.free) <= 0
          ? '<span class="muted">—</span>'
          : `<div class="row-actions">
              <button class="btn btn-safe-outline btn-sm btn-protect-oco" ${disabledAttr} data-asset="${escapeHtml(b.asset)}" data-free="${escapeHtml(b.free)}" data-tip="Coloca una orden OCO (Take Profit + Stop Loss) para proteger tu saldo libre de ${escapeHtml(b.asset)}." type="button">Proteger OCO</button>
              <button class="btn btn-danger-outline btn-sm btn-emg-sell" ${disabledAttr} data-asset="${escapeHtml(b.asset)}" data-free="${escapeHtml(b.free)}" data-tip="Cancela ventas abiertas en ${escapeHtml(b.asset)}USDT y vende todo el saldo libre a precio de mercado." type="button">Vender Emerg.</button>
            </div>`;
        return `
        <tr>
          <td class="mono"><strong>${escapeHtml(b.asset)}</strong></td>
          <td class="mono">${escapeHtml(b.free)}</td>
          <td class="mono muted">${escapeHtml(b.locked)}</td>
          <td>${actions}</td>
        </tr>`;
      })
      .join('');
  }

  function sideTypeBadge(side, type) {
    const s = String(side || '').toUpperCase();
    const t = String(type || '').toUpperCase();
    const sCls = s === 'BUY' ? 'side-buy' : s === 'SELL' ? 'side-sell' : '';
    const isOco = t.includes('OCO');
    return `<span class="side-tag ${sCls}">${escapeHtml(s || '—')}</span>` +
      (isOco ? `<span class="side-tag side-oco">${escapeHtml(t)}</span>` : `<span class="muted">${escapeHtml(t)}</span>`);
  }

  function renderOpenOrders() {
    const tbody = $('tbody-orders');
    if (state.openOrders.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty">No hay órdenes abiertas</td></tr>';
      return;
    }

    const disabledAttr = state.readOnly ? 'disabled' : '';
    tbody.innerHTML = state.openOrders
      .map(
        (o) => `
        <tr>
          <td class="mono"><strong>${escapeHtml(o.symbol)}</strong></td>
          <td class="mono muted">${escapeHtml(o.orderId)}</td>
          <td>${sideTypeBadge(o.side, o.type)}</td>
          <td class="mono">${escapeHtml(o.price)}</td>
          <td class="mono">${escapeHtml(o.stopPrice && Number(o.stopPrice) > 0 ? o.stopPrice : '—')}</td>
          <td class="mono">${escapeHtml(o.origQty)}</td>
          <td><span class="status-pill ${statusPillClass(o.status)}">${escapeHtml(o.status)}</span></td>
          <td>
            <button class="btn btn-danger-outline btn-sm btn-cancel-order" ${disabledAttr} data-symbol="${escapeHtml(o.symbol)}" data-id="${escapeHtml(o.orderId)}" data-tip="Cancela esta orden abierta en Binance (pide confirmación antes)." type="button">
              Cancelar
            </button>
          </td>
        </tr>`
      )
      .join('');
  }

  function isSimulatedRow(r) {
    if (!r) return true;
    const st = String(r.estado || '').toUpperCase();
    const id = String(r.order_id || '').toUpperCase();
    const nota = String(r.nota || '').toUpperCase();
    return st === 'SIMULACION' || id.startsWith('SIM-') || nota.includes('DRY_RUN') || nota.includes('(TESTNET)');
  }

  function renderBitacora() {
    const tbody = $('tbody-bitacora');
    const realRows = state.bitacora.filter((r) => !isSimulatedRow(r));
    $('kpi-logs').textContent = String(realRows.length);

    if (state.status && state.status.summary && $('bt-summary-pills')) {
      const sm = state.status.summary;
      $('bt-summary-pills').textContent =
        `Reales: ${sm.totalReales ?? realRows.length} · Compras: ${sm.comprasReales} · OCO: ${sm.ventasOco} · Err: ${sm.errores}`;
    }

    const pairFilter = ($('filter-bt-pair')?.value || '').trim().toUpperCase();
    const statusFilter = ($('filter-bt-status')?.value || '').trim().toUpperCase();

    const filtered = state.bitacora.filter((r) => {
      // Por defecto oculta simulaciones/Testnet; solo se muestran si se filtra explicitamente SIMULACION
      if (statusFilter !== 'SIMULACION' && isSimulatedRow(r)) return false;
      if (pairFilter && !String(r.par || '').toUpperCase().includes(pairFilter)) return false;
      if (statusFilter && String(r.estado || '').toUpperCase() !== statusFilter) return false;
      return true;
    });

    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty">Sin registros que coincidan con el filtro</td></tr>';
      return;
    }

    tbody.innerHTML = filtered
      .map((r) => {
        const shortDate = r.fecha ? r.fecha.replace('T', ' ').slice(0, 19) : '';
        return `
          <tr>
            <td class="mono muted">${escapeHtml(shortDate)}</td>
            <td class="mono"><strong>${escapeHtml(r.par)}</strong></td>
            <td>${sideTypeBadge(r.lado, r.tipo)}</td>
            <td class="mono">${escapeHtml(r.precio)}</td>
            <td class="mono">${escapeHtml(r.cantidad)}</td>
            <td class="mono">${escapeHtml(r.total_usdt)}</td>
            <td><span class="status-pill ${statusPillClass(r.estado)}">${escapeHtml(r.estado)}</span></td>
            <td class="mono">${escapeHtml(r.pnl_estimado || '—')}</td>
            <td class="muted">${escapeHtml(r.nota)}</td>
          </tr>`;
      })
      .join('');
  }

  function renderPreview(pv) {
    state.lastPreview = pv ? { ...pv, source: 'preview' } : null;
    $('preview-box').classList.remove('hidden');
    $('preview-price-now').textContent = `Actual: ${pv.currentPrice}`;
    $('pv-buy').textContent = `${pv.buyPrice} ${pv.quoteAsset}`;
    $('pv-qty').textContent = `${pv.quantity} ${pv.baseAsset}`;
    $('pv-total').textContent = `${pv.totalUsdt} ${pv.quoteAsset}`;
    $('pv-filters').textContent = `${pv.stepSize} / $${pv.minAllowedUsdt}`;
    $('pv-be').textContent = `${pv.breakEvenPrice} (~$${pv.estimatedFeesUsdt} fee)`;
    $('pv-tp').textContent = `${pv.tpPrice} (+${pv.estimatedPnlTp} USDT neto)`;
    $('pv-sl').textContent = `${pv.slStopPrice} / ${pv.slLimitPrice} (${pv.estimatedPnlSl} USDT)`;
    const rrEl = $('pv-rr');
    if (rrEl) {
      if (pv.riskReward !== null && pv.riskReward !== undefined) {
        rrEl.textContent = `1 : ${pv.riskReward}`;
        rrEl.className = `mono ${pv.riskReward >= 1.5 ? 'text-green' : pv.riskReward >= 1 ? 'text-amber' : 'text-red'}`;
      } else {
        rrEl.textContent = '—';
        rrEl.className = 'mono';
      }
    }

    const warnBox = $('preview-warnings');
    const allWarnings = [...(pv.warnings || [])];
    if (pv.riskReward !== null && pv.riskReward !== undefined && Number(pv.riskReward) < 1.3) {
      allWarnings.push(`Relación R:R baja (1:${pv.riskReward}). Idealmente busca ≥ 1:1.5 para que las ganancias compensen los SL.`);
    }
    if (allWarnings.length > 0) {
      warnBox.textContent = allWarnings.join(' ');
      warnBox.classList.remove('hidden');
    } else {
      warnBox.classList.add('hidden');
    }

    if (pv.symbol !== state.chartSymbol) {
      state.chartSymbol = pv.symbol;
      state.savedVisibleRange = null;
      saveChartState();
      loadCandles();
    } else {
      saveChartState();
      drawChart();
    }
  }

  // ==========================================================
  // Aviso sonoro discreto (Web Audio API, sin archivos extra)
  // ==========================================================
  function playChime(type = 'info') {
    if (!state.soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = type === 'error' ? 280 : type === 'ok' ? 660 : 520;
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.26);
    } catch (_) { }
  }

  function applyReadOnlyState() {
    const btn = $('btn-readonly');
    btn.textContent = state.readOnly ? 'Solo vista: ON' : 'Solo vista: Off';
    btn.classList.toggle('btn-readonly-on', state.readOnly);
    $('btn-execute').disabled = state.readOnly;
    updateDynamicCta();
    renderOpenOrders();
    renderBalances();
    renderTracker();
  }

  function updateDynamicCta() {
    const btn = $('btn-execute');
    if (!btn) return;
    if (state.readOnly) {
      btn.textContent = 'Solo vista activo';
      return;
    }
    const sym = ($('input-symbol')?.value || 'BTCUSDT').trim().toUpperCase();
    const amt = Number($('input-amount')?.value || 0);
    btn.textContent = amt > 0 ? `Ejecutar ${sym} · $${amt}` : `Ejecutar ${sym}`;
  }

  // ==========================================================
  // Modulo Tracker en vivo de operaciones abiertas
  // ==========================================================
  function renderDashboardPnlSummary() {
    const netEl = $('dash-pnl-net');
    if (!netEl) return;

    let totalNet = 0;
    let totalTp = 0;
    let totalSl = 0;
    let totalActiveVal = 0;
    let totalInvested = 0;

    for (const it of state.trackerItems || []) {
      if (it.kind !== 'POSITION') continue;
      if (Number.isFinite(it.unrealizedPnlNet)) totalNet += it.unrealizedPnlNet;
      if (Number.isFinite(it.projectedTpNet)) totalTp += it.projectedTpNet;
      if (Number.isFinite(it.projectedSlNet)) totalSl += it.projectedSlNet;
      if (Number.isFinite(it.currentValueUsdt)) totalActiveVal += it.currentValueUsdt;
      if (Number.isFinite(it.investedUsdt)) totalInvested += it.investedUsdt;
    }

    netEl.textContent = `${totalNet >= 0 ? '+' : ''}$${totalNet.toFixed(4)}`;
    netEl.className = `mono pnl-strip-val ${totalNet > 0 ? 'text-green' : totalNet < 0 ? 'text-red' : ''}`;

    $('dash-pnl-tp').textContent = `+$${Math.max(0, totalTp).toFixed(4)}`;
    $('dash-pnl-sl').textContent = `${totalSl < 0 ? '-' : ''}$${Math.abs(totalSl).toFixed(4)}`;
    $('dash-active-val').textContent = totalInvested > 0
      ? `$${totalActiveVal.toFixed(2)} (inv. $${totalInvested.toFixed(2)})`
      : `$${totalActiveVal.toFixed(2)}`;

    const eqEl = $('dash-total-equity');
    if (eqEl) {
      if (state.freeUsdt !== null) {
        eqEl.textContent = `$${(state.freeUsdt + totalActiveVal).toFixed(2)}`;
      } else {
        eqEl.textContent = '—';
      }
    }
  }

  function renderTracker() {
    renderDashboardPnlSummary();
    const grid = $('tracker-grid');
    if (!grid) return;
    const items = state.trackerItems || [];
    $('tracker-count').textContent = String(items.length);
    const navPill = $('nav-tracker-count');
    if (navPill) navPill.textContent = String(items.length);

    if (items.length === 0) {
      grid.innerHTML =
        `<div class="tracker-empty empty-cta">
           <span>No hay operaciones abiertas ni órdenes pendientes en este momento.</span>
           <button type="button" class="btn btn-primary btn-sm" id="btn-empty-new-op">Crear primera operación</button>
         </div>`;
      $('btn-empty-new-op')?.addEventListener('click', () => switchSection('overview'));
      return;
    }

    const disabledAttr = state.readOnly ? 'disabled' : '';

    grid.innerHTML = items
      .map((it, idx) => {
        if (it.kind === 'PENDING_BUY') {
          const distStr =
            it.diffPct !== null && Number.isFinite(it.diffPct)
              ? `${it.diffPct >= 0 ? '+' : ''}${it.diffPct.toFixed(2)}%`
              : '—';
          return `
            <article class="tr-card">
              <div class="tr-top">
                <div class="tr-pair">
                  <strong class="mono">${escapeHtml(it.symbol)}</strong>
                  <span class="status-pill st-info" data-tip="Orden LIMIT BUY esperando ejecutarse en Binance.">COMPRA PENDIENTE</span>
                </div>
                <span class="tr-pct mono text-blue" data-tip="Distancia porcentual desde el precio actual hasta tu precio límite de compra.">${distStr}</span>
              </div>
              <div class="tr-metrics">
                <div class="tr-metric" data-tip="Precio límite donde quieres comprar.">
                  <span>Precio objetivo</span>
                  <b class="mono text-blue">${formatPrice(it.entryPrice)}</b>
                </div>
                <div class="tr-metric" data-tip="Último precio de mercado en Binance.">
                  <span>Precio actual</span>
                  <b class="mono">${formatPrice(it.currentPrice)}</b>
                </div>
                <div class="tr-metric" data-tip="Cantidad a comprar.">
                  <span>Cantidad</span>
                  <b class="mono">${escapeHtml(it.quantity)}</b>
                </div>
              </div>
              <div class="tr-foot">
                <span>ID: <b class="mono">${escapeHtml(it.orderId)}</b></span>
                <div class="row-actions">
                  <button class="btn btn-outline btn-sm btn-tr-chart" data-idx="${idx}" type="button" data-tip="Abrir ${escapeHtml(it.symbol)} en el gráfico con su línea de compra.">Ver gráfico</button>
                  <button class="btn btn-danger-outline btn-sm btn-cancel-order" ${disabledAttr} data-symbol="${escapeHtml(it.symbol)}" data-id="${escapeHtml(it.orderId)}" type="button">Cancelar</button>
                </div>
              </div>
            </article>`;
        }

        // Posicion abierta (con OCO o SELL abierto)
        const isWin = it.stateLabel === 'EN_GANANCIA';
        const isCovering = it.stateLabel === 'CUBRIENDO_COMISION';
        const isLoss = it.stateLabel === 'EN_PERDIDA';
        const cardCls = !it.hasOco || isCovering ? 'tr-warn' : isWin ? 'tr-win' : isLoss ? 'tr-loss' : '';
        const pillCls = !it.hasOco || isCovering ? 'st-warn' : isWin ? 'st-ok' : isLoss ? 'st-err' : 'st-info';
        const pillText = !it.hasOco
          ? 'SIN OCO'
          : isWin
            ? 'EN GANANCIA'
            : isCovering
              ? 'CUBRIENDO COMISIÓN'
              : isLoss
                ? 'EN PÉRDIDA'
                : 'PROTEGIDA';

        const pctStr =
          it.diffPct !== null && Number.isFinite(it.diffPct)
            ? `${it.diffPct >= 0 ? '+' : ''}${it.diffPct.toFixed(2)}%`
            : '—';
        const pctCls = isWin ? 'text-green' : isCovering ? 'text-amber' : isLoss ? 'text-red' : 'text-blue';

        const pnlNetStr =
          it.unrealizedPnlNet !== null && Number.isFinite(it.unrealizedPnlNet)
            ? `${it.unrealizedPnlNet >= 0 ? '+' : ''}${it.unrealizedPnlNet.toFixed(4)} USDT`
            : '—';

        const feePctVal = Number(it.feePct ?? (state.status ? state.status.estimatedFeePct : 0.1));
        const feeBreakdownHtml =
          it.unrealizedPnlGross !== null && it.estimatedFeesUsdt !== null
            ? `<div class="muted mono" style="font-size:10.5px;">
                 Bruto: <b class="${it.unrealizedPnlGross >= 0 ? 'text-green' : 'text-red'}">${it.unrealizedPnlGross >= 0 ? '+' : ''}${it.unrealizedPnlGross.toFixed(4)}</b>
                 · Fee Binance (${feePctVal}%×2): <b class="text-amber">-${it.estimatedFeesUsdt.toFixed(4)}</b>
                 ${isCovering && it.distanceToBePct > 0 ? `· Falta <b class="text-amber">+${it.distanceToBePct.toFixed(2)}%</b> a BE` : ''}
               </div>`
            : '';

        const barHtml =
          it.progressPct !== null && it.tpPrice && it.slStopPrice
            ? `
              <div class="tr-range-wrap" data-tip="Posición del precio actual entre Stop Loss (${formatPrice(it.slStopPrice)}) y Take Profit (${formatPrice(it.tpPrice)}). Azul = entrada, Plata = break-even.">
                <div class="tr-range-labels mono">
                  <span class="text-red">SL ${formatPrice(it.slStopPrice)}</span>
                  <span class="text-silver">${it.breakEvenPrice ? `BE ${formatPrice(it.breakEvenPrice)}` : ''}</span>
                  <span class="text-green">TP ${formatPrice(it.tpPrice)}</span>
                </div>
                <div class="tr-track">
                  ${it.entryMarkerPct !== null ? `<span class="tr-marker-entry" style="left:${it.entryMarkerPct.toFixed(1)}%"></span>` : ''}
                  ${it.beMarkerPct !== null ? `<span class="tr-marker-be" style="left:${it.beMarkerPct.toFixed(1)}%"></span>` : ''}
                  <span class="tr-marker-now ${isWin ? 'win' : isLoss ? 'loss' : ''}" style="left:${it.progressPct.toFixed(1)}%"></span>
                </div>
                <div class="tr-range-labels mono">
                  <span>Colchón SL: ${it.distanceToSlPct !== null ? `${it.distanceToSlPct.toFixed(2)}%` : '—'}</span>
                  <span>A TP: ${it.distanceToTpPct !== null ? `${it.distanceToTpPct.toFixed(2)}%` : '—'}</span>
                </div>
              </div>`
            : '';

        const projHtml =
          it.projectedTpNet !== null || it.projectedSlNet !== null
            ? `
              <div class="tr-proj-grid">
                <div class="tr-proj proj-tp" title="Ganancia neta aproximada si se llena el Take Profit (descontando comisiones).">
                  <span>Ganancia aprox. TP</span>
                  <b class="mono text-green">${it.projectedTpNet !== null ? `+${it.projectedTpNet.toFixed(4)} (${it.projectedTpPct !== null ? `+${it.projectedTpPct.toFixed(2)}%` : '—'})` : '—'}</b>
                </div>
                <div class="tr-proj proj-sl" title="Pérdida neta aproximada si se llena el Stop Loss límite (descontando comisiones).">
                  <span>Pérdida aprox. SL</span>
                  <b class="mono text-red">${it.projectedSlNet !== null ? `${it.projectedSlNet.toFixed(4)} (${it.projectedSlPct !== null ? `${it.projectedSlPct.toFixed(2)}%` : '—'})` : '—'}</b>
                </div>
                <div class="tr-proj proj-rr" title="Relación Riesgo/Beneficio neta de esta operación.">
                  <span>R:R · Valor actual</span>
                  <b class="mono">${it.riskReward !== null ? `1:${it.riskReward}` : '—'} · $${it.currentValueUsdt !== null ? it.currentValueUsdt.toFixed(2) : '—'}</b>
                </div>
              </div>`
            : '';

        const canMoveBe =
          it.hasOco &&
          it.breakEvenPrice &&
          it.currentPrice > it.breakEvenPrice &&
          (!it.slStopPrice || it.slStopPrice < it.breakEvenPrice * 0.999);

        const baseAsset = it.symbol.replace(/USDT$/, '');
        return `
          <article class="tr-card ${cardCls}">
            <div class="tr-top">
              <div class="tr-pair">
                <strong class="mono">${escapeHtml(it.symbol)}</strong>
                <span class="status-pill ${pillCls}">${pillText}</span>
                ${it.orderListId ? `<span class="muted mono" style="font-size:10px;">OCO #${escapeHtml(it.orderListId)}</span>` : ''}
              </div>
              <span class="tr-pct mono ${pctCls}" data-tip="Porcentaje actual sobre (+) o bajo (−) tu precio de entrada (${escapeHtml(it.entrySource)}).">${pctStr}</span>
            </div>

            <div class="tr-metrics">
              <div class="tr-metric" data-tip="Precio de compra tomado de ${escapeHtml(it.entrySource)}.">
                <span>Entrada (${escapeHtml(it.entrySource)})</span>
                <b class="mono text-blue">${formatPrice(it.entryPrice)}</b>
              </div>
              <div class="tr-metric" data-tip="Último precio de mercado en tiempo real.">
                <span>Precio actual</span>
                <b class="mono">${formatPrice(it.currentPrice)}</b>
              </div>
              <div class="tr-metric" data-tip="Ganancia o pérdida neta no realizada (descontando comisiones de entrada y salida en Binance).">
                <span>PnL neto est.</span>
                <b class="mono ${pctCls}">${pnlNetStr}</b>
              </div>
            </div>

            ${feeBreakdownHtml}
            ${projHtml}
            ${barHtml}

            <div class="tr-foot">
              <span class="mono">Cant: <b>${escapeHtml(it.quantity)}</b> ${escapeHtml(baseAsset)}</span>
              <div class="row-actions">
                ${canMoveBe ? `<button class="btn btn-safe-outline btn-sm btn-move-be" ${disabledAttr} data-idx="${idx}" type="button" data-tip="Cancela la OCO actual y coloca una nueva subiendo el Stop Loss al Break-even (${formatPrice(it.breakEvenPrice)}) para asegurar la operación sin pérdida.">SL a BE</button>` : ''}
                ${it.hasOco ? `<button class="btn btn-outline btn-sm btn-edit-oco" ${disabledAttr} data-idx="${idx}" type="button" title="Ajustar TP y SL de esta OCO.">Ajustar OCO</button>` : ''}
                <button class="btn btn-outline btn-sm btn-tr-chart" data-idx="${idx}" type="button" data-tip="Ver ${escapeHtml(it.symbol)} en el gráfico con su entrada, BE, TP y SL reales.">Ver gráfico</button>
                <button class="btn btn-danger-outline btn-sm btn-emg-sell" ${disabledAttr} data-asset="${escapeHtml(baseAsset)}" data-free="${escapeHtml(it.quantity)}" type="button" data-tip="Cancela la OCO de ${escapeHtml(it.symbol)} y vende a mercado.">Vender Emerg.</button>
              </div>
            </div>
          </article>`;
      })
      .join('');
  }

  function syncChartLinesWithTracker() {
    const pos = (state.trackerItems || []).find(
      (i) => i.kind === 'POSITION' && i.symbol === state.chartSymbol
    );
    if (pos) {
      // Si hay una posicion activa en el par visible, priorizar siempre sus niveles reales en vivo
      if (!state.lastPreview || state.lastPreview.symbol !== pos.symbol || state.lastPreview.source !== 'preview') {
        state.lastPreview = {
          symbol: pos.symbol,
          source: 'position',
          buyPrice: pos.entryPrice ? formatPrice(pos.entryPrice) : null,
          breakEvenPrice: pos.breakEvenPrice ? formatPrice(pos.breakEvenPrice) : null,
          tpPrice: pos.tpPrice ? formatPrice(pos.tpPrice) : null,
          slStopPrice: pos.slStopPrice ? formatPrice(pos.slStopPrice) : null,
          slLimitPrice: pos.slLimitPrice ? formatPrice(pos.slLimitPrice) : null,
        };
      }
      drawChart();
      renderFsTradeHud();
      return;
    }

    // No hay posicion activa en este par: limpiar cualquier linea de operacion pasada
    if (state.lastPreview && state.lastPreview.source !== 'preview') {
      state.lastPreview = null;
      drawChart();
      renderFsTradeHud();
    } else if (state.lastPreview && state.lastPreview.symbol !== state.chartSymbol) {
      drawChart();
      renderFsTradeHud();
    }
  }

  async function refreshTracker() {
    try {
      const data = await api('/api/tracker');
      state.trackerItems = data.items || [];
      $('tracker-updated').textContent = `Actualizado ${new Date().toLocaleTimeString('es-SV', { hour12: false })}`;
      renderTracker();
      syncChartLinesWithTracker();
      syncMultiStream();
    } catch (err) {
      $('tracker-updated').textContent = `Error: ${err.message}`;
    }
  }

  function syncMultiStream() {
    const syms = [...new Set((state.trackerItems || []).map((i) => i.symbol).filter(Boolean))].sort();
    const key = syms.join(',');
    if (key === state.multiWsKey) return;
    state.multiWsKey = key;

    if (state.multiWs) {
      try { state.multiWs.close(); } catch (_) { }
      state.multiWs = null;
    }
    if (syms.length === 0) return;

    const baseWs = (state.status && state.status.wsStreamUrl) || 'wss://stream.binance.com:9443/ws';
    const combinedBase = baseWs.replace(/\/ws$/, '/stream?streams=');
    const streams = syms.map((s) => `${s.toLowerCase()}@miniTicker`).join('/');
    const ws = new WebSocket(`${combinedBase}${streams}`);
    state.multiWs = ws;

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        const d = msg.data || msg;
        if (d && d.s && d.c) {
          updateTrackerLivePrice(String(d.s).toUpperCase(), Number(d.c));
        }
      } catch (_) { }
    };
  }

  async function loadPerformance() {
    const tbody = $('tbody-performance');
    if (!tbody) return;
    try {
      const p = await api('/api/performance');
      if (!p || !p.available) {
        tbody.innerHTML = '<tr><td colspan="12" class="empty">Configura tus claves API para ver el rendimiento real.</td></tr>';
        return;
      }
      state.lastPerformance = p;
      const pnlEl = $('perf-total-pnl');
      pnlEl.textContent = `${p.totalNetPnl >= 0 ? '+' : ''}$${p.totalNetPnl.toFixed(4)}`;
      pnlEl.className = `kpi-value mono ${p.totalNetPnl > 0 ? 'text-green' : p.totalNetPnl < 0 ? 'text-red' : ''}`;
      $('perf-trades-count').textContent = `${p.totalClosed} operaciones cerradas`;
      $('perf-winrate').textContent = p.winRatePct !== null ? `${p.winRatePct}%` : '—';
      $('perf-winloss').textContent = `${p.wins} G / ${p.losses} P`;
      $('perf-avg').textContent = `+$${p.avgWin.toFixed(3)} / $${p.avgLoss.toFixed(3)}`;
      $('perf-dd').textContent = `Max drawdown: $${p.maxDrawdown.toFixed(4)}`;
      const formatAssetFee = (val) => {
        const n = Number(val);
        if (!Number.isFinite(n)) return String(val);
        return n.toFixed(8).replace(/\.?0+$/, '');
      };
      const feeStr = Object.entries(p.feesByAsset || {}).map(([a, v]) => `${formatAssetFee(v)} ${a}`).join(' · ');
      $('perf-fees').textContent = feeStr || '0';

      // Cascada contable: a dónde fue cada centavo
      const a = p.accounting || {};
      const wf = $('perf-waterfall');
      if (wf) {
        const fmt = (v) => `${Number(v || 0) >= 0 ? '+' : ''}$${Number(v || 0).toFixed(4)}`;
        const fmtAbs = (v) => `$${Number(v || 0).toFixed(4)}`;
        wf.innerHTML = `
          <div class="acct-box" title="Suma de USDT invertidos en compras cerradas (emparejadas FIFO).">
            <span>Total invertido</span>
            <b class="mono">${fmtAbs(a.totalInvestedUsdt)}</b>
            <small>Compras cerradas</small>
          </div>
          <div class="acct-box" title="Suma de USDT recuperados en ventas cerradas antes de comisiones.">
            <span>Total recuperado</span>
            <b class="mono">${fmtAbs(a.totalProceedsUsdt)}</b>
            <small>Ventas brutas</small>
          </div>
          <div class="acct-box acct-box-green" title="Ganancia solo por diferencia de precio en operaciones ganadoras (antes de comisiones).">
            <span>Ganancias brutas</span>
            <b class="mono text-green">${fmt(a.totalGrossProfit)}</b>
            <small>${a.grossWins || 0} lotes en positivo</small>
          </div>
          <div class="acct-box acct-box-red" title="Pérdida solo por diferencia de precio en operaciones perdedoras (antes de comisiones).">
            <span>Pérdidas brutas</span>
            <b class="mono text-red">${fmt(a.totalGrossLoss)}</b>
            <small>Por precio (sin fee)</small>
          </div>
          <div class="acct-box acct-box-amber" title="Suma de comisiones de compra + venta en equivalente USDT.">
            <span>− Comisiones totales</span>
            <b class="mono text-amber">-$${Number(a.totalFeesUsdt || 0).toFixed(4)}</b>
            <small>Compra $${Number(a.totalBuyFeesUsdt || 0).toFixed(4)} · Venta $${Number(a.totalSellFeesUsdt || 0).toFixed(4)}</small>
          </div>
          <div class="acct-box acct-box-ink" title="Conciliación exacta: Ganancias brutas + Pérdidas brutas − Comisiones totales = Neto real.">
            <span>= Resultado neto real</span>
            <b class="mono ${Number(a.totalNetPnl || 0) >= 0 ? 'text-green' : 'text-red'}">${fmt(a.totalNetPnl)}</b>
            <small>PF: ${a.profitFactor !== null && a.profitFactor !== undefined ? a.profitFactor : '—'} · Fee ef.: ${a.effectiveFeePct !== null && a.effectiveFeePct !== undefined ? `${a.effectiveFeePct}%` : '—'}</small>
          </div>`;
      }

      const insightEl = $('perf-fee-insight');
      if (insightEl) {
        const parts = [];
        if (a.feeDragPctOfGrossProfit !== null && a.feeDragPctOfGrossProfit !== undefined) {
          parts.push(`Las comisiones consumieron <b>${a.feeDragPctOfGrossProfit}%</b> de tus ganancias brutas.`);
        }
        if (a.flippedByFeeCount > 0) {
          parts.push(`<b>${a.flippedByFeeCount}</b> operación(es) iban en ganancia/empate por precio pero terminaron en pérdida por la comisión de Binance.`);
        }
        if (a.totalFeesUsdt > 0) {
          parts.push(`Recuerda: tener ≥$1 en BNB reduce el fee de 0.10% a 0.075% y evita sobrantes (dust).`);
        }
        insightEl.innerHTML = parts.join(' ');
      }

      // Desglose por par
      const symBody = $('tbody-perf-symbols');
      if (symBody) {
        const syms = p.bySymbol || [];
        if (!syms.length) {
          symBody.innerHTML = '<tr><td colspan="6" class="empty">Sin operaciones cerradas aún.</td></tr>';
        } else {
          symBody.innerHTML = syms
            .map((s) => `
              <tr>
                <td class="mono"><strong>${escapeHtml(s.symbol)}</strong></td>
                <td class="mono">${s.trades}</td>
                <td class="mono ${s.winRatePct >= 50 ? 'text-green' : 'text-red'}">${s.winRatePct !== null ? `${s.winRatePct}%` : '—'}</td>
                <td class="mono ${s.grossPnl >= 0 ? 'text-green' : 'text-red'}">${s.grossPnl >= 0 ? '+' : ''}$${s.grossPnl.toFixed(4)}</td>
                <td class="mono text-amber">$${s.feesUsdt.toFixed(4)}</td>
                <td class="mono ${s.netPnl >= 0 ? 'text-green' : 'text-red'}"><b>${s.netPnl >= 0 ? '+' : ''}$${s.netPnl.toFixed(4)}</b></td>
              </tr>`)
            .join('');
        }
      }

      // Inventario abierto / dust FIFO
      const openBody = $('tbody-perf-open');
      if (openBody) {
        const inv = p.openInventory || [];
        if (!inv.length) {
          openBody.innerHTML = '<tr><td colspan="5" class="empty">Sin inventario sin emparejar (todo cerrado).</td></tr>';
        } else {
          openBody.innerHTML = inv
            .map((o) => `
              <tr>
                <td class="mono"><strong>${escapeHtml(o.symbol)}</strong></td>
                <td class="mono">${escapeHtml(o.qty)}</td>
                <td class="mono">${formatPrice(o.avgEntryPrice)}</td>
                <td class="mono">$${Number(o.costUsdt || 0).toFixed(4)}</td>
                <td><span class="sim-pill ${o.isDust ? 'sim-pill-time' : 'sim-pill-tp'}">${o.isDust ? 'DUST' : 'ABIERTO'}</span></td>
              </tr>`)
            .join('');
        }
      }

      if ((p.recentClosed || []).length === 0) {
        tbody.innerHTML = '<tr><td colspan="12" class="empty">Aún no hay operaciones cerradas emparejadas (BUY → SELL).</td></tr>';
      } else {
        tbody.innerHTML = p.recentClosed
          .map((c) => {
            const cls = c.classification || (c.netPnl >= 0 ? 'GANANCIA' : 'PÉRDIDA');
            const pillCls = cls === 'GANANCIA' ? 'sim-pill-tp' : cls === 'VOLTEADA POR FEE' ? 'sim-pill-time' : 'sim-pill-sl';
            const cost = Number(c.costUsdt || 0);
            const proc = Number(c.proceedsUsdt !== undefined ? c.proceedsUsdt : cost + Number(c.grossPnl || 0));
            return `
            <tr>
              <td class="mono muted">${escapeHtml(c.sellTime.replace('T', ' ').slice(0, 19))}</td>
              <td class="mono"><strong>${escapeHtml(c.symbol)}</strong></td>
              <td class="mono">${escapeHtml(c.qty)}</td>
              <td class="mono">${formatPrice(c.entryPrice)}</td>
              <td class="mono">${formatPrice(c.exitPrice)}</td>
              <td class="mono">$${cost.toFixed(4)}</td>
              <td class="mono">$${proc.toFixed(4)}</td>
              <td class="mono ${c.grossPnl >= 0 ? 'text-green' : 'text-red'}">${c.grossPnl >= 0 ? '+' : ''}$${c.grossPnl.toFixed(4)}</td>
              <td class="mono text-amber" title="Fee compra: $${Number(c.buyFeeUsdt || 0).toFixed(4)} · Fee venta: $${Number(c.sellFeeUsdt || 0).toFixed(4)}">$${c.feesUsdt.toFixed(4)}</td>
              <td class="mono ${c.netPnl >= 0 ? 'text-green' : 'text-red'}"><b>${c.netPnl >= 0 ? '+' : ''}$${c.netPnl.toFixed(4)}</b></td>
              <td class="mono ${c.netPct >= 0 ? 'text-green' : 'text-red'}">${c.netPct >= 0 ? '+' : ''}${c.netPct.toFixed(2)}%</td>
              <td><span class="sim-pill ${pillCls}">${escapeHtml(cls)}</span></td>
            </tr>`;
          })
          .join('');
      }

      const wrap = $('perf-chart-wrap');
      if (wrap && window.LightweightCharts && (p.equityCurve || []).length > 0) {
        const LWC = window.LightweightCharts;
        if (!state.perfChart) {
          state.perfChart = LWC.createChart(wrap, {
            layout: { background: { type: LWC.ColorType.Solid, color: '#ffffff' }, textColor: '#475467', fontSize: 11 },
            grid: { vertLines: { color: '#f2f4f7' }, horzLines: { color: '#eaecf0' } },
            rightPriceScale: { borderColor: '#e4e7ec' },
            timeScale: { borderColor: '#e4e7ec', timeVisible: true },
          });
          state.perfSeries = state.perfChart.addSeries(LWC.AreaSeries, {
            lineColor: '#0d0d0d',
            topColor: 'rgba(250, 204, 21, 0.45)',
            bottomColor: 'rgba(250, 204, 21, 0.04)',
            lineWidth: 2,
          });
        }
        state.perfSeries.setData(p.equityCurve);
        state.perfChart.timeScale().fitContent();
      }
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="12" class="empty text-red">${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function updateTrackerLivePrice(symbol, livePrice) {
    if (!Number.isFinite(livePrice) || livePrice <= 0 || !state.trackerItems.length) return;
    let changed = false;

    for (const it of state.trackerItems) {
      if (it.symbol !== symbol) continue;
      changed = true;
      it.currentPrice = livePrice;
      it.currentValueUsdt = livePrice * it.quantity;

      if (it.kind === 'PENDING_BUY') {
        if (it.entryPrice > 0) {
          it.diffPct = ((it.entryPrice - livePrice) / livePrice) * 100;
        }
        continue;
      }

      const feePct = Number(it.feePct ?? (state.status ? state.status.estimatedFeePct : 0.1));
      const feeRate = feePct / 100;
      if (it.entryPrice && it.entryPrice > 0) {
        it.breakEvenPrice = it.entryPrice * ((1 + feeRate) / Math.max(0.0001, 1 - feeRate));
        it.diffPct = ((livePrice - it.entryPrice) / it.entryPrice) * 100;
        it.unrealizedPnlGross = (livePrice - it.entryPrice) * it.quantity;
        it.estimatedFeesUsdt = (it.entryPrice + livePrice) * it.quantity * feeRate;
        it.unrealizedPnlNet = it.unrealizedPnlGross - it.estimatedFeesUsdt;
        it.distanceToBePct = ((it.breakEvenPrice - livePrice) / livePrice) * 100;
        if (it.unrealizedPnlNet >= 0) it.stateLabel = 'EN_GANANCIA';
        else if (livePrice > it.entryPrice) it.stateLabel = 'CUBRIENDO_COMISION';
        else it.stateLabel = 'EN_PERDIDA';
      }

      if (it.tpPrice) it.distanceToTpPct = ((it.tpPrice - livePrice) / livePrice) * 100;
      if (it.slStopPrice) it.distanceToSlPct = ((livePrice - it.slStopPrice) / livePrice) * 100;
      if (it.tpPrice && it.slStopPrice && it.tpPrice > it.slStopPrice) {
        const span = it.tpPrice - it.slStopPrice;
        it.progressPct = Math.max(0, Math.min(100, ((livePrice - it.slStopPrice) / span) * 100));
        if (it.entryPrice) it.entryMarkerPct = Math.max(0, Math.min(100, ((it.entryPrice - it.slStopPrice) / span) * 100));
        if (it.breakEvenPrice) it.beMarkerPct = Math.max(0, Math.min(100, ((it.breakEvenPrice - it.slStopPrice) / span) * 100));
      }
    }

    if (changed) {
      $('tracker-updated').textContent = `LIVE ${new Date().toLocaleTimeString('es-SV', { hour12: false })}`;
      renderTracker();
      renderFsTradeHud();
    }
  }

  function startTrackerPolling() {
    if (state.trackerTimer) clearInterval(state.trackerTimer);
    if (!state.trackerAuto) return;
    state.trackerTimer = setInterval(() => {
      refreshTracker();
    }, 5000);
  }

  // ==========================================================
  // Grafico TradingView Lightweight Charts v5 + WebSocket LIVE
  // ==========================================================
  function formatPrice(val) {
    if (!Number.isFinite(val)) return '—';
    if (val >= 1000) return val.toFixed(2);
    if (val >= 10) return val.toFixed(3);
    if (val >= 1) return val.toFixed(4);
    return val.toFixed(6);
  }

  function setLiveBadge(mode, text) {
    const badge = $('chart-live-badge');
    const txt = $('chart-live-text');
    if (!badge || !txt) return;
    badge.className = `live-badge ${mode}`;
    txt.textContent = text;
  }

  function initTvChart() {
    if (state.tvChart) return;
    const container = $('tv-chart-container');
    if (!container || !window.LightweightCharts) return;

    const LWC = window.LightweightCharts;
    const chart = LWC.createChart(container, {
      layout: {
        background: { type: LWC.ColorType.Solid, color: '#ffffff' },
        textColor: '#475467',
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
    });
    const ema50Series = chart.addSeries(LWC.LineSeries, {
      color: '#0d0d0d',
      lineWidth: 1.5,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });

    const ohlcTip = $('chart-ohlc');
    chart.subscribeCrosshairMove((param) => {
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

    // Guardar zoom/desplazamiento al interactuar
    chart.timeScale().subscribeVisibleTimeRangeChange(() => {
      saveChartState();
    });

    // Resize automatico responsivo
    const ro = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0 && h > 0) chart.applyOptions({ width: w, height: h });
    });
    ro.observe(container);

    state.tvChart = chart;
    state.candleSeries = candleSeries;
    state.volumeSeries = volumeSeries;
    state.ema20Series = ema20Series;
    state.ema50Series = ema50Series;
  }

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
    if (!state.tvChart || !state.lastCandleCount) return;
    const total = state.lastCandleCount;
    const visible = Math.min(total, 95);
    state.tvChart.timeScale().setVisibleLogicalRange({
      from: Math.max(0, total - visible),
      to: total + 6,
    });
  }

  function syncQuickPairButtons(symbol) {
    document.querySelectorAll('.qp-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.symbol === symbol);
    });
  }

  function updateHeaderPrice(lastClose) {
    if (!Number.isFinite(lastClose)) return;
    const priceEl = $('chart-last-price');
    flashElement(priceEl, lastClose, state.lastChartPrice);
    state.lastChartPrice = lastClose;
    priceEl.textContent = formatPrice(lastClose);
    if (state.firstOpenPrice && state.firstOpenPrice > 0) {
      const pct = ((lastClose - state.firstOpenPrice) / state.firstOpenPrice) * 100;
      const ch = $('chart-change');
      ch.textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% (${state.chartInterval})`;
      ch.className = `chart-change mono ${pct >= 0 ? 'text-green' : 'text-red'}`;
    }
  }

  function drawChart() {
    if (!state.candleSeries || !window.LightweightCharts) return;
    const LWC = window.LightweightCharts;

    // Limpia price lines anteriores
    for (const pl of state.priceLines) {
      try { state.candleSeries.removePriceLine(pl); } catch (_) { }
    }
    state.priceLines = [];

    const pv = state.lastPreview;
    if (!pv || pv.symbol !== state.chartSymbol) return;

    const defs = [
      { price: Number(pv.tpPrice), title: 'TP', color: '#059669', style: LWC.LineStyle.Solid },
      { price: Number(pv.breakEvenPrice), title: 'BE', color: '#475467', style: LWC.LineStyle.Dashed },
      { price: Number(pv.buyPrice), title: 'BUY', color: '#2563eb', style: LWC.LineStyle.Dashed },
      { price: Number(pv.slStopPrice), title: 'SL', color: '#dc2626', style: LWC.LineStyle.Solid },
      { price: Number(pv.slLimitPrice), title: 'SL LIM', color: '#ef4444', style: LWC.LineStyle.Dotted },
    ];

    for (const d of defs) {
      if (!Number.isFinite(d.price) || d.price <= 0) continue;
      const line = state.candleSeries.createPriceLine({
        price: d.price,
        color: d.color,
        lineWidth: 1,
        lineStyle: d.style,
        axisLabelVisible: true,
        title: d.title,
      });
      state.priceLines.push(line);
    }
  }

  function closeKlineWs() {
    if (state.klineReconnectTimer) {
      clearTimeout(state.klineReconnectTimer);
      state.klineReconnectTimer = null;
    }
    if (state.klineWs) {
      try {
        state.klineWs.onclose = null;
        state.klineWs.onerror = null;
        state.klineWs.close();
      } catch (_) { }
      state.klineWs = null;
    }
  }

  function connectKlineWs() {
    closeKlineWs();
    const baseWs = (state.status && state.status.wsStreamUrl) || 'wss://stream.testnet.binance.vision/ws';
    const streamName = `${state.chartSymbol.toLowerCase()}@kline_${state.chartInterval}`;
    const wsUrl = `${baseWs}/${streamName}`;

    setLiveBadge('warn', 'CONECTANDO');
    const ws = new WebSocket(wsUrl);
    state.klineWs = ws;

    ws.onopen = () => {
      setLiveBadge('on', 'LIVE');
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        const k = msg.k;
        if (!k || !state.candleSeries || !state.volumeSeries) return;
        const timeSec = Math.floor(Number(k.t) / 1000);
        const open = Number(k.o);
        const high = Number(k.h);
        const low = Number(k.l);
        const close = Number(k.c);
        const vol = Number(k.v);

        state.candleSeries.update({ time: timeSec, open, high, low, close });
        state.volumeSeries.update({
          time: timeSec,
          value: vol,
          color: close >= open ? 'rgba(5, 150, 105, 0.28)' : 'rgba(220, 38, 38, 0.24)',
        });
        updateHeaderPrice(close);
        updateTrackerLivePrice(state.chartSymbol, close);
      } catch (_) { }
    };

    ws.onerror = () => {
      setLiveBadge('warn', 'REINTENTANDO');
    };

    ws.onclose = () => {
      if (state.klineWs === ws) {
        setLiveBadge('warn', 'REINTENTANDO');
        state.klineReconnectTimer = setTimeout(() => {
          connectKlineWs();
        }, 3000);
      }
    };
  }

  async function loadCandles(options = {}) {
    initTvChart();
    const symbol = $('input-symbol').value.trim().toUpperCase() || state.chartSymbol || 'BTCUSDT';
    state.chartSymbol = symbol;
    $('chart-symbol').textContent = symbol;
    saveChartState();

    try {
      const reqLimit = Math.min(3000, Math.max(100, Number(options.limit) || 300));
      const data = await api(
        `/api/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(state.chartInterval)}&limit=${reqLimit}`
      );
      const raw = data.candles || [];
      if (state.candleSeries && state.volumeSeries && raw.length > 0) {
        const candles = raw.map((c) => ({
          time: Math.floor(c.openTime / 1000),
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }));
        const volumes = raw.map((c) => ({
          time: Math.floor(c.openTime / 1000),
          value: c.volume,
          color: c.close >= c.open ? 'rgba(5, 150, 105, 0.28)' : 'rgba(220, 38, 38, 0.24)',
        }));

        state.candleSeries.setData(candles);
        state.volumeSeries.setData(volumes);
        state.lastCandleCount = candles.length;
        if (state.ema20Series && state.ema50Series) {
          state.ema20Series.setData(state.showEma ? computeEmaSeries(candles, 20) : []);
          state.ema50Series.setData(state.showEma ? computeEmaSeries(candles, 50) : []);
        }
        state.firstOpenPrice = candles[0].open;
        updateHeaderPrice(candles[candles.length - 1].close);
        syncQuickPairButtons(symbol);
        drawChart();

        if (!options.keepRange) {
          setIdealChartView();
          state.hasRestoredRange = true;
        }
      }
      if (!options.skipWs) {
        connectKlineWs();
      }
      loadEntryContext();
    } catch (err) {
      setLiveBadge('warn', 'ERROR');
      appendFeed('error', `Error cargando velas de ${symbol}: ${err.message}`);
    }
  }

  async function loadEntryContext() {
    const symbol = $('input-symbol').value.trim().toUpperCase() || state.chartSymbol || 'BTCUSDT';
    const interval = state.chartInterval || '15m';
    try {
      const ctx = await api(
        `/api/context?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}`
      );
      if (!ctx || !ctx.available) {
        $('ctx-badge').textContent = 'SIN DATOS';
        $('ctx-badge').className = 'badge badge-neutral';
        $('btn-apply-sl').disabled = true;
        return;
      }
      state.lastContext = ctx;

      const badge = $('ctx-badge');
      badge.textContent = ctx.statusLabel.toUpperCase();
      badge.className = `badge ${ctx.statusTone === 'ok'
          ? 'badge-green'
          : ctx.statusTone === 'warn'
            ? 'badge-warn'
            : ctx.statusTone === 'err'
              ? 'badge-red'
              : 'badge-neutral'
        }`;

      // Actualizar semáforo de 3 colores
      const tlRed = $('tl-red');
      const tlYellow = $('tl-yellow');
      const tlGreen = $('tl-green');
      if (tlRed && tlYellow && tlGreen) {
        tlRed.classList.toggle('is-active', ctx.statusTone === 'err');
        tlYellow.classList.toggle('is-active', ctx.statusTone === 'neutral' || ctx.statusTone === 'warn');
        tlGreen.classList.toggle('is-active', ctx.statusTone === 'ok');
      }

      // Referencia BTC cuando se analiza una altcoin
      const btcRefEl = $('ctx-btc-ref');
      if (btcRefEl) {
        if (ctx.btcRef) {
          const b = ctx.btcRef;
          btcRefEl.textContent = `BTC 15m:${b.trend15m} · 1h:${b.trend1h} (${b.chg4hPct >= 0 ? '+' : ''}${b.chg4hPct}% 4h)`;
          btcRefEl.className = `badge ${b.tone === 'ok' ? 'badge-green' : b.tone === 'err' ? 'badge-red' : b.tone === 'warn' ? 'badge-warn' : 'badge-neutral'
            }`;
          btcRefEl.classList.remove('hidden');
        } else {
          btcRefEl.classList.add('hidden');
        }
      }

      // Aviso BNB bajo (< $1 aprox) para comisiones
      const bnbWarnEl = $('ctx-bnb-warn');
      if (bnbWarnEl) {
        const bnbBal = (state.balances || []).find((x) => x.asset === 'BNB');
        const bnbQty = bnbBal ? Number(bnbBal.free) + Number(bnbBal.locked) : 0;
        const showBnbWarn = state.status && state.status.hasCredentials && bnbQty < 0.002;
        bnbWarnEl.classList.toggle('hidden', !showBnbWarn);
      }
      const prosList = ctx.pros || [];
      const consList = ctx.cons || [];
      const proSum = prosList.reduce((s, f) => s + f.impact, 0);
      const conSum = consList.reduce((s, f) => s + f.impact, 0);
      const th = ctx.thresholds || { favorable: 65, risk: 38, highAtrPct: 1.2 };
      badge.title =
        `Umbrales: Favorable ≥${th.favorable} · Neutral ${th.risk + 1}–${th.favorable - 1} · Extendido/Riesgo ≤${th.risk} · Alta vol. si ATR ≥${th.highAtrPct}%\n` +
        `Base ${ctx.baseScore ?? 50} | A favor: +${proSum} (${prosList.length}) | En contra: ${conSum} (${consList.length}) → ${ctx.score}/100`;

      const scoreEl = $('ctx-score');
      scoreEl.textContent = `${ctx.score}/100`;
      scoreEl.title = `Base ${ctx.baseScore ?? 50} + (${proSum}) + (${conSum}) = ${ctx.score}/100. Haz clic en "Ver por qué" para ver cada factor.`;
      const m = ctx.metrics;

      const byKey = (k) => (ctx.factors || []).filter((f) => f.key === k);
      const tipFor = (base, keys) => {
        const fs = keys.flatMap((k) => byKey(k));
        if (!fs.length) return base;
        return `${base}\n` + fs.map((f) => `• ${f.impact > 0 ? `+${f.impact}` : f.impact} pts: ${f.detail}`).join('\n');
      };

      const rangeEl = $('ctx-range');
      rangeEl.textContent = `${m.rangePosPct}%`;
      rangeEl.className = `mono ${m.rangePosPct <= 30 ? 'text-green' : m.rangePosPct >= 80 ? 'text-red' : ''}`;
      if (rangeEl.parentElement) {
        rangeEl.parentElement.title = tipFor(
          'Posición dentro del mínimo y máximo de las últimas 50 velas cerradas (≤30% zona baja +14, ≥80% zona alta -16, >85% con vol. <0.7× -10).',
          ['range', 'ext_low_vol']
        );
      }

      const rsiEl = $('ctx-rsi');
      rsiEl.textContent = m.rsi14 !== null ? String(m.rsi14) : '—';
      rsiEl.className = `mono ${m.rsi14 !== null && m.rsi14 < 35 ? 'text-green' : m.rsi14 > 70 ? 'text-red' : ''}`;
      if (rsiEl.parentElement) {
        rsiEl.parentElement.title = tipFor(
          'RSI(14): <35 enfriamiento (+12), 45–62 equilibrado (+6), >70 sobrecompra (-18).',
          ['rsi']
        );
      }

      const atrEl = $('ctx-atr');
      atrEl.textContent = `${m.atrPct}%`;
      atrEl.className = `mono ${m.atrPct >= 1.2 ? 'text-amber' : ''}`;
      if (atrEl.parentElement) {
        atrEl.parentElement.title = tipFor(
          'ATR(14)%: volatilidad media por vela cerrada. ≥1.2% marca Alta volatilidad (-8).',
          ['atr']
        );
      }

      const emaEl = $('ctx-ema');
      emaEl.textContent = m.distEma20Pct !== null ? `${m.distEma20Pct >= 0 ? '+' : ''}${m.distEma20Pct}%` : '—';
      emaEl.className = `mono ${m.distEma20Pct > 2 ? 'text-red' : m.distEma20Pct < -2.5 ? 'text-amber' : ''}`;
      if (emaEl.parentElement) {
        emaEl.parentElement.title = tipFor(
          'Distancia del precio a la EMA20: cerca (+5), >+2% estirado (-12), <-2.5% muy abajo (-4).',
          ['ema20']
        );
      }

      const volEl = $('ctx-vol');
      volEl.textContent = `${m.relVol}×`;
      if (volEl.parentElement) {
        volEl.parentElement.title = tipFor(
          'Volumen de la última vela cerrada vs. promedio de las 20 anteriores. Se combina con Rango 50v >85% si es <0.7×.',
          ['vol', 'ext_low_vol']
        );
      }
      $('ctx-htf-label').textContent = `Tend. ${ctx.htfInterval}`;
      const htfEl = $('ctx-htf');
      htfEl.textContent = m.htfTrend;
      htfEl.className = `mono ${m.htfTrend === 'Alcista' ? 'text-green' : m.htfTrend === 'Bajista' ? 'text-red' : ''}`;
      if (htfEl.parentElement) {
        htfEl.parentElement.title = tipFor(
          'Tendencia en temporalidad superior (precio vs EMA20 y EMA50).',
          ['3tf']
        );
      }

      const sug = ctx.suggestion;
      $('ctx-sl-sug').textContent = `${sug.slTriggerPct}% / límite ${sug.slLimitPct}% · TP ref. ${sug.tpPct}%`;
      $('ctx-sl-note').textContent = sug.note;
      $('btn-apply-sl').disabled = false;
      if (sug.quickWin && $('ctx-qw-sug')) {
        $('ctx-qw-sug').textContent = `TP +${sug.quickWin.tpPct}% · SL -${sug.quickWin.slTriggerPct}% / -${sug.quickWin.slLimitPct}%`;
        if ($('ctx-qw-note')) $('ctx-qw-note').textContent = sug.quickWin.note;
        if ($('btn-apply-qw')) $('btn-apply-qw').disabled = false;
      }

      const bdList = $('ctx-breakdown-list');
      if (bdList) {
        const factors = (ctx.factors || []).filter((f) => f.impact !== 0);
        const pros = factors.filter((f) => f.impact > 0);
        const cons = factors.filter((f) => f.impact < 0);
        const renderItem = (f) =>
          `<div class="ctx-factor ${f.impact > 0 ? 'ctx-factor-pro' : 'ctx-factor-con'}" title="${escapeHtml(f.detail)}">
            <span class="ctx-factor-pts mono">${f.impact > 0 ? `+${f.impact}` : f.impact}</span>
            <span><strong>${escapeHtml(f.label)}:</strong> ${escapeHtml(f.detail)}</span>
          </div>`;
        bdList.innerHTML =
          `<div class="ctx-bd-summary mono">Base <strong>${ctx.baseScore ?? 50}</strong> · A favor <strong class="text-green">+${proSum}</strong> · En contra <strong class="text-red">${conSum}</strong> · Total <strong>${ctx.score}/100</strong></div>` +
          (pros.length ? `<div class="ctx-bd-group"><div class="ctx-bd-title text-green">A favor</div>${pros.map(renderItem).join('')}</div>` : '') +
          (cons.length ? `<div class="ctx-bd-group"><div class="ctx-bd-title text-red">En contra / Riesgos</div>${cons.map(renderItem).join('')}</div>` : '');
      }

      const ul = $('ctx-notes');
      ul.innerHTML = (ctx.notes || []).map((n) => `<li>${escapeHtml(n)}</li>`).join('');

      const t3 = $('ctx-3tf');
      if (t3) {
        t3.textContent = `3TF (${m.confluenceLabel}): ${ctx.interval} ${m.curTrend || '—'} · ${ctx.htfInterval} ${m.htfTrend} · ${ctx.htf2Interval || '4h'} ${m.htf2Trend || '—'}`;
      }
      const srEl = $('ctx-sr');
      if (srEl) {
        const sTxt = m.support ? `${formatPrice(m.support)} (-${m.supportDistPct}%)` : '—';
        const rTxt = m.resistance ? `${formatPrice(m.resistance)} (+${m.resistanceDistPct}%)` : '—';
        srEl.textContent = `Sop: ${sTxt} · Res: ${rTxt}`;
      }
      const obEl = $('ctx-ob');
      if (obEl) {
        obEl.textContent =
          m.spreadPct !== null && m.spreadPct !== undefined
            ? `Spread: ${m.spreadPct}% · Bids: ${m.buyPressurePct}%`
            : 'Libro: N/A';
      }
    } catch (_) {
      $('ctx-badge').textContent = 'ERROR';
      $('btn-apply-sl').disabled = true;
    }
  }

  async function refreshAll() {
    try {
      const [status, account, bitacora] = await Promise.all([
        api('/api/status'),
        api('/api/account'),
        api('/api/bitacora?limit=100'),
      ]);

      state.status = status;
      state.balances = account.balances || [];
      state.openOrders = account.openOrders || [];
      state.bitacora = bitacora.rows || [];
      state.freeUsdt =
        account.freeUsdt !== null && account.freeUsdt !== undefined
          ? Number(account.freeUsdt)
          : null;

      renderStatus();
      $('kpi-usdt').textContent =
        account.freeUsdt !== null && account.freeUsdt !== undefined
          ? `${Number(account.freeUsdt).toFixed(2)}`
          : 'N/A';
      $('kpi-orders').textContent = String(state.openOrders.length);
      $('kpi-assets-hint').textContent = `Activos con saldo: ${state.balances.length}`;

      renderBalances();
      renderOpenOrders();
      renderBitacora();
      await refreshTracker();
      if ($('view-performance') && !$('view-performance').classList.contains('hidden')) {
        await loadPerformance();
      }
    } catch (err) {
      showFeedback(err.message, 'err');
      appendFeed('error', err.message);
    }
  }

  async function handlePreview() {
    hideFeedback();
    const btn = $('btn-preview');
    btn.disabled = true;
    try {
      const payload = getFormPayload();
      const pv = await api('/api/preview', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      renderPreview(pv);
      return pv;
    } catch (err) {
      showFeedback(err.message, 'err');
      return null;
    } finally {
      btn.disabled = false;
    }
  }

  async function executePayload(payload) {
    hideFeedback();
    const btn = $('btn-execute');
    btn.disabled = true;
    btn.textContent = 'Ejecutando...';
    try {
      const result = await api('/api/execute', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (result.simulated) {
        showFeedback(
          `Simulación registrada: BUY ${result.quantity} ${result.symbol} @ ${result.buyPrice} | TP ${result.tpPrice} | SL ${result.slStopPrice}/${result.slLimitPrice}`,
          'ok'
        );
      } else if (result.filled) {
        showFeedback(
          `Ejecutada y protegida con OCO (orderListId=${result.ocoOrderListId}) | Entrada prom.: ${result.avgEntryPrice}`,
          'ok'
        );
      } else {
        showFeedback(`Compra finalizó sin llenarse (estado: ${result.status}). No se creó OCO.`, 'warn');
      }
      await refreshAll();
    } catch (err) {
      showFeedback(err.message, 'err');
      appendFeed('error', err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Ejecutar operación';
    }
  }

  function openConfirmModal(payload, preview) {
    state.pendingPayload = payload;
    const isProd = !state.status.useTestnet;
    $('modal-title').textContent = `Confirmar orden en ${state.status.environment}`;
    $('modal-desc').textContent = isProd
      ? 'ATENCIÓN: Estás en PRODUCCIÓN con dinero real. Revisa cada dato antes de confirmar.'
      : 'Estás en modo REAL dentro de TESTNET (fondos ficticios).';
    $('modal-summary').textContent =
      `Par: ${preview.symbol}\n` +
      `Compra LIMIT: ${preview.quantity} ${preview.baseAsset} @ ${preview.buyPrice} (${preview.totalUsdt} ${preview.quoteAsset})\n` +
      `Break-even: ${preview.breakEvenPrice} | Comision est.: ~$${preview.estimatedFeesUsdt}\n` +
      `Take Profit: ${preview.tpPrice} (neto +${preview.estimatedPnlTp} USDT)\n` +
      `Stop Loss: ${preview.slStopPrice} / ${preview.slLimitPrice} (neto ${preview.estimatedPnlSl} USDT)`;

    const phraseWrap = $('modal-phrase-wrap');
    const phraseInput = $('modal-phrase-input');
    const confirmBtn = $('modal-confirm');
    if (isProd) {
      const target = `COMPRAR ${payload.symbol} ${payload.usdtAmount}`;
      $('modal-phrase-target').textContent = target;
      phraseInput.value = '';
      phraseWrap.classList.remove('hidden');
      confirmBtn.disabled = true;
      phraseInput.oninput = () => {
        confirmBtn.disabled = phraseInput.value.trim().toUpperCase() !== target.toUpperCase();
      };
    } else {
      phraseWrap.classList.add('hidden');
      confirmBtn.disabled = false;
    }

    $('confirm-modal').classList.remove('hidden');
  }

  function closeConfirmModal() {
    state.pendingPayload = null;
    $('confirm-modal').classList.add('hidden');
  }

  function connectSse() {
    const es = new EventSource('/api/events');
    es.addEventListener('connected', () => {
      appendFeed('info', 'Conectado al canal de eventos locales (SSE).');
    });
    es.addEventListener('bitacora', (ev) => {
      try {
        const row = JSON.parse(ev.data);
        state.bitacora.unshift(row);
        if (state.bitacora.length > 100) state.bitacora.pop();
        renderBitacora();
        appendFeed(
          row.estado === 'ERROR' ? 'error' : 'ok',
          `${row.estado} | ${row.par} ${row.lado} ${row.tipo} | precio=${row.precio} | cant=${row.cantidad}`
        );
        if (row.estado === 'FILLED') playChime('ok');
        else if (row.estado === 'ERROR' || row.estado === 'REJECTED') playChime('error');
        if (row.estado === 'FILLED' || row.estado === 'CANCELED' || row.estado === 'EXPIRED') {
          setTimeout(() => {
            refreshAll().catch(() => { });
          }, 400);
        }
      } catch (_) { }
    });
    es.addEventListener('log', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        appendFeed(data.level, data.message);
      } catch (_) { }
    });
    es.addEventListener('stream', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (state.status) {
          state.status.streamRunning = data.running;
          state.status.streamMode = data.mode;
          renderStatus();
        }
      } catch (_) { }
    });
    es.addEventListener('killSwitch', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (state.status) {
          state.status.killSwitch = data.active;
          renderStatus();
        }
      } catch (_) { }
    });
  }

  // Event listeners
  document.querySelectorAll('.chips').forEach((group) => {
    const targetId = group.dataset.target;
    group.querySelectorAll('.chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        $(targetId).value = chip.dataset.value;
        updateDynamicCta();
        if (targetId === 'input-symbol') {
          state.chartSymbol = chip.dataset.value;
          loadCandles();
        }
      });
    });
  });

  $('input-symbol')?.addEventListener('input', updateDynamicCta);
  $('input-amount')?.addEventListener('input', updateDynamicCta);

  // Colapsar menu lateral en escritorio
  const shellEl = document.querySelector('.layout-shell');
  if (localStorage.getItem('bot_sidebar_collapsed') === '1') {
    shellEl?.classList.add('sidebar-collapsed');
  }
  $('btn-collapse')?.addEventListener('click', () => {
    shellEl?.classList.toggle('sidebar-collapsed');
    localStorage.setItem('bot_sidebar_collapsed', shellEl?.classList.contains('sidebar-collapsed') ? '1' : '0');
    setTimeout(() => { if (state.tvChart) state.tvChart.timeScale().fitContent(); }, 180);
  });

  // Selector de densidad (Comoda / Compacta)
  function applyDensity(d) {
    document.body.dataset.density = d;
    const btn = $('btn-density');
    if (btn) btn.textContent = d === 'compact' ? 'Densidad: Compacta' : 'Densidad: Cómoda';
  }
  applyDensity(localStorage.getItem('bot_table_density') || 'comfortable');
  $('btn-density')?.addEventListener('click', () => {
    const next = document.body.dataset.density === 'compact' ? 'comfortable' : 'compact';
    localStorage.setItem('bot_table_density', next);
    applyDensity(next);
  });

  // Temporalidades del grafico
  document.querySelectorAll('.tf-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tf-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.chartInterval = btn.dataset.tf;
      loadCandles();
    });
  });

  $('btn-chart-refresh').addEventListener('click', loadCandles);
  $('btn-chart-history')?.addEventListener('click', async () => {
    const btn = $('btn-chart-history');
    if (!btn) return;
    btn.disabled = true;
    const prev = btn.textContent;
    btn.textContent = 'Cargando...';
    try {
      await loadCandles({ limit: 1500, fit: false });
      showToast('Historial extendido cargado (hasta 1,500 velas).', 'ok');
    } finally {
      btn.textContent = prev;
      btn.disabled = false;
    }
  });
  $('btn-ctx-refresh')?.addEventListener('click', loadEntryContext);

  // Quick-chips para motivo / etiqueta de entrada
  document.querySelectorAll('.chip-tag').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = $('input-entry-tag');
      if (inp) inp.value = btn.dataset.tag || '';
    });
  });

  // Simulador histórico sobre hasta 3,000 velas reales (TP/SL + comisiones + comparativa por score)
  $('btn-run-backtest')?.addEventListener('click', async () => {
    const out = $('ctx-bt-result');
    const btn = $('btn-run-backtest');
    if (!out || !btn) return;
    const symbol = $('input-symbol').value.trim().toUpperCase() || state.chartSymbol || 'BTCUSDT';
    const interval = state.chartInterval || '15m';
    const candles = Number($('sim-candles')?.value || 1000);
    const minScore = Number($('sim-min-score')?.value || 65);
    const horizon = Number($('sim-horizon')?.value || 16);
    const tpPct = Number($('sim-tp')?.value || $('input-tp')?.value || 2.5);
    const slPct = Number($('sim-sl')?.value || $('input-sl-trigger')?.value || 1.2);
    btn.disabled = true;
    out.textContent = `Descargando y simulando hasta ${candles.toLocaleString('es-SV')} velas de ${symbol} (${interval})...`;
    try {
      const bt = await api(
        `/api/context-backtest?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&candles=${candles}&horizon=${horizon}&minScore=${minScore}&tpPct=${tpPct}&slPct=${slPct}`
      );
      if (!bt || !bt.available) {
        out.textContent = (bt && bt.message) || 'No hay suficientes velas para simular.';
        return;
      }
      if (bt.totalEvents === 0) {
        out.textContent = `En ${bt.candlesTested} velas no hubo entradas con score ≥${bt.minScore} (volatilidad controlada). Prueba bajar el score mínimo o subir velas.`;
        return;
      }

      const fmtDate = (iso) => (iso ? iso.slice(0, 10) : '—');
      const bucketRows = ['50-64', '65-74', '75+']
        .map((k) => {
          const b = bt.buckets && bt.buckets[k];
          if (!b || !b.total) {
            return `<tr><td class="mono"><b>${k}</b></td><td class="muted" colspan="5">Sin muestras</td></tr>`;
          }
          return `<tr>
            <td class="mono"><b>${k}</b></td>
            <td class="mono">${b.total}</td>
            <td class="mono">${b.tpHits} / ${b.slHits} / ${b.timeHits}</td>
            <td class="mono ${b.winRatePct >= 50 ? 'text-green' : 'text-red'}">${b.winRatePct}%</td>
            <td class="mono ${b.avgRetPct >= 0 ? 'text-green' : 'text-red'}">${b.avgRetPct >= 0 ? '+' : ''}${b.avgRetPct}%</td>
            <td class="mono">${b.profitFactor !== null ? b.profitFactor : '—'}</td>
          </tr>`;
        })
        .join('');

      const recentHtml = (bt.recentEvents || [])
        .map((e) => {
          const cls = e.outcome === 'TP' ? 'sim-pill-tp' : e.outcome === 'SL' ? 'sim-pill-sl' : 'sim-pill-time';
          return `<span class="mono" style="margin-right:10px; display:inline-block; margin-top:3px;">${e.score}pts <span class="sim-pill ${cls}">${e.outcome}</span> <b class="${e.retPct >= 0 ? 'text-green' : 'text-red'}">${e.retPct >= 0 ? '+' : ''}${e.retPct}%</b> <span class="muted">(${e.barsHeld}v)</span></span>`;
        })
        .join('');

      out.innerHTML =
        `<div class="ctx-bt-kpis">
          <div class="ctx-bt-kpi"><span>Simuladas (≥${bt.minScore})</span><b class="mono">${bt.totalEvents}</b></div>
          <div class="ctx-bt-kpi"><span>TP / SL / Tiempo</span><b class="mono">${bt.tpHits} / ${bt.slHits} / ${bt.timeHits}</b></div>
          <div class="ctx-bt-kpi"><span>Win Rate neto</span><b class="mono ${bt.winRatePct >= 50 ? 'text-green' : 'text-red'}">${bt.winRatePct}%</b></div>
          <div class="ctx-bt-kpi"><span>Expectativa neta</span><b class="mono ${bt.avgRetPct >= 0 ? 'text-green' : 'text-red'}">${bt.avgRetPct >= 0 ? '+' : ''}${bt.avgRetPct}%</b></div>
          <div class="ctx-bt-kpi"><span>Profit Factor</span><b class="mono">${bt.profitFactor !== null ? bt.profitFactor : '—'}</b></div>
          <div class="ctx-bt-kpi"><span>Caída máx. media</span><b class="mono text-red">${bt.avgDrawdownPct}%</b></div>
        </div>
        <div style="margin-top:6px; font-size:11px;" class="muted">Comparativa por rango de score (misma regla TP ${bt.tpPct}% / SL ${bt.slPct}% · com. ida/vuelta ${bt.feeRoundTripPct}%):</div>
        <table class="sim-table">
          <thead><tr><th>Rango score</th><th>N</th><th>TP/SL/T</th><th>Win %</th><th>Prom. neto</th><th>PF</th></tr></thead>
          <tbody>${bucketRows}</tbody>
        </table>
        <div style="margin-top:6px; font-size:11px;">Últimas simuladas (${bt.horizonBars}v máx.): ${recentHtml}</div>
        <div class="muted" style="margin-top:5px; font-size:11px;">Rango analizado: ${fmtDate(bt.rangeStart)} → ${fmtDate(bt.rangeEnd)} (${bt.candlesTested} velas). Regla conservadora: si TP y SL tocan en la misma vela, cuenta SL. <b>Simulación histórica — no garantiza resultados futuros.</b></div>`;
    } catch (err) {
      out.textContent = `Error en simulador: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });

  // Alertas históricas (+4h / +24h) cargadas al abrir el panel
  $('ctx-outcomes-acc')?.addEventListener('toggle', async (ev) => {
    if (!ev.target.open) return;
    const body = $('ctx-outcomes-body');
    if (!body) return;
    try {
      const data = await api('/api/alerts');
      const s = data && data.outcomeStats;
      const dSum = (data && data.deliverySummary) || { sent: 0, failed: 0, silenced: 0 };
      const mute = (data && data.mute) || { muted: false, remainingMin: 0 };

      const cal = (s && s.calibration) || {};
      const calRows = ['65-69', '70-74', '75+']
        .map((k) => {
          const b = cal[k] || { total: 0, eval4h: 0, winRate4h: null, avg4h: null, avg24h: null };
          return `<tr><td class="mono"><b>${k}</b></td><td class="mono">${b.total}</td><td class="mono">${b.eval4h}</td><td class="mono">${b.winRate4h !== null ? `${b.winRate4h}%` : '—'}</td><td class="mono">${b.avg4h !== null ? `${b.avg4h >= 0 ? '+' : ''}${b.avg4h}%` : '—'}</td><td class="mono">${b.avg24h !== null ? `${b.avg24h >= 0 ? '+' : ''}${b.avg24h}%` : '—'}</td></tr>`;
        })
        .join('');

      const auditBar =
        `<div class="ctx-bt-kpis" style="margin-bottom:6px;">
          <div class="ctx-bt-kpi"><span>Entregas SQLite</span><b class="mono">${dSum.sent} OK / ${dSum.failed} fail</b></div>
          <div class="ctx-bt-kpi"><span>Silenciadas</span><b class="mono">${dSum.silenced}</b></div>
          <div class="ctx-bt-kpi"><span>Estado avisos</span><b class="mono">${mute.muted ? `MUTE ${mute.remainingMin}m` : 'ACTIVOS'}</b></div>
          <div class="ctx-bt-kpi"><span>Total Favorable</span><b class="mono">${s ? s.totalAlerts : 0}</b></div>
          <div class="ctx-bt-kpi"><span>Acierto +4h</span><b class="mono">${s && s.winRate4h !== null ? `${s.winRate4h}% (${s.evaluated4h})` : '0 eval.'}</b></div>
          <div class="ctx-bt-kpi"><span>Acierto +24h</span><b class="mono">${s && s.winRate24h !== null ? `${s.winRate24h}% (${s.evaluated24h})` : '0 eval.'}</b></div>
        </div>
        <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin-bottom:6px;">
          <button type="button" class="btn btn-outline btn-sm btn-alert-mute" data-min="${mute.muted ? 0 : 120}">${mute.muted ? 'Reactivar avisos informativos' : 'Silenciar avisos 2h'}</button>
          <span class="muted" style="font-size:11px;">Las alertas críticas (SL / OCO / Stream caído) siempre llegan.</span>
        </div>
        <table class="sim-table" style="margin-bottom:6px;">
          <thead><tr><th>Umbral</th><th>Alertas</th><th>Eval. 4h</th><th>Acierto 4h</th><th>Prom. 4h</th><th>Prom. 24h</th></tr></thead>
          <tbody>${calRows}</tbody>
        </table>`;

      if (!s || !s.totalAlerts) {
        body.innerHTML = auditBar + '<div class="muted">Aún no hay alertas FAVORABLE registradas en producción.</div>';
      } else {
        const rows = (s.recent || [])
          .map((o) => {
            const t = String(o.createdAt || '').replace('T', ' ').slice(0, 16);
            const p4 = o.pct4h !== null && o.pct4h !== undefined ? `${o.pct4h >= 0 ? '+' : ''}${o.pct4h}%` : 'pend.';
            const p24 = o.pct24h !== null && o.pct24h !== undefined ? `${o.pct24h >= 0 ? '+' : ''}${o.pct24h}%` : 'pend.';
            return `<div class="mono" style="font-size:11px; padding:2px 0; border-bottom:1px dashed var(--border);">${escapeHtml(t)} · <b>${escapeHtml(o.symbol)}</b> (${o.score}pts @ ${escapeHtml(String(o.alertPrice))}) → 4h: <b>${p4}</b> · 24h: <b>${p24}</b></div>`;
          })
          .join('');
        body.innerHTML = auditBar + rows;
      }

      body.querySelector('.btn-alert-mute')?.addEventListener('click', async (mEv) => {
        const mins = Number(mEv.currentTarget.dataset.min || 0);
        try {
          await api('/api/alerts/mute', { method: 'POST', body: JSON.stringify({ minutes: mins }) });
          showToast(mins > 0 ? 'Alertas informativas silenciadas por 2h.' : 'Alertas informativas reactivadas.', 'ok');
          $('ctx-outcomes-acc')?.dispatchEvent(new Event('toggle'));
        } catch (err) {
          showToast(err.message, 'err');
        }
      });
    } catch (err) {
      body.textContent = `Error cargando historial: ${err.message}`;
    }
  });
  $('btn-apply-sl')?.addEventListener('click', () => {
    const ctx = state.lastContext;
    if (!ctx || !ctx.suggestion) return;
    $('input-sl-trigger').value = ctx.suggestion.slTriggerPct;
    $('input-sl-limit').value = ctx.suggestion.slLimitPct;
    $('input-tp').value = ctx.suggestion.tpPct;
    showToast(
      `SL sugerido aplicado: ${ctx.suggestion.slTriggerPct}% / límite ${ctx.suggestion.slLimitPct}% (TP ref. ${ctx.suggestion.tpPct}%).`,
      'ok'
    );
    handlePreview();
  });
  $('btn-apply-qw')?.addEventListener('click', () => {
    const ctx = state.lastContext;
    const qw = ctx && ctx.suggestion && ctx.suggestion.quickWin;
    if (!qw) return;
    $('input-sl-trigger').value = qw.slTriggerPct;
    $('input-sl-limit').value = qw.slLimitPct;
    $('input-tp').value = qw.tpPct;
    showToast(
      `Opción corta aplicada: TP +${qw.tpPct}% · SL -${qw.slTriggerPct}% / -${qw.slLimitPct}% (R:R equilibrado).`,
      'ok'
    );
    handlePreview();
  });
  function renderFsTradeHud() {
    const hud = $('fs-trade-hud');
    const panel = document.querySelector('.chart-panel');
    if (!hud || !panel) return;
    if (!panel.classList.contains('is-fullscreen')) {
      hud.classList.add('hidden');
      return;
    }

    const pos = (state.trackerItems || []).find(
      (i) => i.kind === 'POSITION' && i.symbol === state.chartSymbol
    );
    if (!pos) {
      hud.innerHTML = `<span class="muted">Sin operación abierta en <b>${escapeHtml(state.chartSymbol)}</b> · Alertas, Stream y Telegram siguen activos en segundo plano.</span>`;
      hud.classList.remove('hidden');
      return;
    }

    const isWin = pos.stateLabel === 'EN_GANANCIA';
    const isCov = pos.stateLabel === 'CUBRIENDO_COMISION';
    const pillCls = isWin ? 'st-ok' : isCov ? 'st-warn' : 'st-err';
    const pillTxt = isWin ? 'EN GANANCIA' : isCov ? 'CUBRIENDO COMISIÓN' : 'EN PÉRDIDA';
    const pct = pos.diffPct !== null ? `${pos.diffPct >= 0 ? '+' : ''}${pos.diffPct.toFixed(2)}%` : '—';
    const net = pos.unrealizedPnlNet !== null ? `${pos.unrealizedPnlNet >= 0 ? '+' : ''}$${pos.unrealizedPnlNet.toFixed(4)}` : '—';

    hud.innerHTML =
      `<span class="status-pill ${pillCls}">${pillTxt}</span>` +
      `<span>Entrada: <b class="text-blue">${formatPrice(pos.entryPrice)}</b></span>` +
      `<span>Actual: <b>${formatPrice(pos.currentPrice)}</b></span>` +
      `<span>Var: <b class="${isWin ? 'text-green' : isCov ? 'text-amber' : 'text-red'}">${pct}</b></span>` +
      `<span>Neto est.: <b class="${isWin ? 'text-green' : isCov ? 'text-amber' : 'text-red'}">${net}</b></span>` +
      (pos.breakEvenPrice ? `<span>BE: <b class="text-silver">${formatPrice(pos.breakEvenPrice)}</b></span>` : '') +
      (pos.tpPrice ? `<span>TP: <b class="text-green">${formatPrice(pos.tpPrice)}</b></span>` : '') +
      (pos.slStopPrice ? `<span>SL: <b class="text-red">${formatPrice(pos.slStopPrice)}</b></span>` : '') +
      `<span class="muted" style="margin-left:auto;">🔔 Notificaciones activas</span>`;
    hud.classList.remove('hidden');
  }

  function toggleChartFullscreen(forceState) {
    const panel = document.querySelector('.chart-panel');
    const btn = $('btn-chart-fullscreen');
    if (!panel) return;
    const next = typeof forceState === 'boolean' ? forceState : !panel.classList.contains('is-fullscreen');
    panel.classList.toggle('is-fullscreen', next);
    if (btn) {
      btn.textContent = next ? '✕ Salir (Esc)' : '⛶ Pantalla completa';
      btn.classList.toggle('fs-btn-active', next);
    }

    if (next) {
      // Cargar lineas reales de la posicion activa en este par si existe
      const pos = (state.trackerItems || []).find(
        (i) => i.kind === 'POSITION' && i.symbol === state.chartSymbol
      );
      if (pos) {
        state.lastPreview = {
          symbol: pos.symbol,
          source: 'position',
          buyPrice: pos.entryPrice ? formatPrice(pos.entryPrice) : null,
          breakEvenPrice: pos.breakEvenPrice ? formatPrice(pos.breakEvenPrice) : null,
          tpPrice: pos.tpPrice ? formatPrice(pos.tpPrice) : null,
          slStopPrice: pos.slStopPrice ? formatPrice(pos.slStopPrice) : null,
          slLimitPrice: pos.slLimitPrice ? formatPrice(pos.slLimitPrice) : null,
        };
        drawChart();
      }
      renderFsTradeHud();
      if (panel.requestFullscreen && !document.fullscreenElement) {
        panel.requestFullscreen().catch(() => { });
      }
    } else {
      renderFsTradeHud();
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => { });
      }
    }

    if (state.tvChart) {
      // Al salir de pantalla completa, resetea el ancho previo para que el grid vuelva a su tamaño normal
      if (!next) {
        try {
          state.tvChart.applyOptions({ width: 100, height: 100 });
        } catch (_) { }
      }
      const resizeChart = () => {
        const container = $('tv-chart-container');
        const wrap = container?.parentElement;
        if (!container || !wrap || !state.tvChart) return;
        const w = Math.max(100, Math.floor(wrap.clientWidth));
        const h = Math.max(200, Math.floor(wrap.clientHeight));
        state.tvChart.applyOptions({ width: w, height: h });
        setIdealChartView();
      };
      requestAnimationFrame(() => requestAnimationFrame(resizeChart));
      setTimeout(resizeChart, 220);
    }
  }

  $('btn-chart-fullscreen')?.addEventListener('click', () => toggleChartFullscreen());
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && document.querySelector('.chart-panel')?.classList.contains('is-fullscreen')) {
      toggleChartFullscreen(false);
    }
  });
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && document.querySelector('.chart-panel')?.classList.contains('is-fullscreen')) {
      toggleChartFullscreen(false);
    }
  });

  $('btn-chart-fit').addEventListener('click', () => {
    setIdealChartView();
  });

  // Toggle EMA 20 / 50
  function applyEmaBtn() {
    const btn = $('btn-toggle-ema');
    if (btn) btn.classList.toggle('ema-on', state.showEma);
  }
  applyEmaBtn();
  $('btn-toggle-ema')?.addEventListener('click', () => {
    state.showEma = !state.showEma;
    localStorage.setItem('bot_show_ema', state.showEma ? '1' : '0');
    applyEmaBtn();
    loadCandles({ keepRange: true, skipWs: true });
  });

  // Quick pairs en el header del grafico
  document.querySelectorAll('.qp-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sym = btn.dataset.symbol;
      $('input-symbol').value = sym;
      state.chartSymbol = sym;
      syncQuickPairButtons(sym);
      updateDynamicCta();
      loadCandles();
    });
  });

  // Mostrar / ocultar ticket (modo vigilancia)
  function applyTicketVisibility(visible) {
    const grid = $('main-grid');
    const btn = $('btn-toggle-ticket');
    if (!grid) return;
    grid.classList.toggle('ticket-hidden', !visible);
    if (btn) btn.textContent = visible ? 'Ocultar ticket' : '+ Nueva operación';
    localStorage.setItem('bot_ticket_open', visible ? '1' : '0');
    setTimeout(() => setIdealChartView(), 120);
  }
  applyTicketVisibility(localStorage.getItem('bot_ticket_open') === '1');
  $('btn-toggle-ticket')?.addEventListener('click', () => {
    const isHidden = $('main-grid')?.classList.contains('ticket-hidden');
    applyTicketVisibility(Boolean(isHidden));
  });
  $('btn-ticket-close')?.addEventListener('click', () => {
    applyTicketVisibility(false);
  });

  $('input-symbol').addEventListener('change', () => {
    loadCandles();
  });

  // Test de conexion
  $('btn-health').addEventListener('click', async () => {
    const btn = $('btn-health');
    btn.disabled = true;
    try {
      const h = await api('/api/health');
      const msg =
        `Conexión OK (${h.environment}) · Latencia: ${h.latencyMs}ms · Reloj offset: ${h.offsetMs}ms · ` +
        `API Key: ${h.accountOk === true ? 'Válida' : h.accountOk === false ? 'INVÁLIDA' : 'Sin configurar'}`;
      showFeedback(msg, h.ok ? 'ok' : 'err');
      appendFeed(h.ok ? 'ok' : 'error', msg);
    } catch (err) {
      showFeedback(`Error en test de conexión: ${err.message}`, 'err');
      appendFeed('error', err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Solo vista (read-only)
  $('btn-readonly').addEventListener('click', () => {
    state.readOnly = !state.readOnly;
    applyReadOnlyState();
    showFeedback(
      state.readOnly
        ? 'Modo Solo vista ACTIVADO: botones de ejecución y cancelación bloqueados.'
        : 'Modo Solo vista desactivado.',
      state.readOnly ? 'warn' : 'ok'
    );
  });

  // Sonido
  $('btn-sound').addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    const btn = $('btn-sound');
    btn.textContent = state.soundEnabled ? 'Sonido: ON' : 'Sonido: Off';
    btn.classList.toggle('btn-sound-on', state.soundEnabled);
    if (state.soundEnabled) playChime('ok');
  });

  // Navegacion lateral (Sidebar) + drawer movil
  const SECTION_TITLES = {
    overview: 'Resumen y Operar',
    tracker: 'Tracker activo',
    orders: 'Órdenes abiertas',
    balances: 'Saldos Spot',
    bitacora: 'Bitácora CSV',
    performance: 'Rendimiento real',
    events: 'Eventos en vivo',
  };

  function closeMobileSidebar() {
    $('sidebar')?.classList.remove('open');
    $('sidebar-backdrop')?.classList.add('hidden');
  }

  function switchSection(name) {
    document.querySelectorAll('.side-link').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.section === name);
    });
    document.querySelectorAll('.view-section').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `view-${name}`);
    });
    const titleEl = $('page-title');
    if (titleEl && SECTION_TITLES[name]) titleEl.textContent = SECTION_TITLES[name];
    closeMobileSidebar();
    if (name === 'overview' && state.tvChart) {
      setTimeout(() => setIdealChartView(), 60);
    } else if (name === 'performance') {
      loadPerformance();
    }
  }

  document.querySelectorAll('.side-link').forEach((btn) => {
    btn.addEventListener('click', () => switchSection(btn.dataset.section));
  });

  $('btn-menu-toggle')?.addEventListener('click', () => {
    $('sidebar')?.classList.add('open');
    $('sidebar-backdrop')?.classList.remove('hidden');
  });
  $('btn-sidebar-close')?.addEventListener('click', closeMobileSidebar);
  $('sidebar-backdrop')?.addEventListener('click', closeMobileSidebar);

  // Boton Ver grafico en Tracker tambien vuelve a Resumen y Operar
  document.addEventListener('click', (ev) => {
    if (ev.target.closest('.btn-tr-chart')) {
      switchSection('overview');
    }
  });

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
      tab.classList.add('active');
      $(`tab-${tab.dataset.tab}`).classList.add('active');
    });
  });

  $('filter-asset').addEventListener('input', renderBalances);
  $('filter-bt-pair')?.addEventListener('input', renderBitacora);
  $('filter-bt-status')?.addEventListener('change', renderBitacora);
  $('btn-refresh').addEventListener('click', refreshAll);

  // Modal de Seguridad / 2FA con QR
  function setSecFeedback(msg, type = 'ok') {
    const el = $('sec-feedback');
    el.className = `alert alert-${type}`;
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  async function refreshSecurityModal() {
    $('sec-feedback').classList.add('hidden');
    $('sec-qr-box').classList.add('hidden');
    const st = await api('/api/security/status');
    const badge = $('sec-2fa-badge');
    badge.textContent = st.totpEnabled ? '2FA ACTIVO' : '2FA INACTIVO';
    badge.className = `badge ${st.totpEnabled ? 'badge-green' : 'badge-warn'}`;
    $('sec-2fa-off-area').classList.toggle('hidden', st.totpEnabled);
    $('sec-2fa-on-area').classList.toggle('hidden', !st.totpEnabled);

    try {
      const lim = await api('/api/settings/limits');
      if ($('lim-max-order')) $('lim-max-order').value = lim.maxOrderUsdt;
      if ($('lim-max-daily')) $('lim-max-daily').value = lim.maxDailyUsdt;
      if ($('lim-max-open')) $('lim-max-open').value = lim.maxOpenPositions;
      if ($('lim-used-badge')) {
        $('lim-used-badge').textContent = `Usado hoy: $${Number(lim.dailyUsedUsdt || 0).toFixed(2)}`;
      }
    } catch (_) { }

    try {
      const tg = await api('/api/settings/telegram');
      if ($('tg-mode')) $('tg-mode').value = tg.mode || 'selectivo';
      if ($('tg-min-score')) $('tg-min-score').value = tg.minScore ?? 78;
      if ($('tg-cooldown')) $('tg-cooldown').value = tg.cooldownMin ?? 240;
      if ($('tg-sr')) $('tg-sr').checked = Boolean(tg.srAlerts);
      if ($('tg-vol')) $('tg-vol').checked = Boolean(tg.volSpikeAlerts);
      if ($('tg-rep')) $('tg-rep').checked = Boolean(tg.periodicReports);
      if ($('tg-mode-badge')) {
        $('tg-mode-badge').textContent = String(tg.mode || 'selectivo').toUpperCase();
        $('tg-mode-badge').className = `badge ${tg.mode === 'off' ? 'badge-red' : tg.mode === 'alta' ? 'badge-warn' : 'badge-green'} mono`;
      }
    } catch (_) { }
  }

  $('tg-mode')?.addEventListener('change', (ev) => {
    const m = ev.target.value;
    if (m === 'selectivo') {
      if ($('tg-min-score')) $('tg-min-score').value = 78;
      if ($('tg-cooldown')) $('tg-cooldown').value = 240;
      if ($('tg-sr')) $('tg-sr').checked = false;
      if ($('tg-vol')) $('tg-vol').checked = true;
      if ($('tg-rep')) $('tg-rep').checked = false;
    } else if (m === 'alta') {
      if ($('tg-min-score')) $('tg-min-score').value = 68;
      if ($('tg-cooldown')) $('tg-cooldown').value = 60;
      if ($('tg-sr')) $('tg-sr').checked = true;
      if ($('tg-vol')) $('tg-vol').checked = true;
      if ($('tg-rep')) $('tg-rep').checked = true;
    }
  });

  $('sec-tg-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('btn-save-tg');
    if (btn) btn.disabled = true;
    try {
      const payload = {
        mode: $('tg-mode').value,
        enabled: $('tg-mode').value !== 'off',
        minScore: Number($('tg-min-score').value),
        cooldownMin: Number($('tg-cooldown').value),
        srAlerts: Boolean($('tg-sr').checked),
        volSpikeAlerts: Boolean($('tg-vol').checked),
        periodicReports: Boolean($('tg-rep').checked),
      };
      const res = await api('/api/settings/telegram', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      if ($('tg-mode-badge')) {
        $('tg-mode-badge').textContent = res.mode.toUpperCase();
        $('tg-mode-badge').className = `badge ${res.mode === 'off' ? 'badge-red' : res.mode === 'alta' ? 'badge-warn' : 'badge-green'} mono`;
      }
      setSecFeedback(
        `Telegram guardado en modo ${res.mode.toUpperCase()} (score ≥${res.minScore}, cooldown ${res.cooldownMin}m).`,
        'ok'
      );
    } catch (err) {
      setSecFeedback(err.message, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('sec-limits-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('btn-save-limits');
    if (btn) btn.disabled = true;
    try {
      const payload = {
        maxOrderUsdt: Number($('lim-max-order').value),
        maxDailyUsdt: Number($('lim-max-daily').value),
        maxOpenPositions: Math.floor(Number($('lim-max-open').value)),
      };
      const res = await api('/api/settings/limits', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setSecFeedback(
        `Límites guardados: orden $${res.maxOrderUsdt} · diario $${res.maxDailyUsdt} · máx. ${res.maxOpenPositions} pos.`,
        'ok'
      );
      if ($('lim-used-badge')) {
        $('lim-used-badge').textContent = `Usado hoy: $${Number(res.dailyUsedUsdt || 0).toFixed(2)}`;
      }
      await refreshAll();
    } catch (err) {
      setSecFeedback(err.message, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('btn-security')?.addEventListener('click', async () => {
    $('security-modal').classList.remove('hidden');
    try {
      await refreshSecurityModal();
    } catch (err) {
      setSecFeedback(err.message, 'err');
    }
  });

  $('sec-close')?.addEventListener('click', () => {
    $('security-modal').classList.add('hidden');
  });

  $('btn-sec-gen-qr')?.addEventListener('click', async () => {
    const btn = $('btn-sec-gen-qr');
    btn.disabled = true;
    try {
      const data = await api('/api/security/2fa/setup', { method: 'POST', body: JSON.stringify({}) });
      $('sec-qr-img').src = data.qrDataUrl;
      $('sec-qr-secret').textContent = data.secret;
      $('sec-2fa-code').value = '';
      $('sec-qr-box').classList.remove('hidden');
    } catch (err) {
      setSecFeedback(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  $('btn-sec-verify-2fa')?.addEventListener('click', async () => {
    const code = $('sec-2fa-code').value.trim();
    if (!/^\d{6}$/.test(code)) {
      setSecFeedback('Ingresa el código de 6 dígitos de tu app.', 'warn');
      return;
    }
    try {
      await api('/api/security/2fa/verify', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      await refreshSecurityModal();
      setSecFeedback('¡2FA activado correctamente! Se pedirá en tu próximo inicio de sesión.', 'ok');
      showToast('2FA activado con éxito.', 'ok');
    } catch (err) {
      setSecFeedback(err.message, 'err');
    }
  });

  $('btn-sec-disable-2fa')?.addEventListener('click', async () => {
    try {
      await api('/api/security/2fa/disable', {
        method: 'POST',
        body: JSON.stringify({
          password: $('sec-dis-pass').value,
          code: $('sec-dis-code').value.trim(),
        }),
      });
      $('sec-dis-pass').value = '';
      $('sec-dis-code').value = '';
      await refreshSecurityModal();
      setSecFeedback('2FA desactivado.', 'warn');
    } catch (err) {
      setSecFeedback(err.message, 'err');
    }
  });

  $('sec-pass-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('/api/security/password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: $('sec-cur-pass').value,
          newPassword: $('sec-new-pass').value,
        }),
      });
      $('sec-cur-pass').value = '';
      $('sec-new-pass').value = '';
      setSecFeedback('Contraseña actualizada correctamente.', 'ok');
      showToast('Contraseña actualizada.', 'ok');
    } catch (err) {
      setSecFeedback(err.message, 'err');
    }
  });
  $('btn-logout')?.addEventListener('click', async () => {
    try {
      await api('/api/logout', { method: 'POST', body: JSON.stringify({}) });
    } catch (_) { }
    window.location.href = '/login.html';
  });
  $('btn-preview').addEventListener('click', handlePreview);

  $('btn-kill').addEventListener('click', async () => {
    try {
      const res = await api('/api/kill-switch', { method: 'POST', body: JSON.stringify({}) });
      state.status.killSwitch = res.active;
      renderStatus();
      showFeedback(res.active ? 'Kill Switch ACTIVADO: compras pausadas.' : 'Kill Switch DESACTIVADO.', res.active ? 'warn' : 'ok');
    } catch (err) {
      showFeedback(err.message, 'err');
    }
  });

  $('tbody-balances').addEventListener('click', async (ev) => {
    const ocoBtn = ev.target.closest('.btn-protect-oco');
    const beBtn = ev.target.closest('.btn-move-be');
    if (beBtn) {
      const it = state.trackerItems[Number(beBtn.dataset.idx)];
      if (!it) return;
      if (!confirm(`¿Mover el Stop Loss de ${it.symbol} al Break-even (${formatPrice(it.breakEvenPrice)}) manteniendo TP en ${formatPrice(it.tpPrice)}?`)) return;
      beBtn.disabled = true;
      try {
        const res = await api('/api/move-sl-be', {
          method: 'POST',
          body: JSON.stringify({
            symbol: it.symbol,
            tpPrice: it.tpPrice,
            quantity: it.quantity,
            breakEvenPrice: it.breakEvenPrice,
          }),
        });
        showFeedback(`SL movido a Break-even en ${it.symbol} (OCO #${res.ocoOrderListId})`, 'ok');
        await refreshAll();
      } catch (err) {
        showFeedback(err.message, 'err');
        beBtn.disabled = false;
      }
      return;
    }

    const sellBtn = ev.target.closest('.btn-emg-sell');

    if (ocoBtn) {
      const asset = ocoBtn.dataset.asset;
      const free = ocoBtn.dataset.free;
      const symbol = `${asset}USDT`;
      const tpPct = Number(prompt(`% Take Profit para proteger ${free} ${asset} (${symbol}):`, '2.5'));
      if (!Number.isFinite(tpPct) || tpPct <= 0) return;
      const slTriggerPct = Number(prompt('% Stop Loss activador (caída):', '1.2'));
      if (!Number.isFinite(slTriggerPct) || slTriggerPct <= 0) return;
      const slLimitPct = Number((slTriggerPct + 0.2).toFixed(2));
      ocoBtn.disabled = true;
      try {
        const res = await api('/api/protect-oco', {
          method: 'POST',
          body: JSON.stringify({ symbol, tpPct, slTriggerPct, slLimitPct, quantity: free }),
        });
        showFeedback(`OCO manual creada en ${symbol} (orderListId=${res.ocoOrderListId})`, 'ok');
        await refreshAll();
      } catch (err) {
        showFeedback(err.message, 'err');
      } finally {
        ocoBtn.disabled = false;
      }
      return;
    }

    if (sellBtn) {
      const asset = sellBtn.dataset.asset;
      const free = sellBtn.dataset.free;
      const symbol = `${asset}USDT`;
      if (!confirm(`EMERGENCIA: ¿Vender A MERCADO ${free} ${asset} (${symbol}) y cancelar órdenes SELL abiertas en ese par?`)) return;
      sellBtn.disabled = true;
      try {
        const res = await api('/api/emergency-sell', {
          method: 'POST',
          body: JSON.stringify({ symbol, quantity: free }),
        });
        showFeedback(`Cierre de emergencia completado en ${symbol}: vendido ${res.executedQty} (${res.totalUsdt} USDT).`, 'warn');
        await refreshAll();
      } catch (err) {
        showFeedback(err.message, 'err');
      } finally {
        sellBtn.disabled = false;
      }
    }
  });

  $('btn-stream').addEventListener('click', async () => {
    try {
      const res = await api('/api/stream/toggle', { method: 'POST' });
      state.status.streamRunning = res.running;
      state.status.streamMode = res.mode;
      renderStatus();
      appendFeed('info', res.running ? 'User Data Stream iniciado.' : 'User Data Stream detenido.');
    } catch (err) {
      showFeedback(err.message, 'err');
      appendFeed('error', err.message);
    }
  });

  $('order-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (state.readOnly) {
      showFeedback('Modo Solo vista activo: desactívalo para poder ejecutar.', 'warn');
      return;
    }
    const payload = getFormPayload();
    const pv = await handlePreview();
    if (!pv) return;

    if (!pv.canExecute) {
      showFeedback(`No se puede ejecutar: ${pv.warnings.join(' ')}`, 'err');
      return;
    }

    if (state.status && state.status.dryRun) {
      await executePayload(payload);
    } else {
      openConfirmModal(payload, pv);
    }
  });

  $('modal-cancel').addEventListener('click', closeConfirmModal);
  $('modal-confirm').addEventListener('click', async () => {
    const payload = state.pendingPayload;
    closeConfirmModal();
    if (payload) await executePayload(payload);
  });

  $('tbody-orders').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.btn-cancel-order');
    if (!btn) return;
    const symbol = btn.dataset.symbol;
    const orderId = Number(btn.dataset.id);
    if (!confirm(`¿Cancelar orden #${orderId} en ${symbol}?`)) return;
    btn.disabled = true;
    try {
      await api('/api/cancel-order', {
        method: 'POST',
        body: JSON.stringify({ symbol, orderId }),
      });
      showFeedback(`Orden #${orderId} (${symbol}) cancelada.`, 'ok');
      await refreshAll();
    } catch (err) {
      showFeedback(err.message, 'err');
      btn.disabled = false;
    }
  });

  $('btn-tracker-refresh').addEventListener('click', refreshTracker);
  $('btn-tg-report')?.addEventListener('click', async () => {
    const btn = $('btn-tg-report');
    btn.disabled = true;
    try {
      await api('/api/telegram/report', { method: 'POST', body: JSON.stringify({}) });
      showToast('Reporte enviado a Telegram (posiciones + viabilidad).', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });
  $('btn-tracker-auto').addEventListener('click', () => {
    state.trackerAuto = !state.trackerAuto;
    $('btn-tracker-auto').textContent = state.trackerAuto ? 'Auto 5s: On' : 'Auto 5s: Off';
    startTrackerPolling();
  });

  $('btn-perf-refresh')?.addEventListener('click', loadPerformance);
  $('btn-perf-csv')?.addEventListener('click', () => {
    const p = state.lastPerformance;
    if (!p || !p.available || !(p.recentClosed || []).length) {
      showToast('No hay operaciones cerradas para exportar todavía.', 'info');
      return;
    }
    const header = [
      'fecha_entrada', 'fecha_salida', 'par', 'cantidad',
      'precio_entrada', 'precio_salida', 'invertido_usdt', 'recuperado_usdt',
      'bruto_usdt', 'fee_compra_usdt', 'fee_venta_usdt', 'fee_total_usdt',
      'neto_usdt', 'neto_pct', 'clasificacion',
    ];
    const rows = p.recentClosed.map((c) => [
      c.buyTime,
      c.sellTime,
      c.symbol,
      c.qty,
      c.entryPrice,
      c.exitPrice,
      c.costUsdt,
      c.proceedsUsdt ?? (c.costUsdt + c.grossPnl).toFixed(4),
      c.grossPnl,
      c.buyFeeUsdt ?? 0,
      c.sellFeeUsdt ?? 0,
      c.feesUsdt,
      c.netPnl,
      c.netPct,
      c.classification || (c.netPnl >= 0 ? 'GANANCIA' : 'PÉRDIDA'),
    ]);
    const csv = [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `informe-contable-binance-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Modal Editar OCO completa
  function closeEditOcoModal() {
    $('edit-oco-modal')?.classList.add('hidden');
  }
  $('edit-oco-close')?.addEventListener('click', closeEditOcoModal);
  $('edit-oco-cancel')?.addEventListener('click', closeEditOcoModal);
  $('edit-oco-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('edit-oco-submit');
    btn.disabled = true;
    try {
      const symbol = $('edit-oco-symbol').textContent;
      const res = await api('/api/edit-oco', {
        method: 'POST',
        body: JSON.stringify({
          symbol,
          quantity: Number($('edit-oco-qty').value),
          tpPrice: Number($('edit-oco-tp').value),
          slStopPrice: Number($('edit-oco-sl').value),
          slLimitPrice: Number($('edit-oco-sl-lim').value),
        }),
      });
      closeEditOcoModal();
      showToast(`OCO actualizada en ${symbol} (#${res.ocoOrderListId})`, 'ok');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  $('tracker-grid').addEventListener('click', async (ev) => {
    const editBtn = ev.target.closest('.btn-edit-oco');
    if (editBtn) {
      const it = state.trackerItems[Number(editBtn.dataset.idx)];
      if (!it) return;
      $('edit-oco-symbol').textContent = it.symbol;
      $('edit-oco-qty').value = it.quantity;
      $('edit-oco-tp').value = it.tpPrice || '';
      $('edit-oco-sl').value = it.slStopPrice || '';
      $('edit-oco-sl-lim').value = it.slLimitPrice || '';
      $('edit-oco-modal')?.classList.remove('hidden');
      return;
    }
    const chartBtn = ev.target.closest('.btn-tr-chart');
    if (chartBtn) {
      const it = state.trackerItems[Number(chartBtn.dataset.idx)];
      if (!it) return;
      $('input-symbol').value = it.symbol;
      state.chartSymbol = it.symbol;
      state.lastPreview = {
        symbol: it.symbol,
        source: 'position',
        buyPrice: it.entryPrice ? formatPrice(it.entryPrice) : null,
        breakEvenPrice: it.breakEvenPrice ? formatPrice(it.breakEvenPrice) : null,
        tpPrice: it.tpPrice ? formatPrice(it.tpPrice) : null,
        slStopPrice: it.slStopPrice ? formatPrice(it.slStopPrice) : null,
        slLimitPrice: it.slLimitPrice ? formatPrice(it.slLimitPrice) : null,
      };
      await loadCandles();
      document.querySelector('.chart-panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    const cancelBtn = ev.target.closest('.btn-cancel-order');
    if (cancelBtn) {
      const symbol = cancelBtn.dataset.symbol;
      const orderId = Number(cancelBtn.dataset.id);
      if (!confirm(`¿Cancelar orden #${orderId} en ${symbol}?`)) return;
      cancelBtn.disabled = true;
      try {
        await api('/api/cancel-order', {
          method: 'POST',
          body: JSON.stringify({ symbol, orderId }),
        });
        showFeedback(`Orden #${orderId} (${symbol}) cancelada.`, 'ok');
        await refreshAll();
      } catch (err) {
        showFeedback(err.message, 'err');
        cancelBtn.disabled = false;
      }
      return;
    }

    const beBtn = ev.target.closest('.btn-move-be');
    if (beBtn) {
      const it = state.trackerItems[Number(beBtn.dataset.idx)];
      if (!it) return;
      if (!confirm(`¿Mover el Stop Loss de ${it.symbol} al Break-even (${formatPrice(it.breakEvenPrice)}) manteniendo TP en ${formatPrice(it.tpPrice)}?`)) return;
      beBtn.disabled = true;
      try {
        const res = await api('/api/move-sl-be', {
          method: 'POST',
          body: JSON.stringify({
            symbol: it.symbol,
            tpPrice: it.tpPrice,
            quantity: it.quantity,
            breakEvenPrice: it.breakEvenPrice,
          }),
        });
        showFeedback(`SL movido a Break-even en ${it.symbol} (OCO #${res.ocoOrderListId})`, 'ok');
        await refreshAll();
      } catch (err) {
        showFeedback(err.message, 'err');
        beBtn.disabled = false;
      }
      return;
    }

    const sellBtn = ev.target.closest('.btn-emg-sell');
    if (sellBtn) {
      const asset = sellBtn.dataset.asset;
      const free = sellBtn.dataset.free;
      const symbol = `${asset}USDT`;
      if (!confirm(`EMERGENCIA: ¿Cancelar OCO de ${symbol} y vender A MERCADO ${free} ${asset}?`)) return;
      sellBtn.disabled = true;
      try {
        const res = await api('/api/emergency-sell', {
          method: 'POST',
          body: JSON.stringify({ symbol, quantity: free }),
        });
        showFeedback(`Cierre de emergencia completado en ${symbol}: vendido ${res.executedQty} (${res.totalUsdt} USDT).`, 'warn');
        await refreshAll();
      } catch (err) {
        showFeedback(err.message, 'err');
        sellBtn.disabled = false;
      }
    }
  });

  // Re-sincronizar velas faltantes al volver a la pestana (sin huecos)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadCandles({ keepRange: true });
      refreshTracker();
    }
  });

  // Restaurar par y temporalidad guardados en localStorage
  if (state.chartSymbol) {
    $('input-symbol').value = state.chartSymbol;
    $('chart-symbol').textContent = state.chartSymbol;
  }
  document.querySelectorAll('.tf-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tf === state.chartInterval);
  });

  async function loadPriceAlerts() {
    const listEl = $('price-alerts-list');
    if (!listEl) return;
    try {
      const data = await api('/api/alerts');
      const items = data.priceAlerts || [];
      const os = data.outcomeStats || {};
      const sumEl = $('alerts-outcome-summary');
      if (sumEl) {
        sumEl.textContent = os.evaluated4h > 0
          ? `Alertas Fav.: ${os.totalAlerts} · +4h: ${os.winRate4h}% pos. (${os.avg4h >= 0 ? '+' : ''}${os.avg4h}%)` +
          (os.evaluated24h > 0 ? ` · +24h: ${os.winRate24h}% (${os.avg24h >= 0 ? '+' : ''}${os.avg24h}%)` : '')
          : `Alertas Fav.: ${os.totalAlerts} (umbral ≥ ${data.minScore}/100 · cooldown ${data.cooldownMin}m)`;
      }

      if (items.length === 0) {
        listEl.innerHTML = '<div class="empty" style="padding: 12px;">Sin alertas personalizadas activas.</div>';
        return;
      }

      listEl.innerHTML = items
        .map((a) => `
          <div class="pa-item ${a.active ? '' : 'pa-done'}">
            <div>
              <strong class="mono">${escapeHtml(a.symbol)}</strong>
              <span>${a.direction === 'above' ? 'si sube a ≥' : 'si baja a ≤'}</span>
              <b class="mono">${formatPrice(a.targetPrice)}</b>
              ${a.note ? `<span class="muted">· ${escapeHtml(a.note)}</span>` : ''}
              ${a.active ? '<span class="status-pill st-info" style="margin-left:6px;">ACTIVA</span>' : '<span class="status-pill st-ok" style="margin-left:6px;">DISPARADA</span>'}
            </div>
            <button type="button" class="btn btn-outline btn-sm btn-del-alert" data-id="${escapeHtml(a.id)}">Eliminar</button>
          </div>`)
        .join('');
    } catch (_) { }
  }

  $('price-alert-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('/api/alerts', {
        method: 'POST',
        body: JSON.stringify({
          symbol: $('pa-symbol').value.trim().toUpperCase(),
          direction: $('pa-dir').value,
          targetPrice: Number($('pa-price').value),
          note: $('pa-note').value.trim(),
        }),
      });
      $('pa-price').value = '';
      $('pa-note').value = '';
      showToast('Alerta de precio creada.', 'ok');
      await loadPriceAlerts();
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  $('price-alerts-list')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.btn-del-alert');
    if (!btn) return;
    try {
      await api(`/api/alerts?id=${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
      await loadPriceAlerts();
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  // Inicializar
  updateDynamicCta();
  document.body.classList.add('is-loading');
  connectSse();
  refreshAll().finally(() => {
    document.body.classList.remove('is-loading');
    loadCandles();
    startTrackerPolling();
    loadPriceAlerts();
  });
})();
