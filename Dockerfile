FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build /app/dist ./dist
COPY server ./server
COPY src/model.ts src/metrics.ts src/gitlab.ts src/recent.ts src/epics.ts src/search.ts src/concurrency.ts ./src/
USER node
EXPOSE 3000
CMD ["npm", "run", "server"]
