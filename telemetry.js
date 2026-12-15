const fs = require("fs");
const os = require("os");
const { APP_NAME, SERVER_START_MS, MAX_HISTORY_POINTS } = require("./config");

const telemetryHistory = [];
let lastCpuSample = getCpuTotals();

function getCpuTotals() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.idle +
      cpu.times.irq;
  }
  return { idle, total, cores: cpus.length || 1 };
}

function getCgroupMemoryLimitBytes() {
  const candidates = [
    "/sys/fs/cgroup/memory.max",
    "/sys/fs/cgroup/memory/memory.limit_in_bytes",
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, "utf8").trim();
        if (raw && raw !== "max") {
          const val = Number(raw);
          if (Number.isFinite(val) && val > 0 && val < 1024 ** 5) {
            return val;
          }
        }
      }
    } catch {
      // ignore cgroup read error
    }
  }
  return Math.min(os.totalmem(), 512 * 1024 * 1024);
}

function computeSystemMetrics(botsStore, lastCleanMs) {
  const currentCpu = getCpuTotals();
  const idleDelta = Math.max(0, currentCpu.idle - lastCpuSample.idle);
  const totalDelta = Math.max(1, currentCpu.total - lastCpuSample.total);
  const cpuPercent = Number(
    Math.min(100, Math.max(0, ((totalDelta - idleDelta) / totalDelta) * 100)).toFixed(1)
  );
  lastCpuSample = currentCpu;

  const memUsage = process.memoryUsage();
  const rssBytes = memUsage.rss || 0;
  const heapUsedBytes = memUsage.heapUsed || 0;
  const limitBytes = getCgroupMemoryLimitBytes();

  let totalUsedBytes = rssBytes;
  if (process.platform === "linux" && botsStore) {
    let childrenRss = 0;
    for (const bot of botsStore.values()) {
      if (bot.pid && bot.status === "Running") {
        try {
          const statusTxt = fs.readFileSync(`/proc/${bot.pid}/status`, "utf8");
          const m = statusTxt.match(/VmRSS:\s+(\d+)\s+kB/i);
          if (m) childrenRss += Number(m[1]) * 1024;
        } catch {
          // child process exited
        }
      }
    }
    totalUsedBytes = Math.max(rssBytes, rssBytes + childrenRss);
  }

  const ramMb = Number((totalUsedBytes / (1024 * 1024)).toFixed(1));
  const ramLimitMb = Number((limitBytes / (1024 * 1024)).toFixed(1));
  const ramPercent = Number(
    Math.min(100, Math.max(0, (totalUsedBytes / limitBytes) * 100)).toFixed(1)
  );

  const load1m = Number(((os.loadavg && os.loadavg()[0]) || 0).toFixed(2));
  const processUptimeSec = Math.floor(process.uptime());
  const activeBotsCount = botsStore
    ? Array.from(botsStore.values()).filter((b) => b.status === "Running").length
    : 0;
  const totalBotsCount = botsStore ? botsStore.size : 0;

  const now = new Date();
  const point = {
    ts: now.toISOString(),
    label: now.toTimeString().slice(0, 8),
    cpuPercent,
    ramMb,
    ramLimitMb,
    ramPercent,
    rssMb: Number((rssBytes / (1024 * 1024)).toFixed(1)),
    heapUsedMb: Number((heapUsedBytes / (1024 * 1024)).toFixed(1)),
    cores: currentCpu.cores,
    load1m,
  };

  telemetryHistory.push(point);
  if (telemetryHistory.length > MAX_HISTORY_POINTS) {
    telemetryHistory.shift();
  }

  return {
    appName: APP_NAME,
    timestamp: point.ts,
    serverStartedAt: new Date(SERVER_START_MS).toISOString(),
    serverStartedAtMs: SERVER_START_MS,
    processUptimeSec,
    uptimeSec: processUptimeSec,
    cpuPercent,
    cores: currentCpu.cores,
    load1m,
    ramMb,
    ramLimitMb,
    ramPercent,
    rssMb: point.rssMb,
    heapUsedMb: point.heapUsedMb,
    activeBotsCount,
    totalBotsCount,
    cpu: {
      percent: cpuPercent,
      cores: currentCpu.cores,
      load1m,
    },
    memory: {
      percent: ramPercent,
      usedMb: ramMb,
      allocatedMb: ramMb,
      limitMb: ramLimitMb,
      totalMb: ramLimitMb,
      rssMb: point.rssMb,
      heapUsedMb: point.heapUsedMb,
    },
    lastCleanupAt: new Date(lastCleanMs || Date.now()).toISOString(),
    history: telemetryHistory,
  };
}

function trimTelemetryHistory() {
  if (telemetryHistory.length > MAX_HISTORY_POINTS) {
    telemetryHistory.splice(0, telemetryHistory.length - MAX_HISTORY_POINTS);
  }
}

module.exports = {
  computeSystemMetrics,
  trimTelemetryHistory,
};
