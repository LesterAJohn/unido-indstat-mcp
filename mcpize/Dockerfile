FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY src ./src
COPY README.md ./

ENV NODE_ENV=production

CMD ["node", "src/index.js"]
