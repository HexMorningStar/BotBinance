/**
 * Modulo de autenticacion de alto nivel para acceso remoto (Docker / DigitalOcean).
 * Cero dependencias externas (100% Node.js crypto nativo):
 *  - Hash de contraseña con scrypt (memory-hard + salt aleatorio por contraseña)
 *  - Comparacion en tiempo constante (crypto.timingSafeEqual)
 *  - Sesiones firmadas HMAC-SHA256 en cookies HttpOnly + SameSite=Strict (+ Secure en HTTPS)
 *  - Revocacion real de sesion en servidor al cerrar sesion
 *  - 2FA TOTP opcional (RFC 6238, compatible con Google Authenticator / Authy)
 *  - Rate limiting por IP con bloqueo temporal ante fuerza bruta
 *  - Registro inmutable de auditoria en auth_audit.log
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./db');

const AUDIT_LOG_PATH = path.resolve(__dirname, '..', 'auth_audit.log');
const COOKIE_NAME = 'bot_binance_sid';

// Secreto efectivo de sesion (en local sin AUTH_ENABLED genera uno efimero seguro)
const EFFECTIVE_SESSION_SECRET =
  config.sessionSecret || crypto.randomBytes(32).toString('hex');

// Sesiones revocadas en memoria (jti -> expMs)
const revokedTokens = new Map();

// Control de intentos fallidos por IP (ip -> { failures: number[], lockedUntil: number })
const ipAttempts = new Map();
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 10 * 60 * 1000; // 10 min
const LOCKOUT_MS = 15 * 60 * 1000;        // 15 min

function appendAudit(event, ip, user = '', detail = '') {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    event,
    ip: ip || 'unknown',
    user: user || '',
    detail: detail || '',
  });
  try {
    fs.appendFileSync(AUDIT_LOG_PATH, `${line}\n`, 'utf8');
  } catch (_) {
    // no bloquear si falla disco
  }
}

function isLoopbackAddress(addr = '') {
  const s = String(addr);
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function getClientIp(req) {
  const remote = req.socket?.remoteAddress || 'unknown';
  // Confiar en X-Forwarded-For / X-Real-IP SOLO detras de proxy local (Nginx en loopback)
  if (isLoopbackAddress(remote)) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
    const realIp = req.headers['x-real-ip'];
    if (realIp) return String(realIp).trim();
  }
  return remote;
}

function safeEqualString(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Genera un hash seguro con scrypt.
 * Formato: scrypt$<saltHex>$<hashHex>
 */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

/**
 * Verifica una contraseña contra un hash scrypt en tiempo constante.
 */
function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  try {
    const derived = crypto.scryptSync(String(password), salt, 64, {
      N: 16384,
      r: 8,
      p: 1,
    });
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (_) {
    return false;
  }
}

/**
 * Decodifica Base32 (RFC 4648) para secretos TOTP 2FA.
 */
function base32ToBuffer(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(base32 || '').replace(/=+$/, '').replace(/\s+/g, '').toUpperCase();
  let bits = '';
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    bits += idx.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

/**
 * Genera codigo TOTP de 6 digitos (RFC 6238, SHA-1, 30s).
 */
function generateTotp(secretBase32, counterOffset = 0) {
  const key = base32ToBuffer(secretBase32);
  const counter = Math.floor(Date.now() / 1000 / 30) + counterOffset;
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);

  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

function verifyTotp(secretBase32, inputCode) {
  if (!secretBase32) return true; // 2FA no activado
  const cleanCode = String(inputCode || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) return false;
  for (const offset of [-1, 0, 1]) {
    if (safeEqualString(generateTotp(secretBase32, offset), cleanCode)) {
      return true;
    }
  }
  return false;
}

function generateTotpSecret() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = crypto.randomBytes(20);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

/**
 * Rate limit y bloqueo temporal por IP.
 */
function checkRateLimit(ip) {
  const now = Date.now();
  const rec = db.getIpRateLimit(ip) || ipAttempts.get(ip);
  if (!rec) return { allowed: true, retryAfterSec: 0 };

  if (rec.lockedUntil && rec.lockedUntil > now) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((rec.lockedUntil - now) / 1000),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordFailure(ip, user) {
  const now = Date.now();
  const rec = db.getIpRateLimit(ip) || ipAttempts.get(ip) || { failures: [], lockedUntil: 0 };
  rec.failures = (rec.failures || []).filter((t) => now - t < FAILURE_WINDOW_MS);
  rec.failures.push(now);
  if (rec.failures.length >= MAX_FAILURES) {
    rec.lockedUntil = now + LOCKOUT_MS;
    appendAudit('LOCKOUT', ip, user, `IP bloqueada ${Math.round(LOCKOUT_MS / 60000)} min por fuerza bruta`);
  }
  ipAttempts.set(ip, rec);
  db.setIpRateLimit(ip, rec.failures, rec.lockedUntil);
}

function clearFailures(ip) {
  ipAttempts.delete(ip);
  db.clearIpRateLimit(ip);
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  });
  return cookies;
}

function signTokenPayload(b64Payload) {
  return crypto
    .createHmac('sha256', EFFECTIVE_SESSION_SECRET)
    .update(b64Payload)
    .digest('base64url');
}

function createSessionToken(username) {
  const now = Date.now();
  const exp = now + config.sessionTtlHours * 3600 * 1000;
  const payload = {
    u: username,
    jti: crypto.randomBytes(12).toString('hex'),
    iat: now,
    exp,
  };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signTokenPayload(b64);
  return { token: `${b64}.${sig}`, exp };
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const expectedSig = signTokenPayload(b64);
  if (!safeEqualString(sig, expectedSig)) return null;

  try {
    const payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (!payload || !payload.exp || Date.now() > payload.exp) return null;
    if (payload.jti && (revokedTokens.has(payload.jti) || db.isSessionRevoked(payload.jti))) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function getAuthenticatedUser(req) {
  if (!config.authEnabled) return { u: 'local', local: true };
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  return verifySessionToken(token);
}

function revokeSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  const payload = verifySessionToken(token);
  if (payload && payload.jti) {
    revokedTokens.set(payload.jti, payload.exp);
    db.addRevokedSession(payload.jti, payload.exp);
  }
  // Limpieza oportunista de revocados expirados
  const now = Date.now();
  for (const [jti, exp] of revokedTokens.entries()) {
    if (exp < now) revokedTokens.delete(jti);
  }
}

function buildSessionCookie(token, maxAgeSec) {
  const flags = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (config.cookieSecure) flags.push('Secure');
  return flags.join('; ');
}

function buildClearCookie() {
  return buildSessionCookie('', 0);
}

/**
 * Valida credenciales completas (usuario, password scrypt, y 2FA TOTP si esta configurado).
 */
function attemptLogin({ username, password, totpCode, ip }) {
  const limit = checkRateLimit(ip);
  if (!limit.allowed) {
    appendAudit('LOGIN_BLOCKED', ip, username, `Bloqueado, reintentar en ${limit.retryAfterSec}s`);
    return {
      ok: false,
      status: 429,
      error: `Demasiados intentos fallidos. IP bloqueada temporalmente (${limit.retryAfterSec}s).`,
    };
  }

  const userOk = safeEqualString(String(username || '').trim(), config.authUsername);
  const passOk = verifyPassword(password, config.authPasswordHash);

  if (!userOk || !passOk) {
    recordFailure(ip, username);
    appendAudit('LOGIN_FAIL', ip, username, 'Usuario o contraseña invalidos');
    return { ok: false, status: 401, error: 'Credenciales inválidas.' };
  }

  if (config.authTotpSecret && !verifyTotp(config.authTotpSecret, totpCode)) {
    recordFailure(ip, username);
    appendAudit('LOGIN_FAIL_2FA', ip, username, 'Codigo 2FA TOTP invalido');
    return { ok: false, status: 401, error: 'Código 2FA inválido.' };
  }

  clearFailures(ip);
  const { token, exp } = createSessionToken(config.authUsername);
  appendAudit('LOGIN_OK', ip, config.authUsername, config.authTotpSecret ? 'Con 2FA' : 'Sin 2FA');
  return {
    ok: true,
    token,
    maxAgeSec: Math.floor((exp - Date.now()) / 1000),
    cookie: buildSessionCookie(token, Math.floor((exp - Date.now()) / 1000)),
  };
}

/**
 * Verifica que la configuracion de seguridad sea valida al arrancar.
 */
function validateStartupConfig() {
  if (config.authEnabled) {
    if (!config.authPasswordHash || !config.authPasswordHash.startsWith('scrypt$')) {
      throw new Error(
        'AUTH_ENABLED=true requiere AUTH_PASSWORD_HASH valido (generalo con: node scripts/gen-auth.js "TuPassword").'
      );
    }
    if (!config.sessionSecret || config.sessionSecret.length < 32) {
      throw new Error(
        'AUTH_ENABLED=true requiere SESSION_SECRET aleatorio de al menos 32 caracteres.'
      );
    }
  }
}

module.exports = {
  COOKIE_NAME,
  hashPassword,
  verifyPassword,
  generateTotp,
  verifyTotp,
  generateTotpSecret,
  getClientIp,
  getAuthenticatedUser,
  revokeSession,
  buildClearCookie,
  attemptLogin,
  appendAudit,
  validateStartupConfig,
};
