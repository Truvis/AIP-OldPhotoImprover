# Fixer in a container: the built site (docs/) and its small server (server.mjs), nothing else to install.
#
#   docker compose up -d                                 the easy way, see compose.yaml
#   docker build -t fixer . && docker run --rm -p 127.0.0.1:8080:8080 fixer
#
# docs/ is committed; after changing src/, run `npm run build` before building the image.
FROM node:26-alpine

# npm is only needed to install packages, and this image has none: less inside, less to patch
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx

WORKDIR /app
COPY server.mjs fixer.config.json LICENSE THIRD_PARTY_NOTICES.md ./
COPY licenses ./licenses
COPY docs ./docs

ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
EXPOSE 8080
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -q --spider "http://127.0.0.1:$PORT/" || exit 1
CMD ["node", "server.mjs"]
