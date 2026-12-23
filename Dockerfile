# syntax=docker/dockerfile:1

FROM node:22-alpine AS runtime-files
WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY presets ./presets

FROM node:22-alpine
ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0
WORKDIR /app

COPY --from=runtime-files --chown=node:node /app /app

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

ENTRYPOINT ["node", "bin/cli.js"]
CMD ["serve"]
