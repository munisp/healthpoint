FROM node:22-slim AS build

WORKDIR /app

RUN npm install -g pnpm@10.34.5

COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm run build && pnpm prune --prod

FROM node:22-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends stunnel4 ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system healthpoint \
    && useradd --system --gid healthpoint --home-dir /app --shell /usr/sbin/nologin healthpoint

COPY --from=build --chown=healthpoint:healthpoint /app/package.json ./package.json
COPY --from=build --chown=healthpoint:healthpoint /app/node_modules ./node_modules
COPY --from=build --chown=healthpoint:healthpoint /app/dist ./dist
COPY --from=build --chown=healthpoint:healthpoint /app/infra ./infra

# Wave p30 R-5: the portal RPA driver needs playwright + a chromium binary at runtime.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN node node_modules/playwright/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* && chmod -R a+rX /ms-playwright

USER healthpoint
EXPOSE 3000
CMD ["node", "dist/index.js"]
