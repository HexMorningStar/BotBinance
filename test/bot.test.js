const test = require('node:test');
const assert = require('node:assert/strict');

const exchange = require('../src/exchange');
const executor = require('../src/executor');
const analytics = require('../src/analytics');
const performance = require('../src/performance');
const auth = require('../src/auth');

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
    { time: 1000, isBuyer: true, qty: '0.00040', price: '50000', quoteQty: '20', commission: '0.00000040', commissionAsset: 'BTC' },
    { time: 2000, isBuyer: false, qty: '0.00039', price: '51000', quoteQty: '19.89', commission: '0.01989', commissionAsset: 'USDT' },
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
