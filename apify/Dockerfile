FROM apify/actor-node:24-slim

COPY --chown=myuser:myuser package*.json ./
RUN npm ci --omit=dev --audit=false

COPY --chown=myuser:myuser . ./

CMD ["node", "src/index.js"]
