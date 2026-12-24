# Recomendaciones de Operación y Seguridad — Bot Binance Spot

Guía práctica de buenas prácticas para operar de forma segura con este bot asistente.

1. **Paga comisiones con BNB en Producción** (si te conviene): baja la comisión Spot estándar de `0.1%` a `0.075%` por lado (`0.15%` ida y vuelta en vez de `0.20%`). Recuerda ajustar `ESTIMATED_FEE_PCT=0.075` en `config.env`.
2. **No operes con TPs demasiado cortos en bloques de `$15`:** con `0.20%` en comisiones, un TP de `0.5%` deja muy poco margen neto; busca relaciones `R:R` de al menos `1 : 1.5` o `1 : 2`.
3. **Usa `OFFSET` con criterio (Maker vs. Taker):** si pones `offset = 0`, tu compra puede ejecutarse como *taker*. Un pequeño margen (ej. `0.05%–0.1%`) ayuda a entrar mejor, aunque con riesgo de que no se llene antes del timeout.
4. **Configura un respaldo automático de `bitacora.csv`:** si operas en serio, copia `bitacora.csv` semanalmente (o usa el botón **Descargar CSV** en la pestaña Bitácora) para tu contabilidad y análisis.
5. **Revisa el `dust` (saldos mínimos residuales):** cuando compras y la comisión se descuenta del activo base, puede quedar un pequeño saldo que no alcanza el `MIN_NOTIONAL` ($5). Tener algo de BNB para comisiones reduce ese problema.
6. **Mantén una separación realista entre `SL activador` y `SL límite`:** en monedas volátiles o de baja liquidez, un margen demasiado apretado (`0.05%`) puede hacer que una vela rápida se salte tu orden límite de Stop Loss.
7. **Evita operar alrededor de noticias macro de alta volatilidad** (ej. tasas de la Fed, CPI): el deslizamiento (slippage) en un `STOP_LOSS_LIMIT` puede ser mayor al esperado.
8. **Rota tus API Keys de Producción cada cierto tiempo** (ej. cada 3–6 meses), mantenlas **solo con permiso Spot Trading**, **sin retiros** y **restringidas a tu IP**.
9. **Ten una checklist de "cierre de día":** antes de apagar la PC, revisa el Tracker y confirma que ninguna posición abierta esté marcada como **`SIN OCO`** (en ámbar).
10. **Haz pruebas periódicas de tu flujo de emergencia en Testnet:** prueba al menos una vez **SL a BE** y **Vender Emerg.** en Testnet para sentirte cómodo con cómo responden antes de necesitarlos con dinero real.

---

## 10 Recomendaciones Técnicas para Mejorar el Bot

1. **Migrar la bitácora de CSV a SQLite (`better-sqlite3` o `node:sqlite`)**
   - Manteniendo exportación a CSV, pero ganando consultas rápidas, integridad atómica y cero riesgo de líneas corruptas con eventos concurrentes del WebSocket.
2. **Módulo de "Historial real de operaciones cerradas" + Estadísticas**
   - Unir automáticamente cada `BUY` con su `SELL` ejecutado (TP o SL) usando `/api/v3/myTrades` para calcular **PnL real neto**, **Win Rate**, ganancia/pérdida promedio y **drawdown**.
3. **Detección automática de comisiones reales desde `/api/v3/account` o `tradeFee`**
   - Consultar la comisión real de tu cuenta por par (incluyendo descuento activo con BNB o nivel VIP) en vez de depender solo de `ESTIMATED_FEE_PCT`.
4. **WebSocket combinado (`!ticker@arr` o multi-stream) para el Tracker**
   - Actualizar tick a tick **todas** tus posiciones activas en tiempo real sin consumir peso de la API REST.
5. **Validación de `spread` y profundidad (Order Book) antes de comprar**
   - Mostrar el *bid/ask* actual y advertir si el *spread* está anormalmente abierto antes de lanzar la orden `LIMIT`.
6. **Trailing Stop manual/configurable (opcional) o alertas de precio**
   - Permitir fijar alertas simples (ej. Telegram/sonido si BTCUSDT cruza un nivel) sin romper la filosofía de no entrar automáticamente.
7. **Botón "Ajustar TP / SL" (editar OCO completa)**
   - Generalizar el botón `SL a BE` a un modal compacto para ajustar libremente TP y SL de una OCO activa desde el Tracker.
8. **Auto-reconexión y *Watchdog* del User Data Stream**
   - Mostrar en la barra superior la hora del último *heartbeat* del stream y reconectar proactivamente si pasan X minutos sin actividad.
9. **Pruebas automatizadas (`node:test`) para la lógica financiera**
   - Unit tests rápidos para `floorToStep`, `formatByStep`, `calcularMetricasNetas`, validación de `MIN_NOTIONAL`, topes diarios y comisiones en activo base.
10. **Arranque en 1 clic (`iniciar-bot.bat`) / despliegue seguro en Docker**
    - En local: script `.bat` para abrir el panel sin PowerShell; en servidor: Docker en DigitalOcean detrás de HTTPS + autenticación fuerte (scrypt + sesiones HttpOnly + 2FA TOTP + rate limit).
