/**
 * Cliente WebSocket para User Data Stream de Binance Spot.
 * Soporta:
 *  - Modo moderno (Spot WebSocket API v3: userDataStream.subscribe.signature)
 *  - Modo legacy (REST listenKey + renovacion periodica automatica)
 *  - Reconexion automatica con backoff exponencial
 *  - Registro en tiempo real de eventos executionReport en consola y bitacora.csv
 */
const WebSocket = require('ws');
const config = require('./config');
const exchange = require('./exchange');
const logger = require('./logger');
const db = require('./db');
const notifier = require('./notifier');

class UserDataStream {
  constructor() {
    this.ws = null;
    this.listenKey = null;
    this.keepAliveTimer = null;
    this.reconnectTimer = null;
    this.isStopping = false;
    this.isRunning = false;
    this.reconnectAttempt = 0;
    this.activeMode = null;
    this.lastEventAt = null;
    this.connectedAt = null;
    this.disconnectedAt = null;
    this.downAlertSent = false;
    this.triggeredStops = new Map(); // orderId -> { symbol, triggeredAt, alerted }
  }

  /**
   * Reconciliacion REST tras inicio o reconexion WS para no perder eventos durante microcortes.
   */
  async reconcileFromRest() {
    if (!config.hasCredentials()) return;
    try {
      const openOrders = await exchange.getOpenOrders();
      const now = Date.now();
      const lastTs = Number(db.getState('last_reconciled_ts', '0')) || (now - 6 * 3600 * 1000);

      // Revisa ordenes STOP_LOSS_LIMIT que ya se dispararon (isWorking === true) para alerta de gap > 45s
      // Nota Binance Spot API: isWorking=false => esperando stopPrice; isWorking=true => activada en el libro.
      const activeStopIds = new Set();
      for (const o of openOrders || []) {
        if (o.type === 'STOP_LOSS_LIMIT' && o.isWorking === true && (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED')) {
          activeStopIds.add(o.orderId);
          const existing = this.triggeredStops.get(o.orderId);
          if (!existing) {
            this.triggeredStops.set(o.orderId, {
              symbol: o.symbol,
              triggeredAt: now,
              alerted: false,
            });
          } else if (!existing.alerted && now - existing.triggeredAt >= 45000) {
            existing.alerted = true;
            await notifier.enviarAlerta(
              `🚨 URGENTE: SL activado sin llenarse (${o.symbol})`,
              `La orden STOP_LOSS_LIMIT #${o.orderId} lleva más de 45s activada en el libro sin ejecutarse (posible salto rápido / gap).\n` +
                `Revisa el Tracker y valora ejecutar <b>Vender Emerg.</b> (cierre a mercado).`,
              { rawHtml: true }
            );
          }
        }
      }
      // Limpiar stops ya cerrados/cancelados del mapa de seguimiento
      for (const oid of this.triggeredStops.keys()) {
        if (!activeStopIds.has(oid)) this.triggeredStops.delete(oid);
      }

      // Reconciliar trades recientes por par vigilado/abierto desde lastTs
      const syms = new Set([...config.telegramWatchSymbols, ...(openOrders || []).map((o) => o.symbol)]);
      for (const sym of syms) {
        try {
          const trades = await exchange.signedRequest('GET', '/api/v3/myTrades', {
            symbol: sym,
            startTime: lastTs,
            limit: 50,
          });
          for (const t of Array.isArray(trades) ? trades : []) {
            const eventKey = `rest-trade-${sym}-${t.id}`;
            logger.registrarEvento(
              {
                fecha: new Date(t.time).toISOString(),
                par: sym,
                order_id: t.orderId,
                tipo: t.isMaker ? 'LIMIT_MAKER' : 'TRADE',
                lado: t.isBuyer ? 'BUY' : 'SELL',
                precio: t.price,
                cantidad: t.qty,
                total_usdt: Number(t.quoteQty || 0).toFixed(4),
                comision: t.commission,
                activo_comision: t.commissionAsset,
                estado: 'FILLED',
                nota: `Reconciliación REST (tradeId=${t.id})`,
              },
              { eventKey }
            );
          }
        } catch (_) {}
      }

      db.setState('last_reconciled_ts', String(now));
    } catch (_) {
      // no interrumpir stream
    }
  }

  getHealth() {
    const now = Date.now();
    return {
      running: this.isRunning,
      mode: this.activeMode,
      connectedAt: this.connectedAt ? new Date(this.connectedAt).toISOString() : null,
      lastEventAt: this.lastEventAt ? new Date(this.lastEventAt).toISOString() : null,
      lastEventAgoSec: this.lastEventAt ? Math.floor((now - this.lastEventAt) / 1000) : null,
      downForSec: this.disconnectedAt ? Math.floor((now - this.disconnectedAt) / 1000) : 0,
      reconnectAttempt: this.reconnectAttempt,
    };
  }

  /**
   * Inicia la escucha del User Data Stream.
   */
  async start() {
    if (this.isRunning) {
      logger.warn('El User Data Stream ya esta en ejecucion.');
      return;
    }
    if (!config.hasCredentials()) {
      throw new Error(
        'Faltan BINANCE_API_KEY o BINANCE_API_SECRET en config.env para iniciar el User Data Stream.'
      );
    }

    this.isStopping = false;
    this.isRunning = true;
    await this._connect();
  }

  /**
   * Detiene limpiamente el WebSocket y los temporizadores.
   */
  async stop() {
    this.isStopping = true;
    this.isRunning = false;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch (_) {
        // ignore close errors
      }
      this.ws = null;
    }
    if (this.listenKey) {
      const key = this.listenKey;
      this.listenKey = null;
      try {
        await exchange.closeListenKey(key);
      } catch (_) {
        // ignore close errors
      }
    }

    logger.info('User Data Stream detenido.');
  }

  async _connect() {
    if (this.isStopping) return;

    const mode = config.streamMode;
    if (mode === 'listenkey') {
      await this._connectListenKey();
      return;
    }

    // Por defecto ('auto' o 'wsapi') intenta Spot WebSocket API moderna primero
    try {
      await this._connectWsApi();
    } catch (err) {
      if (mode === 'auto') {
        logger.warn(`Modo wsapi no disponible (${err.message}). Probando fallback con listenKey...`);
        await this._connectListenKey();
      } else {
        throw err;
      }
    }
  }

  /**
   * Conecta mediante Spot WebSocket API v3 (userDataStream.subscribe.signature).
   */
  async _connectWsApi() {
    this.activeMode = 'wsapi';
    await exchange.syncTime(false);

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(config.wsApiUrl);
      this.ws = ws;

      ws.on('open', () => {
        const timestamp = exchange.getTimestamp();
        const params = {
          apiKey: config.apiKey,
          timestamp,
          recvWindow: config.recvWindow,
        };
        const sortedQuery = Object.keys(params)
          .sort()
          .map((k) => `${k}=${params[k]}`)
          .join('&');
        const signature = exchange.firmar(sortedQuery);

        ws.send(
          JSON.stringify({
            id: `sub-${Date.now()}`,
            method: 'userDataStream.subscribe.signature',
            params: {
              ...params,
              signature,
            },
          })
        );
      });

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch (_) {
          return;
        }

        // Respuesta a la suscripcion inicial
        if (msg.id && String(msg.id).startsWith('sub-')) {
          if (msg.status === 200) {
            this.reconnectAttempt = 0;
            this.connectedAt = Date.now();
            this.lastEventAt = Date.now();
            if (this.downAlertSent) {
              this.downAlertSent = false;
              notifier.enviarAlerta('✅ User Data Stream recuperado', 'Las alertas instantáneas de TP/SL vuelven a estar activas.').catch(() => {});
            }
            this.disconnectedAt = null;
            this.reconcileFromRest().catch(() => {});
            logger.ok(`User Data Stream activo (Spot WebSocket API | ${config.useTestnet ? 'TESTNET' : 'PRODUCCION'}).`);
            if (!settled) {
              settled = true;
              resolve();
            }
          } else {
            const errMsg = msg.error ? `${msg.error.code}: ${msg.error.msg}` : 'Suscripcion rechazada';
            if (!settled) {
              settled = true;
              ws.close();
              reject(new Error(errMsg));
            } else {
              logger.error(`Error en User Data Stream: ${errMsg}`);
            }
          }
          return;
        }

        // Eventos en tiempo real vienen envueltos en msg.event o directamente
        const payload = msg.event || msg;
        this._handleEvent(payload);
      });

      ws.on('error', (err) => {
        logger.error(`Error WebSocket (wsapi): ${err.message}`);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.on('close', () => {
        if (!this.isStopping && settled) {
          this._scheduleReconnect();
        }
      });
    });
  }

  /**
   * Conecta mediante metodo legacy REST listenKey + keep-alive periodico.
   */
  async _connectListenKey() {
    this.activeMode = 'listenKey';
    try {
      this.listenKey = await exchange.createListenKey();
    } catch (err) {
      logger.error(`No se pudo crear listenKey: ${err.message}`);
      this._scheduleReconnect();
      return;
    }

    const url = `${config.wsStreamUrl}/${this.listenKey}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on('open', () => {
      this.reconnectAttempt = 0;
      logger.ok(`User Data Stream activo (listenKey | ${config.useTestnet ? 'TESTNET' : 'PRODUCCION'}).`);
      this._startKeepAlive();
    });

    ws.on('message', (raw) => {
      try {
        const payload = JSON.parse(raw.toString());
        this._handleEvent(payload);
      } catch (_) {
        // ignore malformed json
      }
    });

    ws.on('error', (err) => {
      logger.error(`Error WebSocket (listenKey): ${err.message}`);
    });

    ws.on('close', () => {
      if (this.keepAliveTimer) {
        clearInterval(this.keepAliveTimer);
        this.keepAliveTimer = null;
      }
      if (!this.isStopping) {
        this._scheduleReconnect();
      }
    });
  }

  _startKeepAlive() {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    const intervalMs = config.listenKeyKeepAliveMin * 60 * 1000;
    this.keepAliveTimer = setInterval(async () => {
      if (!this.listenKey || this.isStopping) return;
      try {
        await exchange.keepAliveListenKey(this.listenKey);
        logger.info('listenKey renovado correctamente.');
      } catch (err) {
        logger.warn(`Fallo renovacion de listenKey: ${err.message}. Reconectando...`);
        if (this.ws) this.ws.close();
      }
    }, intervalMs);
  }

  _scheduleReconnect() {
    if (this.isStopping) return;
    if (!this.disconnectedAt) this.disconnectedAt = Date.now();
    this.reconnectAttempt += 1;
    const delaySec = Math.min(30, 2 ** Math.min(this.reconnectAttempt, 5));
    logger.warn(`User Data Stream desconectado. Reconectando en ${delaySec}s (intento #${this.reconnectAttempt})...`);
    this.reconnectTimer = setTimeout(() => {
      this._connect().catch((err) => {
        logger.error(`Error al reconectar stream: ${err.message}`);
        this._scheduleReconnect();
      });
    }, delaySec * 1000);
  }

  /**
   * Procesa eventos executionReport y listStatus (OCO).
   */
  _handleEvent(event) {
    if (!event || !event.e) return;
    this.lastEventAt = Date.now();

    if (event.e === 'executionReport') {
      const symbol = event.s;
      const orderId = event.i;
      const orderType = event.o;
      const side = event.S;
      const execStatus = event.X; // NEW, PARTIALLY_FILLED, FILLED, CANCELED, EXPIRED, REJECTED
      const lastPrice = Number(event.L || event.p || 0);
      const lastQty = Number(event.l || event.q || 0);
      const cumQuote = Number(event.Z || 0);
      const commission = event.n || '0';
      const commissionAsset = event.N || '';
      const isOco = Number(event.g || -1) > 0;
      const isSellFill = side === 'SELL' && execStatus === 'FILLED';
      let pnlEstimado = '';

      if (isSellFill && cumQuote > 0) {
        const csvRows = logger.leerUltimasFilas(500).reverse();
        const buyRow = csvRows.find(
          (r) =>
            String(r.par).toUpperCase() === symbol &&
            String(r.lado).toUpperCase() === 'BUY' &&
            ['FILLED', 'PARTIALLY_FILLED'].includes(String(r.estado).toUpperCase()) &&
            Number(r.precio) > 0
        );
        const execQtyTotal = Number(event.z || lastQty || 0);
        if (buyRow && execQtyTotal > 0) {
          const entryPrice = Number(buyRow.precio);
          const feeRate = Number(config.estimatedFeePct || 0.1) / 100;
          const entryNotional = entryPrice * execQtyTotal;
          const grossPnl = cumQuote - entryNotional;
          const estFees = (entryNotional + cumQuote) * feeRate;
          const netPnl = grossPnl - estFees;
          const pct = entryNotional > 0 ? (netPnl / entryNotional) * 100 : 0;
          pnlEstimado = `${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(4)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;

          const isTp = orderType === 'LIMIT_MAKER' || (orderType === 'LIMIT' && netPnl >= 0);
          const isSl = orderType === 'STOP_LOSS_LIMIT' || orderType === 'STOP_LOSS';
          const title = isTp
            ? `🎯 Take Profit ejecutado: ${symbol}`
            : isSl
              ? `🛡️ Stop Loss ejecutado: ${symbol}`
              : `✅ Venta ejecutada: ${symbol}`;
          const resEmoji = netPnl >= 0 ? '🟢' : '🔴';

          notifier.enviarAlerta(
            title,
            `${resEmoji} Resultado neto est.: <b>${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(4)} USDT</b> (<b>${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</b>)\n` +
              `🔹 Entrada: <code>${entryPrice}</code>\n` +
              `⏱ Salida: <code>${lastPrice > 0 ? lastPrice : (cumQuote / execQtyTotal).toFixed(4)}</code>\n` +
              `📦 Cantidad: <code>${execQtyTotal}</code>\n` +
              `💰 Total recibido: <code>$${cumQuote.toFixed(4)} USDT</code>\n` +
              `🧾 Bruto: <code>${grossPnl >= 0 ? '+' : ''}$${grossPnl.toFixed(4)}</code> · Fee est.: <code>-$${estFees.toFixed(4)}</code>`,
            { rawHtml: true }
          ).catch(() => {});
        }
      }

      const eventKey = `ws-${symbol}-${orderId}-${execStatus}-${event.t || event.E || lastQty}`;
      logger.registrarEvento(
        {
          par: symbol,
          order_id: orderId,
          tipo: isOco ? `OCO:${orderType}` : orderType,
          lado: side,
          precio: lastPrice > 0 ? lastPrice.toString() : event.p,
          cantidad: lastQty > 0 ? lastQty.toString() : event.q,
          total_usdt: cumQuote > 0 ? cumQuote.toFixed(4) : '',
          comision: commission,
          activo_comision: commissionAsset,
          estado: execStatus,
          pnl_estimado: pnlEstimado,
          nota: `WS executionReport (${event.x || execStatus})`,
        },
        { eventKey }
      );
    } else if (event.e === 'listStatus') {
      logger.info(
        `Evento OCO (listStatus) ${event.s} | orderListId=${event.g} | estado=${event.L}`
      );
    }
  }
}

module.exports = UserDataStream;
