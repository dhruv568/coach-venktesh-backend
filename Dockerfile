FROM node:24-bookworm AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build

FROM build AS migration
USER node
CMD ["npm", "run", "db:migrate"]

FROM build AS dependencies
RUN npm prune --omit=dev

FROM node:24-bookworm AS runtime
WORKDIR /app
ENV NODE_ENV=production BIND_HOST=0.0.0.0 PORT=3000
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
