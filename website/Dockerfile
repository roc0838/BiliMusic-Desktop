FROM node:22-alpine
WORKDIR /site
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY server.mjs contributors.mjs policy.mjs validation.mjs feedback-admin.mjs feedback-submission.mjs feedback-tracking.mjs releases.mjs releases.json downloads.mjs plugin-stats.mjs apk-downloads.mjs updater.mjs updater.json ./
COPY public ./public
COPY music-lexicon-catalog.mjs music-lexicon-pg.mjs music-lexicon-characters.json ./
COPY data/music-lexicon ./data/music-lexicon
COPY scripts ./scripts
ENV HOST=0.0.0.0 PORT=3180
USER node
EXPOSE 3180
CMD ["node", "server.mjs"]
