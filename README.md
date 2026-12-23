# Bot Asistente de Ejecución — Binance Spot

Bot asistente en Node.js para facilitar la colocación **manual / bajo comando** de órdenes pequeñas en **Binance Spot** (por ejemplo, bloques de `$15 USDT`).

> **Importante:** Este bot **NO** es un bot de señales, **NO** analiza gráficos ni indicadores y **NO** toma decisiones autónomas de entrada. Tú decides el par, el monto en USDT y los porcentajes de salida (TP/SL), y el bot se encarga del cálculo exacto, redondeo seguro hacia abajo, validación de filtros, ejecución y protección **OCO**.

---

## Estructura del proyecto

```text
Bot Binance/
├── .env.example          # Plantilla de variables de entorno
├── .gitignore            # Excluye claves, config.env, node_modules y bitacora.csv
├── config.env            # Configuración local (DRY_RUN=true y USE_TESTNET=true por defecto)
├── index.js              # CLI interactivo por terminal
├── package.json          # Dependencias (axios, ws, dotenv) y scripts
├── README.md             # Guía paso a paso
└── src/
    ├── config.js         # Carga y validación de variables de entorno
    ├── exchange.js       # Cliente REST oficial Binance Spot + filtros + redondeo seguro
    ├── executor.js       # Flujo ejecutarOperacion (LIMIT BUY -> FILLED -> OCO SELL)
    ├── logger.js         # Consola + persistencia en bitacora.csv
    └── stream.js         # WebSocket User Data Stream (executionReport + reconexión)
```

---

## 1. Instalación de dependencias

Requiere **Node.js 18+** (recomendado 20 LTS o superior).

```bash
npm install
```

*(En Windows PowerShell, si la política de ejecución bloquea `npm.ps1`, usa `npm.cmd install`.)*

---

## 2. Configurar claves de Binance Spot Testnet

1. Entra a [Binance Spot Testnet](https://testnet.binance.vision/) e inicia sesión con GitHub.
2. En la sección **API Keys**, genera un par de claves (`HMAC_SHA256`).
3. Abre `config.env` (o copia `.env.example` a `config.env`) y pega tus credenciales:

```env
BINANCE_API_KEY=tu_api_key_testnet
BINANCE_API_SECRET=tu_api_secret_testnet

DRY_RUN=true
USE_TESTNET=true
```

> Por seguridad, `DRY_RUN=true` y `USE_TESTNET=true` vienen activados por defecto.  
> El archivo `config.env` y `.env` están incluidos en `.gitignore` para evitar subir claves por accidente.

---

## 3. Ejecutar en modo simulación (`DRY_RUN=true`)

Puedes probar el cálculo real con los filtros (`LOT_SIZE`, `PRICE_FILTER`, `MIN_NOTIONAL`) y precio en vivo sin enviar ninguna orden:

### Opción A — CLI interactivo
```bash
npm start
```
1. Elige la opción `1) Ejecutar nueva operacion (LIMIT BUY + OCO)`.
2. Ingresa por ejemplo:
   - Par: `BTCUSDT`
   - Monto USDT: `15`
   - `% Take Profit`: `2.5`
   - `% Stop Loss activador`: `1.2`
   - `% Stop Loss limite`: `1.4`
   - `% offset LIMIT BUY`: `0.05`
3. Verás el plan completo con precio, cantidad redondeada hacia abajo, `TP`, `SL` y PnL estimado.

### Opción B — Prueba rápida desde terminal
```bash
npm run test:dry
```

---

## 4. Verificar la bitácora (`bitacora.csv`)

Cada simulación, orden enviada, ejecución reportada por WebSocket o error se registra en `bitacora.csv` con las columnas:

```csv
fecha,par,order_id,tipo,lado,precio,cantidad,total_usdt,comision,activo_comision,estado,pnl_estimado,nota
```

Puedes consultarla desde el menú del CLI (opción `2`) o abriendo `bitacora.csv` directamente en Excel, VS Code o terminal.

---

## 5. Pasar a ejecución real en Testnet

1. En `config.env`, cambia únicamente:
   ```env
   DRY_RUN=false
   USE_TESTNET=true
   ```
2. Inicia el CLI (`npm start`).
3. Opcionalmente, activa la opción `4` para iniciar el **User Data Stream** en tiempo real y recibir cada `executionReport`.
4. Ejecuta una orden pequeña (ej. `15 USDT`) y confirma escribiendo `SI`.
5. Verifica que la compra `LIMIT` pase a `FILLED` y que el bot coloque automáticamente la orden **OCO** (`LIMIT_MAKER` + `STOP_LOSS_LIMIT`) usando el endpoint oficial `/api/v3/orderList/oco`.

---

## 6. Reglas de seguridad implementadas

- **`DRY_RUN=true` y `USE_TESTNET=true` por defecto.**
- **Monto mínimo seguro:** bloquea cualquier operación por debajo de `max(MIN_SAFETY_USDT, MIN_NOTIONAL * (1 + NOTIONAL_SAFETY_MARGIN))` (mínimo `$6 USDT`).
- **Redondeo hacia abajo seguro:** `floorToStep` usa aritmética entera escalada para evitar rechazos `-1013` / `-1111` y saldos atrapados bajo el mínimo.
- **Descuento de comisiones en activo base:** si la comisión de compra se cobra en el activo base (ej. BTC), se descuenta antes de enviar la OCO para evitar rechazos por saldo insuficiente.
- **Sincronización de reloj y firma HMAC-SHA256:** sincroniza con `/api/v3/time` y reintenta automáticamente ante desfase `-1021`.
- **Timeout y cancelación segura:** si la compra `LIMIT` no se llena en `ORDER_FILL_TIMEOUT_SEC`, intenta cancelarla de forma segura y registra el estado real.
- **User Data Stream dual:** utiliza por defecto el método moderno de Binance Spot (`userDataStream.subscribe.signature` por WebSocket API v3) con fallback automático a `listenKey` + renovación periódica (`keep-alive`) y reconexión con backoff exponencial.

---

## Checklist antes de usar en Producción (`USE_TESTNET=false`)

- [ ] Haber probado el flujo completo en **Testnet** (`DRY_RUN=false`, `USE_TESTNET=true`).
- [ ] Haber confirmado que la orden OCO se crea correctamente y se refleja en tu cuenta Testnet.
- [ ] Crear una API Key de producción con **solo Spot Trading habilitado** (sin retiros).
- [ ] Restringir la API Key por **IP**.
- [ ] Empezar con montos mínimos (ej. `$10–$15 USDT`) y revisar `bitacora.csv`.
