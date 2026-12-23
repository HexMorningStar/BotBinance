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

      logger.registrarEvento({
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
        nota: `WS executionReport (${event.x || execStatus})`,
      });
    } else if (event.e === 'listStatus') {
      logger.info(
        `Evento OCO (listStatus) ${event.s} | orderListId=${event.g} | estado=${event.L}`
      );
    }
  }
}

module.exports = UserDataStream;
