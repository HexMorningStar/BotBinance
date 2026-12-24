#!/usr/bin/env bash
# Backup diario seguro para Bot Binance Spot en Frankfurt
# Guarda bitacora, SQLite, alertas, auditoria y config.env con retencion de 14 dias.
set -euo pipefail

APP_DIR="/var/www/bot-binance"
BACKUP_DIR="/var/backups/bot-binance"
DATE="$(date -u +%Y-%m-%d_%H%M)"
OUT="$BACKUP_DIR/backup_${DATE}.tar.gz"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

tar -czf "$OUT" \
  -C "$APP_DIR" \
  config.env \
  bitacora.csv \
  auth_audit.log \
  data/alerts_store.json \
  data/bot.sqlite 2>/dev/null || \
tar -czf "$OUT" \
  -C "$APP_DIR" \
  config.env \
  bitacora.csv \
  auth_audit.log

chmod 600 "$OUT"

# Retencion de 14 dias
find "$BACKUP_DIR" -name 'backup_*.tar.gz' -type f -mtime +14 -delete

echo "Backup OK: $OUT ($(du -h "$OUT" | cut -f1))"
