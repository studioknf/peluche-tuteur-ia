FROM node:20-alpine

# Outils de compilation natifs requis pour better-sqlite3 + ffmpeg (encodage Opus temps réel ESP32-S3)
RUN apk add --no-cache python3 make g++ ffmpeg

WORKDIR /app

# Installation des dépendances de production uniquement
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# Copie du code applicatif
COPY src ./src
COPY public ./public

# Répertoire persistant pour la base SQLite (mode WAL)
RUN mkdir -p /app/data && chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV PORT=3000
ENV DB_PATH=/app/data/tuteur.db

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "src/server.js"]
