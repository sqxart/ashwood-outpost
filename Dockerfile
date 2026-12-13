FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /data && chown -R node:node /app /data
COPY --chown=node:node server.mjs world.mjs ability.mjs trial.mjs model.mjs providers.mjs coding-agent.mjs settings.json CONTRACT.md ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node fixtures ./fixtures
COPY --chown=node:node scripts/backup-sqlite.mjs ./scripts/backup-sqlite.mjs
ENV NODE_ENV=production ASHWOOD_BIND=0.0.0.0 ASHWOOD_PORT=63941 ASHWOOD_DATA_DIR=/data
EXPOSE 63941
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 CMD ["node", "-e", "const p=process.env.ASHWOOD_PORT||63941;fetch('http://127.0.0.1:'+p+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.mjs"]
