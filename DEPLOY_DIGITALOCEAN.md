# Despliegue Seguro en Docker + DigitalOcean

Guía paso a paso para subir tu bot a un **Droplet de DigitalOcean** y acceder desde PC, tablet o celular con **HTTPS**, **login scrypt**, **2FA TOTP** y **firewall**.

---

## 1. Requisitos previos
- Un Droplet Ubuntu 22.04 / 24.04 LTS (con 1 GB RAM basta).
- Un dominio o subdominio apuntando a la IP pública de tu Droplet (ej. `bot.tudominio.com`).
- Docker + Docker Compose instalados en el Droplet.
- Nginx + Certbot para HTTPS (nunca expongas el puerto `3000` directo a internet).

---

## 2. Subir el proyecto al Droplet
En tu Droplet:
```bash
git clone https://github.com/HexMorningStar/BotBinance.git
cd BotBinance
touch bitacora.csv auth_audit.log
mkdir -p data
```

---

## 3. Generar credenciales de acceso de alto nivel (con 2FA opcional)
Ejecuta dentro del Droplet (o en tu PC):
```bash
node scripts/gen-auth.js "UnaContraseñaLargaYUnica!2026" --2fa
```
El script imprimirá:
- `AUTH_ENABLED=true`
- `AUTH_USERNAME=admin`
- `AUTH_PASSWORD_HASH=scrypt$...`
- `SESSION_SECRET=...`
- `AUTH_TOTP_SECRET=...` (y la URL `otpauth://` para añadirla a **Google Authenticator** o **Authy**).

Copia esos valores a `config.env` en el Droplet junto con tus claves de Binance y configura:
```env
HOST=0.0.0.0
UI_PORT=3000
COOKIE_SECURE=true
ALLOWED_ORIGINS=https://bot.tudominio.com
```

---

## 4. Levantar el contenedor con Docker Compose
```bash
docker compose up -d --build
docker compose logs -f
```
El contenedor corre como usuario **no-root (`node`)**, con `no-new-privileges:true`, límite de `512m` RAM y publica el puerto **únicamente en `127.0.0.1:3000`**.

---

## 5. Configurar HTTPS con Nginx + Certbot
```bash
sudo cp deploy/nginx-bot.conf /etc/nginx/sites-available/bot-binance
sudo nano /etc/nginx/sites-available/bot-binance   # Cambia bot.tudominio.com
sudo ln -s /etc/nginx/sites-available/bot-binance /etc/nginx/sites-enabled/
sudo nginx -t
sudo certbot --nginx -d bot.tudominio.com
sudo systemctl reload nginx
```

---

## 6. Firewall (UFW) en el Droplet
```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

---

## 7. Seguridad obligatoria en Binance
- Restringe la API Key de Producción a la **IP pública estática del Droplet**.
- Habilita **solo Spot Trading** (sin retiros ni futuros).
- Mantén `DRY_RUN=true` hasta probar el login, 2FA, gráfico y Tracker desde tu celular y tablet.
- Revisa periódicamente `auth_audit.log` para verificar intentos de acceso.

---

## Actualizar el bot en el futuro
```bash
cd BotBinance
git pull
docker compose up -d --build
```
