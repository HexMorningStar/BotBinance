const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/config');
const exchange = require('../src/exchange');
const executor = require('../src/executor');
const analytics = require('../src/analytics');
const performance = require('../src/performance');
const auth = require('../src/auth');
const db = require('../src/db');
const notifier = require('../src/notifier');

test('floorToStep and formatByStep round down safely without IEEE 754 drift', () => {
  assert.equal(exchange.formatByStep(0.00015999, '0.00001000'), '0.00015');
  assert.equal(exchange.formatByStep(49338.159, '0.01000000'), '49338.15');
  assert.equal(exchange.formatByStep(12.999, '1.00000000'), '12');
  assert.equal(exchange.floorToStep(0.0003996, '0.00001000'), 0.00039);
});

test('calcularMetricasNetas computes break-even and net PnL accurately', () => {
  const m = executor.calcularMetricasNetas({
    buyPrice: 100,
    tpPrice: 102,
    slLimitPrice: 98.8,
    qty: 0.15,
    feePct: 0.1,
  });
  assert.ok(m.breakEvenPrice > 100.19 && m.breakEvenPrice < 100.21);
  assert.equal(m.grossPnlTp, 0.3);
  assert.ok(m.netPnlTp < m.grossPnlTp);
  assert.ok(m.netPnlSl < m.grossPnlSl);
});

test('matchClosedTradesFifo pairs BUY and SELL executions cleanly', () => {
  const trades = [
    { id: 1, time: 1000, isBuyer: true, qty: '0.00040', price: '50000', quoteQty: '20', commission: '0.00000040', commissionAsset: 'BTC' },
    { id: 2, time: 2000, isBuyer: false, qty: '0.00039', price: '51000', quoteQty: '19.89', commission: '0.01989', commissionAsset: 'USDT' },
  ];
  const { closed, feesByAsset } = performance.matchClosedTradesFifo('BTCUSDT', trades);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].grossPnl, 0.39);
  assert.ok(closed[0].netPnl > 0.35 && closed[0].netPnl < 0.39);
  assert.equal(feesByAsset.BTC, 0.0000004);
  assert.equal(feesByAsset.USDT, 0.01989);
});

test('analyzeEntryContext returns closed-candle score, S/R, 3TF and SL suggestion', () => {
  const candles = Array.from({ length: 80 }, (_, i) => ({
    openTime: i * 60000,
    open: 100 + Math.sin(i / 4) * 2,
    high: 101 + Math.sin(i / 4) * 2,
    low: 99 + Math.sin(i / 4) * 2,
    close: 100.2 + Math.sin(i / 4) * 2,
    volume: 10 + (i % 5),
  }));
  const ctx = analytics.analyzeEntryContext({
    symbol: 'BTCUSDT',
    interval: '15m',
    candles,
    htfInterval: '1h',
    htfCandles: candles,
    htf2Interval: '4h',
    htf2Candles: candles,
    orderBook: { spreadPct: 0.01, buyPressurePct: 60 },
  });
  assert.equal(ctx.available, true);
  assert.equal(ctx.closedCandleUsed, true);
  assert.ok(ctx.score >= 0 && ctx.score <= 100);
  assert.ok(ctx.suggestion.slLimitPct > ctx.suggestion.slTriggerPct);
  assert.ok(ctx.metrics.support !== null || ctx.metrics.resistance !== null);
});

test('auth scrypt hashing and TOTP verification behave securely', () => {
  const hash = auth.hashPassword('ClaveSegura!2026');
  assert.equal(auth.verifyPassword('ClaveSegura!2026', hash), true);
  assert.equal(auth.verifyPassword('Incorrecta', hash), false);

  const secret = auth.generateTotpSecret();
  const code = auth.generateTotp(secret);
  assert.equal(auth.verifyTotp(secret, code), true);
  assert.equal(auth.verifyTotp(secret, code === '000000' ? '111111' : '000000'), false);
});

// --- 5 PRUEBAS DE REGRESION CON MOCKS ---

test('regression 1: base-asset commission + floorToStep + dust_delta ledger', () => {
  const executedQty = 0.0004;
  const commBase = 0.0000004;
  const netRaw = executedQty - commBase;
  const sellStr = exchange.formatByStep(netRaw, '0.00001000');
  const sellQty = Number(sellStr);
  const dustDelta = Number((netRaw - sellQty).toFixed(10));

  assert.equal(sellStr, '0.00039');
  assert.equal(dustDelta, 0.0000096);

  if (db.isEnabled()) {
    const ok = db.recordDust({
      par: 'BTCUSDT',
      baseAsset: 'BTC',
      dustDelta,
      sourceOrderId: 'test-order-1',
      nota: 'TEST_DUST',
    });
    assert.equal(ok, true);
  }
});

test('regression 2: PARTIAL FILL places OCO on executed fraction when >= MIN_NOTIONAL', async () => {
  const orig = {
    dryRun: config.dryRun,
    apiKey: config.apiKey,
    apiSecret: config.apiSecret,
    timeout: config.orderFillTimeoutSec,
    poll: config.orderPollIntervalMs,
    getSymbolFilters: exchange.getSymbolFilters,
    getTickerPrice: exchange.getTickerPrice,
    getFreeBalance: exchange.getFreeBalance,
    getOpenOrders: exchange.getOpenOrders,
    placeLimitOrder: exchange.placeLimitOrder,
    getOrder: exchange.getOrder,
    cancelOrder: exchange.cancelOrder,
    placeOcoSellOrder: exchange.placeOcoSellOrder,
    signedRequest: exchange.signedRequest,
  };

  let ocoPlacedQty = null;
  try {
    config.dryRun = false;
    config.apiKey = 'mock-key';
    config.apiSecret = 'mock-secret';
    config.orderFillTimeoutSec = 0; // timeout inmediato para probar cancelacion parcial
    config.orderPollIntervalMs = 10;

    exchange.getSymbolFilters = async () => ({
      symbol: 'BTCUSDT',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      status: 'TRADING',
      stepSize: '0.00001000',
      minQty: 0.00001,
      tickSize: '0.01000000',
      minNotional: 5,
    });
    exchange.getTickerPrice = async () => 50000;
    exchange.getFreeBalance = async (asset) => (asset === 'USDT' ? 100 : 0.0002);
    exchange.getOpenOrders = async () => [];
    exchange.placeLimitOrder = async () => ({
      orderId: 999,
      status: 'PARTIALLY_FILLED',
      executedQty: '0.00020',
      cummulativeQuoteQty: '10',
      fills: [{ commission: '0', commissionAsset: 'USDT' }],
    });
    exchange.cancelOrder = async () => ({ status: 'CANCELED' });
    exchange.getOrder = async () => ({
      orderId: 999,
      status: 'CANCELED',
      executedQty: '0.00020',
      cummulativeQuoteQty: '10',
    });
    exchange.placeOcoSellOrder = async (p) => {
      ocoPlacedQty = p.quantity;
      return { orderListId: 777 };
    };
    exchange.signedRequest = async () => [];

    const res = await executor.ejecutarOperacion({
      symbol: 'BTCUSDT',
      usdtAmount: 15,
      tpPct: 2,
      slTriggerPct: 1,
      slLimitPct: 1.2,
      limitOffsetPct: 0,
    });
    assert.equal(res.filled, true);
    assert.equal(ocoPlacedQty, '0.00020');
  } finally {
    Object.assign(exchange, {
      getSymbolFilters: orig.getSymbolFilters,
      getTickerPrice: orig.getTickerPrice,
      getFreeBalance: orig.getFreeBalance,
      getOpenOrders: orig.getOpenOrders,
      placeLimitOrder: orig.placeLimitOrder,
      getOrder: orig.getOrder,
      cancelOrder: orig.cancelOrder,
      placeOcoSellOrder: orig.placeOcoSellOrder,
      signedRequest: orig.signedRequest,
    });
    config.dryRun = orig.dryRun;
    config.apiKey = orig.apiKey;
    config.apiSecret = orig.apiSecret;
    config.orderFillTimeoutSec = orig.timeout;
    config.orderPollIntervalMs = orig.poll;
  }
});

test('regression 3: moverSlABreakEven sends critical alert if new OCO fails after cancel', async () => {
  const orig = {
    retries: config.ocoMaxRetries,
    getSymbolFilters: exchange.getSymbolFilters,
    getTickerPrice: exchange.getTickerPrice,
    getOpenOrders: exchange.getOpenOrders,
    cancelOrder: exchange.cancelOrder,
    getFreeBalance: exchange.getFreeBalance,
    placeOcoSellOrder: exchange.placeOcoSellOrder,
    enviarAlerta: notifier.enviarAlerta,
  };

  let criticalAlertSent = false;
  try {
    config.ocoMaxRetries = 1;
    exchange.getSymbolFilters = async () => ({
      symbol: 'BTCUSDT',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      stepSize: '0.00001000',
      minQty: 0.00001,
      tickSize: '0.01000000',
      minNotional: 5,
    });
    exchange.getTickerPrice = async () => 50200;
    exchange.getOpenOrders = async () => [{ orderId: 123, side: 'SELL' }];
    exchange.cancelOrder = async () => ({ status: 'CANCELED' });
    exchange.getFreeBalance = async () => 0.00039;
    exchange.placeOcoSellOrder = async () => {
      throw new Error('simulated network failure');
    };
    notifier.enviarAlerta = async (title) => {
      if (String(title).includes('ALERTA CRÍTICA')) criticalAlertSent = true;
      return true;
    };

    await assert.rejects(
      () =>
        executor.moverSlABreakEven({
          symbol: 'BTCUSDT',
          tpPrice: 51000,
          quantity: 0.00039,
          breakEvenPrice: 49500,
        }),
      /DESCUBIERTA/
    );
    assert.equal(criticalAlertSent, true);
  } finally {
    Object.assign(exchange, {
      getSymbolFilters: orig.getSymbolFilters,
      getTickerPrice: orig.getTickerPrice,
      getOpenOrders: orig.getOpenOrders,
      cancelOrder: orig.cancelOrder,
      getFreeBalance: orig.getFreeBalance,
      placeOcoSellOrder: orig.placeOcoSellOrder,
    });
    notifier.enviarAlerta = orig.enviarAlerta;
    config.ocoMaxRetries = orig.retries;
  }
});

test('regression 4: kill_switch and revoked session persist in SQLite', () => {
  if (!db.isEnabled()) return;
  db.setState('kill_switch', 'true');
  assert.equal(db.getState('kill_switch', 'false'), 'true');
  db.setState('kill_switch', 'false');
  assert.equal(db.getState('kill_switch', 'true'), 'false');

  const testJti = `jti-test-${Date.now()}`;
  db.addRevokedSession(testJti, Date.now() + 60000);
  assert.equal(db.isSessionRevoked(testJti), true);
});

test('regression 5: duplicate executionReport & trade IDs are deduplicated', () => {
  const trades = [
    { id: 55, time: 1000, isBuyer: true, qty: '0.00040', price: '50000', quoteQty: '20', commission: '0', commissionAsset: 'USDT' },
    { id: 55, time: 1000, isBuyer: true, qty: '0.00040', price: '50000', quoteQty: '20', commission: '0', commissionAsset: 'USDT' },
    { id: 56, time: 2000, isBuyer: false, qty: '0.00040', price: '51000', quoteQty: '20.4', commission: '0', commissionAsset: 'USDT' },
    { id: 56, time: 2000, isBuyer: false, qty: '0.00040', price: '51000', quoteQty: '20.4', commission: '0', commissionAsset: 'USDT' },
  ];
  const { closed } = performance.matchClosedTradesFifo('BTCUSDT', trades);
  assert.equal(closed.length, 1);

  if (db.isEnabled()) {
    const key = `dedupe-test-${Date.now()}`;
    const row = { fecha: new Date().toISOString(), par: 'BTCUSDT', order_id: '1', tipo: 'LIMIT', lado: 'BUY', precio: '50000', cantidad: '0.0004', total_usdt: '20', estado: 'FILLED' };
    assert.equal(db.insertEvent(row, key), true);
    assert.equal(db.insertEvent(row, key), false);
  }
});
