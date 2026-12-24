FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=5000

WORKDIR /app

# Install only production dependencies from the lockfile first, so Docker can
# cache this layer until package.json or package-lock.json changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node src ./src
COPY --chown=node:node healthcheck.js ./healthcheck.js

USER node

EXPOSE 5000

CMD ["node", "src/server.js"]
