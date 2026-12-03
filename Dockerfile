FROM node:24.16.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/capture-contracts/package.json packages/capture-contracts/package.json
COPY packages/markdown-projection/package.json packages/markdown-projection/package.json
COPY packages/model-gateway/package.json packages/model-gateway/package.json
RUN npm ci --no-audit --no-fund
COPY . .
RUN node node_modules/typescript/bin/tsc -b packages/markdown-projection packages/capture-contracts packages/model-gateway apps/api \
    && npm run build -w @clew/web \
    && npm prune --omit=dev --no-audit --no-fund

FROM node:24.16.0-bookworm-slim
WORKDIR /app
ARG CLEW_RELEASE_SHA=development
ENV NODE_ENV=production CLEW_RELEASE_SHA=$CLEW_RELEASE_SHA CLEW_BIND_HOST=0.0.0.0 CLEW_PORT=43110 CLEW_WEBSITE_DATA_DIR=/data CLEW_DOCUMENT_PARSER=mineru-api
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/apps/api ./apps/api
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist
COPY --from=build --chown=node:node /app/scripts/website-backup.mjs ./scripts/website-backup.mjs
COPY --from=build --chown=node:node /app/scripts/website-backup-lib.mjs ./scripts/website-backup-lib.mjs
USER node
EXPOSE 43110
CMD ["node", "apps/api/dist/website-main.js"]
