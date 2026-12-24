/**
 * Utilidad para generar credenciales seguras para Docker / DigitalOcean.
 * Uso:
 *   node scripts/gen-auth.js "TuPasswordSuperSeguro123!"
 *
 * Opcionalmente añade --2fa para generar tambien un secreto TOTP (Google Authenticator / Authy).
 */
const crypto = require('crypto');
const auth = require('../src/auth');

const args = process.argv.slice(2);
const want2fa = args.includes('--2fa');
const password = args.find((a) => !a.startsWith('--'));

if (!password || password.length < 10) {
  console.error('Uso: node scripts/gen-auth.js "TuPasswordDeMinimo10Caracteres" [--2fa]');
  process.exit(1);
}

const passwordHash = auth.hashPassword(password);
const sessionSecret = crypto.randomBytes(32).toString('hex');

console.log('\n============================================================');
console.log(' CREDENCIALES SEGURAS GENERADAS (copiar a config.env)');
console.log('============================================================\n');
console.log('AUTH_ENABLED=true');
console.log('AUTH_USERNAME=admin');
console.log(`AUTH_PASSWORD_HASH=${passwordHash}`);
console.log(`SESSION_SECRET=${sessionSecret}`);
console.log('COOKIE_SECURE=true');

if (want2fa) {
  const totpSecret = auth.generateTotpSecret();
  const uri = `otpauth://totp/BotBinance:admin?secret=${totpSecret}&issuer=BotBinance`;
  console.log(`AUTH_TOTP_SECRET=${totpSecret}`);
  console.log(`\nURL para Google Authenticator / Authy:\n${uri}`);
}

console.log('\n(NUNCA subas estos valores a GitHub)\n');
