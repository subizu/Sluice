# syntax=docker/dockerfile:1

# Sluice proxy image. The CLI is the entrypoint, so the container is used as:
#   docker run --rm -i sluice wrap -- <upstream-mcp-command> [args...]
#   docker run --rm -v sluice-data:/data sluice wrap --db /data/spills.db -- <command>
#
# No native modules are involved (SQLite comes from Node itself), so a plain Alpine
# Node image is enough.

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# test/ is compiled too: the mock noisy server ships in the image so the container
# can be verified end to end without any external dependency.
COPY test ./test
RUN npm run build

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
ENTRYPOINT ["node", "dist/src/adapters/cli.js"]
