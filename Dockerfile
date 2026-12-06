FROM node:22-alpine AS builder
WORKDIR /app

# Build client
COPY client/package*.json ./client/
RUN cd client && npm ci
COPY client ./client
ARG VITE_WINDOWS_INSTALLER_URL
ENV VITE_WINDOWS_INSTALLER_URL=$VITE_WINDOWS_INSTALLER_URL
RUN cd client && npm run build

# Build server
COPY server/package*.json ./server/
RUN cd server && npm ci
COPY server ./server
RUN cd server && npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder --chown=node:node /app/server/package*.json ./server/
RUN cd server && npm ci --omit=dev && chown -R node:node /app/server/node_modules
COPY --from=builder --chown=node:node /app/server/dist ./server/dist
COPY --from=builder --chown=node:node /app/server/src/db/migrations ./server/dist/db/migrations
COPY --from=builder --chown=node:node /app/client/dist ./client/dist

USER node
EXPOSE 4000
CMD ["node", "server/dist/index.js"]
