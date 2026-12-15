FROM node:24-slim

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=256" \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    APP_NAME="Clouskee Discord Bot Hosting" \
    PORT=8000

WORKDIR /app

# Install minimal system tools needed for Python & native modules
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js dependencies first (better layer caching)
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

# Install Python dependencies if requirements.txt exists
COPY requirements.txt ./
RUN pip3 install --no-cache-dir --break-system-packages -r requirements.txt

# Copy application & bot source files
COPY . .

# Create runtime directories for logs / temp bot data
RUN mkdir -p /app/logs /app/bots

EXPOSE 8000

CMD ["node", "server.js"]
