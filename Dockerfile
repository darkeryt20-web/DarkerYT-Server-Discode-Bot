FROM node:20-slim

WORKDIR /app

# Install Python 3 and pip for Python Discord bots
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Optional: Install Python dependencies if requirements.txt exists
COPY requirements.txt* ./
RUN if [ -f requirements.txt ]; then pip3 install --no-cache-dir --break-system-packages -r requirements.txt; fi

COPY . .

EXPOSE 8000

CMD ["node", "server.js"]
