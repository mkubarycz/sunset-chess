FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
RUN npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ARG SOURCE_REVISION=development
ENV SOURCE_REVISION=$SOURCE_REVISION
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4175
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
COPY --from=build /app/public/page-shell.css /app/public/page-shell.js ./public/
COPY --from=build /app/package.json ./package.json
USER node
EXPOSE 4175
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4175/health >/dev/null || exit 1
CMD ["node", "dist-server/index.js"]
