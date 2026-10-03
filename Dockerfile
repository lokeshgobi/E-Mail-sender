FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
ENV NODE_ENV=production
# Point this at a mounted persistent volume so admin-added viewers and the
# compose password survive restarts and redeploys.
ENV DATA_DIR=/data
EXPOSE 3000
CMD ["node", "server.js"]
