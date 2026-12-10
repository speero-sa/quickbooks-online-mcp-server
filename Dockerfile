# QuickBooks Online MCP server served over HTTP (src/http-server.ts) for Cloudflare Containers.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npx tsc && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production PORT=8080 QUICKBOOKS_TOKEN_STORE_PATH=/data/qbo.env
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "dist/http-server.js"]
