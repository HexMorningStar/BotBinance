/**
 * Modulo de registro en consola y persistencia en bitacora.csv.
 * Columnas:
 * fecha,par,order_id,tipo,lado,precio,cantidad,total_usdt,comision,activo_comision,estado,pnl_estimado,nota
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./db');

const CSV_HEADERS = [
  'fecha',
  'par',
  'order_id',
  'tipo',
  'lado',
  'precio',
  'cantidad',
  'total_usdt',
  'comision',
  'activo_comision',
  'estado',
  'pnl_estimado',
  'nota',
];

const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
};

/**
 * Asegura que el archivo CSV exista con su encabezado.
 */
function ensureCsvFile() {
  const dir = path.dirname(config.logFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(config.logFile)) {
    fs.writeFileSync(config.logFile, `${CSV_HEADERS.join(',')}\n`, 'utf8');
  }
}

/**
 * Escapa un valor para formato CSV RFC 4180.
 * @param {any} val
 * @returns {string}
 */
function escapeCsvValue(val) {
  if (val === undefined || val === null) return '';
  const str = String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Parsea una linea CSV respetando campos entre comillas.
 * @param {string} line
 * @returns {string[]}
 */
function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current);
  return result;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * Registra un mensaje informativo en consola.
 */
function info(msg) {
  console.log(`${COLORS.dim}[${nowIso()}]${COLORS.reset} ${COLORS.cyan}INFO${COLORS.reset}  ${msg}`);
}

function ok(msg) {
  console.log(`${COLORS.dim}[${nowIso()}]${COLORS.reset} ${COLORS.green}OK${COLORS.reset}    ${msg}`);
}

function warn(msg) {
  console.warn(`${COLORS.dim}[${nowIso()}]${COLORS.reset} ${COLORS.yellow}AVISO${COLORS.reset} ${msg}`);
}

function error(msg) {
  console.error(`${COLORS.dim}[${nowIso()}]${COLORS.reset} ${COLORS.red}ERROR${COLORS.reset} ${msg}`);
}

/**
 * Escribe un evento estructurado en bitacora.csv y lo imprime en consola.
 * @param {Object} entry
 */
function registrarEvento(entry = {}, options = {}) {
  ensureCsvFile();

  const row = {
    fecha: entry.fecha || nowIso(),
    par: entry.par || '',
    order_id: entry.order_id ?? '',
    tipo: entry.tipo || '',
    lado: entry.lado || '',
    precio: entry.precio ?? '',
    cantidad: entry.cantidad ?? '',
    total_usdt: entry.total_usdt ?? '',
    comision: entry.comision ?? '0',
    activo_comision: entry.activo_comision || '',
    estado: entry.estado || '',
    pnl_estimado: entry.pnl_estimado ?? '',
    nota: entry.nota || '',
  };

  // Si viene eventKey (ej. executionReport de WS), dedupe atomico en SQLite
  if (options && options.eventKey && db.isEnabled()) {
    const inserted = db.insertEvent(row, options.eventKey);
    if (!inserted) return row; // duplicado ignorado
  } else {
    db.insertEvent(row, null);
  }

  const csvLine = CSV_HEADERS.map((key) => escapeCsvValue(row[key])).join(',');
  fs.appendFileSync(config.logFile, `${csvLine}\n`, 'utf8');

  const color =
    row.estado === 'FILLED' || row.estado === 'SIMULACION'
      ? COLORS.green
      : row.estado === 'ERROR' || row.estado === 'REJECTED' || row.estado === 'CANCELED'
        ? COLORS.yellow
        : COLORS.blue;

  console.log(
    `${COLORS.dim}[${row.fecha}]${COLORS.reset} ${color}${row.estado || 'EVENTO'}${COLORS.reset} | ` +
      `${row.par} ${row.lado} ${row.tipo} | id=${row.order_id || '-'} | ` +
      `precio=${row.precio || '-'} | cant=${row.cantidad || '-'} | total=${row.total_usdt || '-'} USDT` +
      (row.nota ? ` | ${row.nota}` : '')
  );

  return row;
}

/**
 * Lee las ultimas N filas de bitacora.csv como arreglo de objetos.
 * @param {number} limit
 * @returns {Object[]}
 */
function leerUltimasFilas(limit = 10) {
  if (!fs.existsSync(config.logFile)) {
    return [];
  }

  const content = fs.readFileSync(config.logFile, 'utf8').trim();
  if (!content) return [];

  const lines = content.split(/\r?\n/).filter(Boolean);
  if (lines.length <= 1) return [];

  const dataLines = lines.slice(1);
  const selected = dataLines.slice(-Math.max(1, limit));

  return selected.map((line) => {
    const values = parseCsvLine(line);
    const obj = {};
    CSV_HEADERS.forEach((header, idx) => {
      obj[header] = values[idx] !== undefined ? values[idx] : '';
    });
    return obj;
  });
}

function isSimulatedRow(r) {
  if (!r) return true;
  const st = String(r.estado || '').toUpperCase();
  const id = String(r.order_id || '').toUpperCase();
  const nota = String(r.nota || '').toUpperCase();
  return st === 'SIMULACION' || id.startsWith('SIM-') || nota.includes('DRY_RUN') || nota.includes('(TESTNET)');
}

/**
 * Suma el total en USDT de compras reales ejecutadas hoy (segun fecha ISO UTC YYYY-MM-DD).
 * Excluye simulaciones, Testnet, errores y ordenes canceladas/rechazadas.
 * @returns {number}
 */
function getDailyExecutedUsdt() {
  const rows = leerUltimasFilas(2000);
  const today = new Date().toISOString().slice(0, 10);
  const ignoredStates = new Set(['SIMULACION', 'ERROR', 'CANCELED', 'REJECTED', 'EXPIRED', 'NEW']);
  const seenOrderIds = new Set();

  let total = 0;
  for (const r of rows) {
    if (!r.fecha || !r.fecha.startsWith(today)) continue;
    if (isSimulatedRow(r)) continue;
    if (String(r.lado).toUpperCase() !== 'BUY') continue;
    if (ignoredStates.has(String(r.estado).toUpperCase())) continue;
    if (String(r.nota || '').includes('WS executionReport')) continue;
    if (String(r.nota || '').includes('Reconciliación REST')) continue;
    const oid = String(r.order_id || '').trim();
    if (oid && seenOrderIds.has(oid)) continue;
    if (oid) seenOrderIds.add(oid);
    const val = Number(r.total_usdt);
    if (Number.isFinite(val) && val > 0) total += val;
  }
  return Number(total.toFixed(4));
}

/**
 * Devuelve un resumen operativo SOLO de operaciones reales (excluyendo simulaciones/Testnet).
 */
function getSummary() {
  const rows = leerUltimasFilas(2000);
  let simulaciones = 0;
  let totalReales = 0;
  let comprasReales = 0;
  let ventasOco = 0;
  let errores = 0;

  for (const r of rows) {
    if (isSimulatedRow(r)) {
      simulaciones += 1;
      continue;
    }
    totalReales += 1;
    const st = String(r.estado || '').toUpperCase();
    const lado = String(r.lado || '').toUpperCase();
    if (st === 'ERROR' || st === 'REJECTED') errores += 1;
    else if (lado === 'BUY' && (st === 'FILLED' || st === 'PARTIALLY_FILLED')) comprasReales += 1;
    else if (lado === 'SELL' && String(r.tipo || '').includes('OCO')) ventasOco += 1;
  }

  return {
    totalRegistros: totalReales,
    totalReales,
    simulaciones,
    comprasReales,
    ventasOco,
    errores,
    dailyUsedUsdt: getDailyExecutedUsdt(),
  };
}

module.exports = {
  CSV_HEADERS,
  info,
  ok,
  warn,
  error,
  registrarEvento,
  leerUltimasFilas,
  getDailyExecutedUsdt,
  getSummary,
  ensureCsvFile,
};
