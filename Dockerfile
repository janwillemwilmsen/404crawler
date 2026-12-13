# Plain Node image; only Chromium is installed (no Firefox/WebKit).
FROM node:24-bookworm-slim

# tini reaps zombie Chromium processes and forwards stop signals.
# procps provides `ps`, which Crawlee needs to measure memory (crawls fail without it).
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/app/data/crawler.db \
    CRAWLEE_STORAGE_DIR=/app/storage \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Install dependencies first for better layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Chromium only, using the Playwright version from package-lock.json.
# --only-shell installs just the headless build: the container has no screen,
# so "Show browser" is always forced to headless here.
# --with-deps installs the system libraries Chromium needs.
RUN npx playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/*

COPY . .

# The SQLite database lives here: mount a persistent volume on /app/data
RUN mkdir -p /app/data /app/storage
VOLUME ["/app/data"]

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/').then(r => process.exit(r.status < 500 ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "index.js"]
