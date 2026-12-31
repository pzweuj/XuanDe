FROM node:24-alpine AS runtime-node
RUN apk add --no-cache binutils \
    && strip --strip-unneeded -o /node /usr/local/bin/node \
    && /node -e "require('node:sqlite')"

FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund
COPY apps ./apps
COPY scripts ./scripts
RUN npm run build

FROM alpine:3.24
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000 \
    NODE_OPTIONS="--max-old-space-size=384 --dns-result-order=ipv4first"
COPY --from=runtime-node /node /usr/local/bin/node
RUN addgroup -g 1000 node \
    && adduser -u 1000 -G node -s /bin/sh -D node \
    && apk add --no-cache libstdc++ libgcc python3 \
    && find /usr/lib/python3* -type d -name __pycache__ -exec rm -rf {} + \
    && rm -rf \
        /usr/lib/python3*/ensurepip \
        /usr/lib/python3*/pydoc_data \
        /usr/lib/python3*/tkinter \
        /usr/lib/python3*/idlelib \
        /usr/lib/python3*/turtledemo \
        /usr/lib/python3*/unittest \
        /usr/lib/python3*/test \
    && mkdir -p /data \
    && chown node:node /data
WORKDIR /app
COPY --from=build /app/dist/server/main.js ./dist/server/main.js
COPY --from=build /app/dist/web ./dist/web
COPY --from=build /app/dist/THIRD_PARTY_LICENSES.txt ./dist/THIRD_PARTY_LICENSES.txt
COPY --chmod=644 package.json LICENSE ./
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1
CMD ["node","dist/server/main.js"]
