# API image. The relay is the same image with a different command, so the two
# processes can be restarted independently (H-4):
#   node dist/relay.js
# Migrations are not applied here. The operator runs, against DATABASE_URL:
#   node scripts/db-migrate.mjs up

FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY scripts/db-migrate.mjs ./scripts/db-migrate.mjs
COPY db ./db
USER node
EXPOSE 8080
CMD ["node", "dist/server.js"]
