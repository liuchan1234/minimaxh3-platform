FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

# ffmpeg + ffprobe are required for drama assembly; single-shot jobs do not need them.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
COPY workflows ./workflows

# Railway mounts the volume root-owned; running as root keeps /data writable.
RUN mkdir -p /data
ENV PORT=3000 DATA_DIR=/data

EXPOSE 3000
CMD ["node", "src/server.js"]
