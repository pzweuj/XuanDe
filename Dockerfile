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
        /usr/lib/python3*/venv \
        /usr/lib/python3*/xmlrpc \
        /usr/lib/python3*/wsgiref \
        /usr/lib/python3*/curses \
        /usr/lib/python3*/email \
        /usr/lib/python3*/http \
        /usr/lib/python3*/urllib \
        /usr/lib/python3*/asyncio \
        /usr/lib/python3*/multiprocessing \
        /usr/lib/python3*/sqlite3 \
        /usr/lib/python3*/dbm \
        /usr/lib/python3*/ctypes \
        /usr/lib/python3*/zoneinfo \
        /usr/lib/python3*/config-* \
        /usr/lib/python3*/pydoc.py \
        /usr/lib/python3*/doctest.py \
        /usr/lib/python3*/pdb.py \
        /usr/lib/python3*/turtle.py \
        /usr/lib/python3*/profile.py \
        /usr/lib/python3*/cProfile.py \
        /usr/lib/python3*/ftplib.py \
        /usr/lib/python3*/imaplib.py \
        /usr/lib/python3*/poplib.py \
        /usr/lib/python3*/smtplib.py \
        /usr/lib/python3*/nntplib.py \
        /usr/lib/python3*/socketserver.py \
    && find /usr/lib/python3* -type f \( -name '*.pyc' -o -name '*.pyo' \) -delete \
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
