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
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; else npm install --omit=dev --no-audit --no-fund; fi

# Install Python dependencies if requirements.txt exists
COPY requirements.txt* ./
RUN if [ -f requirements.txt ]; then pip3 install --no-cache-dir --break-system-packages -r requirements.txt; fi

# Copy application & modular bot hosting source files
COPY . .

# Create runtime directories for logs, isolated bot sandboxes & temp data
RUN mkdir -p /app/logs /app/bots /app/runtime_bots

EXPOSE 8000

CMD ["node", "server.js"]
