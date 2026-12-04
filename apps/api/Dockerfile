# Build context: repository root.  docker build -f apps/api/Dockerfile .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages ./packages
COPY apps/api ./apps/api
RUN pnpm install --frozen-lockfile --filter @enzi/api... \
 && pnpm --filter "@enzi/api..." run build \
 && pnpm --filter @enzi/api deploy --prod /out

FROM node:22-alpine
ENV NODE_ENV=production
ARG APP_VERSION=0.0.0
ENV APP_VERSION=$APP_VERSION
WORKDIR /app
COPY --from=build /out ./
COPY db/migrations ./db/migrations
COPY tools/migrate.mjs ./tools/migrate.mjs
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
