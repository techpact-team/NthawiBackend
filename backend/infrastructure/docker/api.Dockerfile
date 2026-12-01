FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.28.2
WORKDIR /srv
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backend/package.json backend/package.json
COPY backend/prisma/schema.prisma backend/prisma/schema.prisma
RUN pnpm install --filter @nthawi/api --frozen-lockfile
WORKDIR /srv/backend
COPY backend/prisma/migrations ./prisma/migrations
COPY backend/scripts ./scripts
COPY backend/src ./src
COPY backend/tsconfig*.json ./
RUN pnpm build
USER node
CMD ["node", "dist/main.js"]
