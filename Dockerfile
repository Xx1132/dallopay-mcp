FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit
COPY src ./src
RUN npm run compile && npm prune --omit=dev --ignore-scripts --no-audit

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 LEDGER_PATH=/data/ledger.sqlite
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY --chmod=755 container-entry.sh /usr/local/bin/dallopay-start
RUN command -v setpriv && command -v mountpoint && mkdir -p /data && chown node:node /data
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/dallopay-start"]
CMD ["node","dist/http.js"]
