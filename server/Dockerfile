# Paco Showdown game server. Build from the repository root:
#   docker build -f server/Dockerfile -t paco-showdown-server .
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY src ./src
USER node
EXPOSE 8788/tcp 50000/udp
CMD ["node", "server/main.ts"]
