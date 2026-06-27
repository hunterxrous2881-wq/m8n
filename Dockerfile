# ---- Build stage ----
FROM node:22-slim AS builder
WORKDIR /build

COPY package.json tsconfig.json index.ts ./
RUN npm install --legacy-peer-deps
RUN npx tsc

# ---- Runtime stage ----
FROM node:22-slim
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --legacy-peer-deps

COPY --from=builder /build/dist ./dist

CMD ["node", "dist/index.js"]
