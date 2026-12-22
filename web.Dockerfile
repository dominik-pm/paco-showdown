# The game page as static files. Build from the repository root.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
COPY server ./server
COPY tests ./tests
ARG VITE_GAME_SERVER
ENV VITE_GAME_SERVER=$VITE_GAME_SERVER
RUN npm run build

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
