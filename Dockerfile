FROM node:20-alpine

LABEL description="Bot Asistente de Ejecucion Manual para Binance Spot"

# Trabajar como usuario no-root por seguridad
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY index.js server.js ./
COPY src/ ./src/
COPY public/ ./public/
COPY scripts/ ./scripts/

RUN mkdir -p /app/data && chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV UI_PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/auth/info > /dev/null || exit 1

CMD ["node", "server.js"]
