require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const http = require("http");
const { WebSocketServer } = require("ws");
const { spawn } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const { initializeApp } = require("firebase/app");
const {
  getFirestore,
  collection,
  doc,
  getDocs,
  setDoc,
  deleteDoc,
  serverTimestamp,
} = require("firebase/firestore");

// ============================================================================
// 1. CONFIGURATION & FIREBASE INIT
// ============================================================================
const PORT = Number(process.env.PORT || 8000);
const APP_NAME = process.env.APP_NAME || "Clouskee Discord Bot Hosting";
const CONTROL_API_KEY = (process.env.CONTROL_API_KEY || "").trim();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const BASE_DIR = __dirname;
const BOTS_ROOT = path.join(BASE_DIR, "runtime_bots");
const SERVER_START_MS = Date.now();
const MAX_LOG_LINES = 250;
const MAX_HISTORY_POINTS = 45;

const firebaseConfig = {
  apiKey: process.env.FIREBASE_API_KEY || "AIzaSyB_BmiErFx8RHEZMElDS4S350tzliNzxXg",
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || "clouskee.firebaseapp.com",
  projectId: process.env.FIREBASE_PROJECT_ID || "clouskee",
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || "clouskee.firebasestorage.app",
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || "1018919974057",
  appId:
    process.env.FIREBASE_APP_ID ||
    "1:1018919974057:web:0259c9f7bc472ca1c765b8",
  measurementId: process.env.FIREBASE_MEASUREMENT_ID || "G-MLG7NZQ0XP",
};

const fbApp = initializeApp(firebaseConfig);
const db = getFirestore(fbApp);

// Only persistent bot configs/code/env are stored in Firestore
const COL_BOTS = "clouskee_bots";

// ============================================================================
// 2. IN-MEMORY PROCESS & LIVE TELEMETRY STATE
// ============================================================================
const botsStore = new Map();
const telemetryHistory = []; // In-memory ring buffer streamed live to WebSocket/API
let lastCpuSample = getCpuTotals();
let lastCleanMs = Date.now();

// ============================================================================
// 3. EXPRESS & WEBSOCKET SETUP
// ============================================================================
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

app.set("trust proxy", 1);
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || ALLOWED_ORIGINS.includes("*") || ALLOWED_ORIGINS.includes(origin)) {
        return cb(null, true);
      }
      return cb(new Error("CORS origin not allowed"));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "2mb" }));
app.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

function authGuard(req, res, next) {
  if (!CONTROL_API_KEY) return next();
  const headerKey =
    req.headers["x-api-key"] ||
    (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  if (headerKey !== CONTROL_API_KEY) {
    return res.status(401).json({ ok: false, error: "Unauthorized: invalid API key" });
  }
  return next();
}

function broadcastEvent(type, payload) {
  if (wss.clients.size === 0) return;
  const msg = JSON.stringify({ type, ts: new Date().toISOString(), payload });
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      try {
        client.send(msg);
      } catch {
        // ignore broken socket
      }
    }
  }
}

// ============================================================================
// 4. LIVE SYSTEM / CPU / RAM / UPTIME HELPERS (STREAMED DIRECTLY TO WEB)
// ============================================================================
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
      // ignore
    }
  }
  return Math.min(os.totalmem(), 512 * 1024 * 1024);
}

function computeSystemMetrics() {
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
  if (process.platform === "linux") {
    let childrenRss = 0;
    for (const bot of botsStore.values()) {
      if (bot.pid && bot.status === "Running") {
        try {
          const statusTxt = fs.readFileSync(`/proc/${bot.pid}/status`, "utf8");
          const m = statusTxt.match(/VmRSS:\s+(\d+)\s+kB/i);
          if (m) childrenRss += Number(m[1]) * 1024;
        } catch {
          // process exited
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
  const now = new Date();
  const label = now.toTimeString().slice(0, 8);

  const activeBotsCount = Array.from(botsStore.values()).filter(
    (b) => b.status === "Running"
  ).length;

  const point = {
    ts: now.toISOString(),
    label,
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
    activeBotsCount,
    totalBotsCount: botsStore.size,
    cpu: {
      percent: cpuPercent,
      cores: currentCpu.cores,
      load1m,
    },
    memory: {
      percent: ramPercent,
      usedMb: ramMb,
      limitMb: ramLimitMb,
      rssMb: point.rssMb,
      heapUsedMb: point.heapUsedMb,
    },
    lastCleanupAt: new Date(lastCleanMs).toISOString(),
    history: telemetryHistory,
  };
}

// ============================================================================
// 5. BOT HELPERS, LOGGING & UPTIME CALCULATION
// ============================================================================
function generateBotId() {
  return `bot_${crypto.randomBytes(4).toString("hex")}`;
}

function getBotDir(botId) {
  return path.join(BOTS_ROOT, botId);
}

function getDefaultEntryFile(runtime) {
  return runtime === "python" ? "main.py" : "index.js";
}

function getCurrentRunningMs(bot, nowMs = Date.now()) {
  if (bot.status === "Running" && bot.startedAtMs) {
    return Math.max(0, nowMs - bot.startedAtMs);
  }
  return 0;
}

function getEffectiveUptimeMs(bot, nowMs = Date.now()) {
  return (bot.totalRunningMs || 0) + getCurrentRunningMs(bot, nowMs);
}

function getUptimePercent30d(bot, nowMs = Date.now()) {
  const windowMs = 30 * 24 * 60 * 60 * 1000;
  const effectiveMs = getEffectiveUptimeMs(bot, nowMs);
  const pct = Math.min(100, Math.max(0, (effectiveMs / windowMs) * 100));
  return Number(pct.toFixed(2));
}

function appendBotLog(bot, level, rawLine) {
  const cleanLine = String(rawLine || "").replace(/\r?\n$/, "");
  if (!cleanLine.trim()) return;

  const upper = cleanLine.toUpperCase();
  let finalLevel = level;
  if (
    finalLevel === "error" ||
    upper.includes("ERROR") ||
    upper.includes("TRACEBACK") ||
    upper.includes("UNHANDLED") ||
    upper.includes("EXCEPTION")
  ) {
    finalLevel = "error";
    bot.errorsCount = (bot.errorsCount || 0) + 1;
  } else if (finalLevel === "warn" || upper.includes("WARN")) {
    finalLevel = "warn";
    bot.warningsCount = (bot.warningsCount || 0) + 1;
  } else {
    finalLevel = "info";
  }

  const entry = {
    ts: new Date().toISOString(),
    level: finalLevel,
    line: cleanLine.slice(0, 1000),
  };

  bot.logs.push(entry);
  if (bot.logs.length > MAX_LOG_LINES) {
    bot.logs.splice(0, bot.logs.length - MAX_LOG_LINES);
  }

  bot.updatedAtMs = Date.now();

  broadcastEvent("bot_log", {
    botId: bot.id,
    log: entry,
    errorsCount: bot.errorsCount,
    warningsCount: bot.warningsCount,
  });
}

function formatEnvFile(envObj = {}) {
  const lines = [];
  for (const [k, v] of Object.entries(envObj || {})) {
    const key = String(k || "").trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const val = String(v ?? "").replace(/\r?\n/g, "");
    const escaped =
      val.includes(" ") || val.includes("#") || val.includes('"')
        ? `"${val.replace(/"/g, '\\"')}"`
        : val;
    lines.push(`${key}=${escaped}`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

async function writeBotFilesToDisk(bot) {
  const dir = getBotDir(bot.id);
  await fsp.mkdir(dir, { recursive: true });
  const entry = bot.entryFile || getDefaultEntryFile(bot.runtime);
  await fsp.writeFile(path.join(dir, entry), bot.code || "", "utf8");
  await fsp.writeFile(path.join(dir, ".env"), formatEnvFile(bot.env), "utf8");
}

function serializeBot(bot, includeSensitiveEnv = false) {
  const nowMs = Date.now();
  const envObj = bot.env && typeof bot.env === "object" ? bot.env : {};
  const envKeys = Object.keys(envObj);

  const safeEnv = {};
  for (const k of envKeys) {
    safeEnv[k] = includeSensitiveEnv ? envObj[k] : "••••••••";
  }

  return {
    id: bot.id,
    ownerUid: bot.ownerUid || null,
    name: bot.name,
    runtime: bot.runtime,
    entryFile: bot.entryFile,
    status: bot.status,
    pid: bot.status === "Running" ? bot.pid : null,
    restarts: bot.restarts || 0,
    errorsCount: bot.errorsCount || 0,
    warningsCount: bot.warningsCount || 0,
    envKeysCount: envKeys.length,
    envKeys,
    env: safeEnv,
    code: bot.code || "",
    uptimeMs: getEffectiveUptimeMs(bot, nowMs),
    uptimePercent30d: getUptimePercent30d(bot, nowMs),
    startedAt: bot.startedAtMs ? new Date(bot.startedAtMs).toISOString() : null,
    updatedAt: new Date(bot.updatedAtMs || nowMs).toISOString(),
    logs: bot.logs.slice(-150),
  };
}

// ============================================================================
// 6. BOT PROCESS LIFECYCLE (ISOLATED PER BOT)
// ============================================================================
async function startBotProcess(bot, { isRestart = false } = {}) {
  if (bot.child && !bot.child.killed) {
    return bot;
  }

  try {
    await writeBotFilesToDisk(bot);
    const dir = getBotDir(bot.id);
    const entry = bot.entryFile || getDefaultEntryFile(bot.runtime);
    const cmd = bot.runtime === "python" ? "python3" : "node";
    const args = bot.runtime === "python" ? ["-u", entry] : [entry];

    const childEnv = {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: dir,
      PYTHONUNBUFFERED: "1",
      NODE_ENV: "production",
      ...(bot.runtime === "node" ? { NODE_OPTIONS: "--max-old-space-size=128" } : {}),
      ...(bot.env && typeof bot.env === "object" ? bot.env : {}),
      BOT_ID: bot.id,
      BOT_NAME: bot.name,
    };

    bot.manualStop = false;
    const child = spawn(cmd, args, {
      cwd: dir,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });

    bot.child = child;
    bot.pid = child.pid || null;
    bot.status = "Running";
    bot.startedAtMs = Date.now();
    bot.updatedAtMs = Date.now();
    if (isRestart) {
      bot.restarts = (bot.restarts || 0) + 1;
    }

    appendBotLog(
      bot,
      "info",
      `[${APP_NAME}] Started ${bot.name} (${bot.id}) using ${cmd} ${entry} [PID ${bot.pid}]`
    );

    let stdoutBuf = "";
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const parts = stdoutBuf.split(/\r?\n/);
      stdoutBuf = parts.pop() || "";
      for (const line of parts) appendBotLog(bot, "info", line);
    });

    let stderrBuf = "";
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const parts = stderrBuf.split(/\r?\n/);
      stderrBuf = parts.pop() || "";
      for (const line of parts) appendBotLog(bot, "error", line);
    });

    child.on("error", (err) => {
      appendBotLog(bot, "error", `Process spawn/runtime error: ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (stdoutBuf.trim()) appendBotLog(bot, "info", stdoutBuf);
      if (stderrBuf.trim()) appendBotLog(bot, "error", stderrBuf);

      const nowMs = Date.now();
      bot.totalRunningMs = (bot.totalRunningMs || 0) + getCurrentRunningMs(bot, nowMs);
      bot.startedAtMs = null;
      bot.pid = null;
      bot.child = null;
      bot.updatedAtMs = nowMs;

      if (bot.manualStop) {
        bot.status = "Stopped";
        appendBotLog(bot, "info", `Bot stopped cleanly (signal=${signal || "none"}, code=${code ?? 0}).`);
      } else {
        bot.status = "Crashed";
        bot.restarts = (bot.restarts || 0) + 1;
        appendBotLog(
          bot,
          "error",
          `Bot process exited unexpectedly (code=${code ?? "null"}, signal=${signal || "none"}).`
        );
      }

      syncBotToFirebase(bot).catch(() => {});
      broadcastEvent("bot_status", { bot: serializeBot(bot) });
    });

    await syncBotToFirebase(bot);
    broadcastEvent("bot_status", { bot: serializeBot(bot) });
    return bot;
  } catch (err) {
    bot.status = "Crashed";
    bot.pid = null;
    bot.child = null;
    appendBotLog(bot, "error", `Failed to start bot: ${err.message}`);
    await syncBotToFirebase(bot).catch(() => {});
    broadcastEvent("bot_status", { bot: serializeBot(bot) });
    return bot;
  }
}

async function stopBotProcess(bot, targetStatus = "Stopped") {
  bot.manualStop = true;
  const nowMs = Date.now();
  bot.totalRunningMs = (bot.totalRunningMs || 0) + getCurrentRunningMs(bot, nowMs);
  bot.startedAtMs = null;

  const child = bot.child;
  if (child && !child.killed) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, 3500);

      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });

      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        done();
      }
    });
  }

  bot.child = null;
  bot.pid = null;
  bot.status = targetStatus;
  bot.updatedAtMs = Date.now();
  await syncBotToFirebase(bot);
  broadcastEvent("bot_status", { bot: serializeBot(bot) });
}

// ============================================================================
// 7. FIREBASE BOT PERSISTENCE & RAM/DISK CLEANUP
// ============================================================================
async function syncBotToFirebase(bot) {
  const now = Date.now();
  const payload = {
    id: bot.id,
    ownerUid: bot.ownerUid || null,
    name: bot.name,
    runtime: bot.runtime,
    entryFile: bot.entryFile,
    code: bot.code || "",
    env: bot.env && typeof bot.env === "object" ? bot.env : {},
    lastKnownStatus: bot.status,
    restarts: bot.restarts || 0,
    errorsCount: bot.errorsCount || 0,
    warningsCount: bot.warningsCount || 0,
    totalRunningMs: getEffectiveUptimeMs(bot, now),
    uptimePercent30d: getUptimePercent30d(bot, now),
    updatedAtMs: now,
    updatedAt: serverTimestamp(),
  };

  await setDoc(doc(db, COL_BOTS, bot.id), payload, { merge: true });
}

async function loadBotsFromFirebase() {
  await fsp.mkdir(BOTS_ROOT, { recursive: true });
  const snap = await getDocs(collection(db, COL_BOTS));
  for (const d of snap.docs) {
    const data = d.data() || {};
    const id = data.id || d.id;
    const runtime = data.runtime === "node" ? "node" : "python";
    const bot = {
      id,
      ownerUid: data.ownerUid || null,
      name: data.name || id,
      runtime,
      entryFile: data.entryFile || getDefaultEntryFile(runtime),
      code: typeof data.code === "string" ? data.code : "",
      env: data.env && typeof data.env === "object" ? data.env : {},
      status: data.lastKnownStatus === "Crashed" ? "Crashed" : "Stopped",
      pid: null,
      restarts: Number(data.restarts || 0),
      errorsCount: Number(data.errorsCount || 0),
      warningsCount: Number(data.warningsCount || 0),
      startedAtMs: null,
      totalRunningMs: Number(data.totalRunningMs || 0),
      updatedAtMs: Number(data.updatedAtMs || Date.now()),
      logs: [],
      child: null,
      manualStop: true,
    };
    botsStore.set(id, bot);
    await writeBotFilesToDisk(bot).catch(() => {});
  }
}

async function removeDirContentsExcept(dirPath, keepNames = new Set()) {
  try {
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (keepNames.has(entry.name)) continue;
      const full = path.join(dirPath, entry.name);
      if (
        entry.name === "__pycache__" ||
        entry.name === ".pytest_cache" ||
        entry.name.endsWith(".tmp") ||
        entry.name.endsWith(".log")
      ) {
        await fsp.rm(full, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    // ignore
  }
}

async function runPeriodicCleanup() {
  lastCleanMs = Date.now();
  for (const bot of botsStore.values()) {
    if (bot.logs.length > MAX_LOG_LINES) {
      bot.logs.splice(0, bot.logs.length - MAX_LOG_LINES);
    }
    const dir = getBotDir(bot.id);
    const keep = new Set([bot.entryFile || getDefaultEntryFile(bot.runtime), ".env"]);
    await removeDirContentsExcept(dir, keep);
  }
  if (telemetryHistory.length > MAX_HISTORY_POINTS) {
    telemetryHistory.splice(0, telemetryHistory.length - MAX_HISTORY_POINTS);
  }
  if (typeof global.gc === "function") {
    try {
      global.gc();
    } catch {
      // ignore
    }
  }
}

// ============================================================================
// 8. REST API ROUTES (VERCEL FRONTEND <-> KOYEB BACKEND)
// ============================================================================
app.get("/health", (req, res) => {
  const runningBots = Array.from(botsStore.values()).filter((b) => b.status === "Running").length;
  res.json({
    ok: true,
    service: APP_NAME,
    status: "online",
    runtimes: ["python", "node"],
    totalBots: botsStore.size,
    runningBots,
    uptimeSec: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/overview", authGuard, (req, res) => {
  const metrics = computeSystemMetrics();
  const ownerUid = req.query.ownerUid ? String(req.query.ownerUid) : null;
  const allBots = Array.from(botsStore.values());
  const filteredBots = ownerUid
    ? allBots.filter((b) => b.ownerUid === ownerUid)
    : allBots;

  const bots = filteredBots.map((b) => serializeBot(b, false));
  const summary = {
    total: bots.length,
    running: bots.filter((b) => b.status === "Running").length,
    stopped: bots.filter((b) => b.status === "Stopped").length,
    crashed: bots.filter((b) => b.status === "Crashed").length,
    pythonCount: bots.filter((b) => b.runtime === "python").length,
    nodeCount: bots.filter((b) => b.runtime === "node").length,
    totalErrors: bots.reduce((acc, b) => acc + (b.errorsCount || 0), 0),
    totalWarnings: bots.reduce((acc, b) => acc + (b.warningsCount || 0), 0),
  };

  res.json({ ok: true, summary, system: metrics, bots });
});

app.get("/api/system/metrics", authGuard, (req, res) => {
  const metrics = computeSystemMetrics();
  res.json({ ok: true, system: metrics });
});

app.post("/api/system/cleanup", authGuard, async (req, res) => {
  await runPeriodicCleanup();
  const metrics = computeSystemMetrics();
  res.json({ ok: true, message: "Cleanup completed", system: metrics });
});

app.get("/api/bots", authGuard, (req, res) => {
  const ownerUid = req.query.ownerUid ? String(req.query.ownerUid) : null;
  const allBots = Array.from(botsStore.values());
  const bots = (ownerUid ? allBots.filter((b) => b.ownerUid === ownerUid) : allBots).map((b) =>
    serializeBot(b, false)
  );
  res.json({ ok: true, bots });
});

app.get("/api/bots/:botId", authGuard, (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
  const revealEnv = req.query.revealEnv === "true";
  res.json({ ok: true, bot: serializeBot(bot, revealEnv) });
});

// Create a new bot (entryFile auto-assigned by runtime)
app.post("/api/bots", authGuard, async (req, res) => {
  try {
    const { name, runtime, code, env, autoStart, ownerUid } = req.body || {};
    const cleanName = String(name || "").trim();
    if (!cleanName) {
      return res.status(400).json({ ok: false, error: "Bot name is required" });
    }

    const rt = String(runtime || "python").toLowerCase() === "node" ? "node" : "python";
    const id = generateBotId();
    const bot = {
      id,
      ownerUid: ownerUid ? String(ownerUid) : null,
      name: cleanName,
      runtime: rt,
      entryFile: getDefaultEntryFile(rt),
      code: typeof code === "string" ? code : "",
      env: env && typeof env === "object" && !Array.isArray(env) ? env : {},
      status: "Stopped",
      pid: null,
      restarts: 0,
      errorsCount: 0,
      warningsCount: 0,
      startedAtMs: null,
      totalRunningMs: 0,
      updatedAtMs: Date.now(),
      logs: [],
      child: null,
      manualStop: true,
    };

    appendBotLog(bot, "info", `Created bot "${bot.name}" (${bot.id}) [${bot.runtime}]`);
    botsStore.set(bot.id, bot);
    await writeBotFilesToDisk(bot);
    await syncBotToFirebase(bot);

    if (autoStart) {
      await startBotProcess(bot, { isRestart: false });
    } else {
      broadcastEvent("bot_created", { bot: serializeBot(bot) });
    }

    return res.status(201).json({ ok: true, bot: serializeBot(bot, true) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Edit bot code / name / runtime / env
app.put("/api/bots/:botId", authGuard, async (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });

  try {
    const { name, runtime, code, env, restartIfRunning } = req.body || {};
    if (typeof name === "string" && name.trim()) bot.name = name.trim();
    if (runtime === "python" || runtime === "node") {
      bot.runtime = runtime;
      bot.entryFile = getDefaultEntryFile(runtime);
    }
    if (typeof code === "string") bot.code = code;

    if (env && typeof env === "object" && !Array.isArray(env)) {
      const nextEnv = {};
      for (const [k, v] of Object.entries(env)) {
        const key = String(k || "").trim();
        if (!key) continue;
        if (v === "••••••••" && Object.prototype.hasOwnProperty.call(bot.env, key)) {
          nextEnv[key] = bot.env[key];
        } else {
          nextEnv[key] = String(v ?? "");
        }
      }
      bot.env = nextEnv;
    }

    bot.updatedAtMs = Date.now();
    await writeBotFilesToDisk(bot);
    appendBotLog(bot, "info", "Bot configuration/code/env updated.");
    await syncBotToFirebase(bot);

    if (restartIfRunning && bot.status === "Running") {
      await stopBotProcess(bot, "Stopped");
      await startBotProcess(bot, { isRestart: true });
    } else {
      broadcastEvent("bot_updated", { bot: serializeBot(bot) });
    }

    return res.json({ ok: true, bot: serializeBot(bot, true) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/bots/:botId/start", authGuard, async (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
  await startBotProcess(bot, { isRestart: false });
  res.json({ ok: true, bot: serializeBot(bot) });
});

app.post("/api/bots/:botId/stop", authGuard, async (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
  await stopBotProcess(bot, "Stopped");
  res.json({ ok: true, bot: serializeBot(bot) });
});

app.post("/api/bots/:botId/restart", authGuard, async (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
  await stopBotProcess(bot, "Stopped");
  await startBotProcess(bot, { isRestart: true });
  res.json({ ok: true, bot: serializeBot(bot) });
});

app.post("/api/bots/:botId/redeploy", authGuard, async (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });

  const wasRunning = bot.status === "Running";
  await stopBotProcess(bot, "Stopped");
  await writeBotFilesToDisk(bot);
  appendBotLog(bot, "info", "Redeploying bot files...");

  if (wasRunning || req.body?.startAfter !== false) {
    await startBotProcess(bot, { isRestart: true });
  }
  res.json({ ok: true, bot: serializeBot(bot) });
});

app.delete("/api/bots/:botId", authGuard, async (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });

  await stopBotProcess(bot, "Stopped");
  botsStore.delete(bot.id);
  await fsp.rm(getBotDir(bot.id), { recursive: true, force: true }).catch(() => {});
  await deleteDoc(doc(db, COL_BOTS, bot.id)).catch(() => {});
  broadcastEvent("bot_deleted", { botId: bot.id });

  res.json({ ok: true, deletedId: bot.id });
});

app.get("/api/bots/:botId/logs", authGuard, (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
  const level = req.query.level;
  const logs =
    level && level !== "all"
      ? bot.logs.filter((l) => l.level === level)
      : bot.logs;
  res.json({
    ok: true,
    botId: bot.id,
    errorsCount: bot.errorsCount,
    warningsCount: bot.warningsCount,
    logs,
  });
});

app.post("/api/bots/:botId/logs/clear", authGuard, async (req, res) => {
  const bot = botsStore.get(req.params.botId);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
  bot.logs = [];
  bot.errorsCount = 0;
  bot.warningsCount = 0;
  await syncBotToFirebase(bot);
  broadcastEvent("bot_logs_cleared", { botId: bot.id });
  res.json({ ok: true, botId: bot.id });
});

// ============================================================================
// 9. PROCESS-LEVEL ERROR CONTAINMENT & LIVE WEBSOCKET STREAM
// ============================================================================
process.on("uncaughtException", (err) => {
  console.error("[Server uncaughtException - contained]:", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[Server unhandledRejection - contained]:", reason);
});

async function shutdownGracefully() {
  console.log(`[${APP_NAME}] Shutting down gracefully...`);
  for (const bot of botsStore.values()) {
    try {
      await stopBotProcess(bot, "Stopped");
      await syncBotToFirebase(bot);
    } catch {
      // ignore
    }
  }
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGTERM", shutdownGracefully);
process.on("SIGINT", shutdownGracefully);

// Send initial metrics immediately when a WebSocket client connects
wss.on("connection", (ws) => {
  try {
    ws.send(
      JSON.stringify({
        type: "system_metrics",
        ts: new Date().toISOString(),
        payload: { system: computeSystemMetrics() },
      })
    );
  } catch {
    // ignore
  }
});

(async () => {
  await loadBotsFromFirebase().catch((err) => {
    console.error("[Firebase Initial Load Error]:", err.message);
  });

  computeSystemMetrics();

  // Stream live CPU/RAM/Uptime directly to connected WebSocket clients every 5s (no Firestore writes)
  setInterval(() => {
    if (wss.clients.size > 0) {
      const m = computeSystemMetrics();
      broadcastEvent("system_metrics", { system: m });
    }
  }, 5000);

  // Clean temp/cache/log bloat every 5 minutes
  setInterval(() => {
    runPeriodicCleanup().catch(() => {});
  }, 5 * 60 * 1000);

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[${APP_NAME}] Listening on 0.0.0.0:${PORT}`);
  });
})();
