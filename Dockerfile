# The API, run by Node straight from its TypeScript: Node strips the types, and there is nothing to install.
FROM docker.io/library/node:24.22.3-alpine
ENV NODE_ENV=production
WORKDIR /api
COPY package.json ./
COPY src ./src
USER node
EXPOSE 8080
CMD ["node", "src/main.ts"]
