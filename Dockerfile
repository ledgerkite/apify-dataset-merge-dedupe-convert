FROM apify/actor-node:22
COPY --chown=myuser:myuser package*.json ./
RUN npm install --omit=dev --omit=optional --no-audit --no-fund
COPY --chown=myuser:myuser . ./
CMD ["npm", "start", "--silent"]
