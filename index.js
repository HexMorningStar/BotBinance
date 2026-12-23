/**
 * CLI interactivo del Bot Asistente de Ejecucion para Binance Spot.
 * Permite:
 *  1. Ejecutar una nueva operacion (LIMIT BUY + proteccion OCO)
 *  2. Ver el resumen de la ultima operacion o ultimas N filas de bitacora.csv
 *  3. Consultar saldo libre en Spot y ordenes abiertas actuales
 *  4. Iniciar / detener escucha en tiempo real (User Data Stream)
 */
const readline = require('readline');
const config = require('./src/config');
const exchange = require('./src/exchange');
const executor = require('./src/executor');
const logger = require('./src/logger');
const UserDataStream = require('./src/stream');

const stream = new UserDataStream();

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function preguntar(texto, valorPorDefecto = '') {
  const hint = valorPorDefecto !== '' ? ` [${valorPorDefecto}]` : '';
  return new Promise((resolve) => {
    rl.question(`${texto}${hint}: `, (respuesta) => {
      const limpio = respuesta.trim();
      resolve(limpio === '' ? String(valorPorDefecto) : limpio);
    });
  });
}

function mostrarEncabezado() {
  const entorno = config.useTestnet ? 'TESTNET' : 'PRODUCCION (!)';
  const modo = config.dryRun ? 'DRY_RUN (simulacion)' : 'REAL (!)';
  console.log('\n============================================================');
  console.log('   BOT ASISTENTE DE EJECUCION - BINANCE SPOT');
  console.log('============================================================');
  console.log(` Entorno: ${entorno} | Modo: ${modo}`);
  console.log(` Claves:  ${config.hasCredentials() ? 'Configuradas' : 'No configuradas'} | Stream: ${stream.isRunning ? 'ACTIVO' : 'Inactivo'}`);
  console.log(` Archivo: ${config.logFile}`);
  console.log('============================================================');
}

function mostrarMenu() {
  console.log('\nSelecciona una opcion:');
  console.log('  1) Ejecutar nueva operacion (LIMIT BUY + OCO)');
  console.log('  2) Ver ultimas N filas / resumen de bitacora.csv');
  console.log('  3) Consultar saldo libre Spot y ordenes abiertas');
  console.log(`  4) ${stream.isRunning ? 'Detener' : 'Iniciar'} User Data Stream en tiempo real`);
  console.log('  5) Salir\n');
}

async function opcionNuevaOperacion() {
  console.log('\n--- Nueva operacion (manual / bajo comando) ---');
  const symbol = (await preguntar('Par Spot (ej. BTCUSDT, ETHUSDT, SOLUSDT)', 'BTCUSDT')).toUpperCase();
  const usdtAmount = Number(await preguntar('Monto en USDT', '15'));
  const tpPct = Number(await preguntar('% Take Profit sobre entrada', '2.5'));
  const slTriggerPct = Number(await preguntar('% Stop Loss activador (caida)', '1.2'));
  const slLimitPct = Number(
    await preguntar('% Stop Loss limite (debe ser mayor al activador)', (slTriggerPct + 0.2).toFixed(2))
  );
  const limitOffsetPct = Number(
    await preguntar('% por debajo del precio actual para LIMIT BUY (0 = precio actual)', '0.05')
  );

  if (!config.dryRun) {
    const confirm = await preguntar(
      `CONFIRMACION: Estas en modo REAL (${config.useTestnet ? 'TESTNET' : 'PRODUCCION'}). Escribe SI para enviar la orden`,
      'NO'
    );
    if (confirm.toUpperCase() !== 'SI') {
      logger.info('Operacion cancelada por el usuario.');
      return;
    }
  }

  await executor.ejecutarOperacion({
    symbol,
    usdtAmount,
    tpPct,
    slTriggerPct,
    slLimitPct,
    limitOffsetPct,
  });
}

async function opcionVerBitacora() {
  const nStr = await preguntar('Cuantas filas recientes deseas ver', '10');
  const n = Math.max(1, parseInt(nStr, 10) || 10);
  const rows = logger.leerUltimasFilas(n);

  if (rows.length === 0) {
    logger.info('La bitacora aun no tiene registros.');
    return;
  }

  console.log(`\n--- Ultimas ${rows.length} filas de bitacora.csv ---`);
  rows.forEach((r, idx) => {
    console.log(
      `${idx + 1}. [${r.fecha}] ${r.estado} | ${r.par} ${r.lado} ${r.tipo} | id=${r.order_id || '-'} | ` +
        `precio=${r.precio} | cant=${r.cantidad} | total=${r.total_usdt} | com=${r.comision} ${r.activo_comision} | ` +
        `pnl=${r.pnl_estimado || '-'}${r.nota ? ` | ${r.nota}` : ''}`
    );
  });

  const last = rows[rows.length - 1];
  console.log('\nResumen de la ultima fila:');
  console.log(`  Par: ${last.par} | Tipo: ${last.tipo} ${last.lado} | Estado: ${last.estado}`);
  console.log(`  Precio: ${last.precio} | Cantidad: ${last.cantidad} | Total USDT: ${last.total_usdt}`);
  console.log(`  PnL est.: ${last.pnl_estimado || 'N/A'} | Nota: ${last.nota || '-'}\n`);
}

async function opcionSaldoYOrdenes() {
  if (!config.hasCredentials()) {
    logger.warn('Configura BINANCE_API_KEY y BINANCE_API_SECRET en config.env para consultar saldos y ordenes.');
    return;
  }

  logger.info(`Consultando cuenta Spot en ${config.useTestnet ? 'TESTNET' : 'PRODUCCION'}...`);
  const [balances, openOrders] = await Promise.all([
    exchange.getAccountBalances(true),
    exchange.getOpenOrders(),
  ]);

  console.log('\n--- Saldos Spot (> 0) ---');
  if (balances.length === 0) {
    console.log('  (Sin saldos disponibles)');
  } else {
    balances.forEach((b) => {
      console.log(`  ${b.asset.padEnd(8)} libre=${b.free} | bloqueado=${b.locked}`);
    });
  }

  console.log('\n--- Ordenes abiertas ---');
  if (openOrders.length === 0) {
    console.log('  (No hay ordenes abiertas)');
  } else {
    openOrders.forEach((o) => {
      console.log(
        `  ${o.symbol} | id=${o.orderId} | ${o.side} ${o.type} | precio=${o.price} | stop=${o.stopPrice || '-'} | ` +
          `cant=${o.origQty} | estado=${o.status}`
      );
    });
  }
  console.log('');
}

async function opcionToggleStream() {
  if (stream.isRunning) {
    await stream.stop();
  } else {
    await stream.start();
  }
}

async function loopPrincipal() {
  mostrarEncabezado();

  let salir = false;
  while (!salir) {
    mostrarMenu();
    const opcion = await preguntar('Opcion', '1');

    try {
      switch (opcion) {
        case '1':
          await opcionNuevaOperacion();
          break;
        case '2':
          await opcionVerBitacora();
          break;
        case '3':
          await opcionSaldoYOrdenes();
          break;
        case '4':
          await opcionToggleStream();
          break;
        case '5':
          salir = true;
          break;
        default:
          logger.warn('Opcion no valida. Elige un numero del 1 al 5.');
      }
    } catch (err) {
      logger.error(err.message);
    }
  }

  await stream.stop();
  rl.close();
  console.log('Hasta pronto.\n');
}

process.on('SIGINT', async () => {
  console.log('\nCerrando bot de forma segura...');
  await stream.stop();
  rl.close();
  process.exit(0);
});

loopPrincipal().catch(async (err) => {
  logger.error(`Error fatal: ${err.message}`);
  await stream.stop();
  rl.close();
  process.exit(1);
});
