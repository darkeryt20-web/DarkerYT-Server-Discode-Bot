const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { initializeApp } = require("firebase/app");
const {
  getFirestore,
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  updateDoc,
  deleteDoc,
  query,
  where,
  limit,
} = require("firebase/firestore");

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

const PORT = Number(process.env.PORT || 8000);
const CONTROL_API_KEY = process.env.CONTROL_API_KEY || "";
const DYNAMIC_DIR = "/tmp/dynamic_bots";
const MAX_LOG_LINES = 400;

fs.mkdirSync(DYNAMIC_DIR, { recursive: true });

// ==================== FIREBASE FIRESTORE INIT ====================
const firebaseConfig = {
  apiKey: process.env.FIREBASE_API_KEY || "AIzaSyBQgoz2LcQwYRXLvzYgqdlRJii0jXopZB0",
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || "discord-cleaner.firebaseapp.com",
  databaseURL:
    process.env.FIREBASE_DATABASE_URL ||
    "https://discord-cleaner-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: process.env.FIREBASE_PROJECT_ID || "discord-cleaner",
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || "discord-cleaner.firebasestorage.app",
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || "495226728454",
  appId: process.env.FIREBASE_APP_ID || "1:495226728454:web:4bf35c83b1fb998a945387",
  measurementId: process.env.FIREBASE_MEASUREMENT_ID || "G-ZMFNHXMCQN",
};

const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp);
const botsCol = collection(db, "bots");
const uptimeCol = collection(db, "bot_uptime_logs");

// Runtime process & console buffer: { [botId]: { child, logs: [] } }
const runtimeMap = new Map();

function nowIso() {
  return new Date().toISOString();
}

function generateBotId() {
  return "bot_" + crypto.randomBytes(3).toString("hex");
}

function isAuthorized(req) {
  if (!CONTROL_API_KEY) return true;
  const auth = req.headers["authorization"] || "";
  return auth === `Bearer ${CONTROL_API_KEY}`;
}

function normalizeLanguage(lang, code = "") {
  const clean = String(lang || "").trim().toLowerCase();
  if (clean === "py" || clean === "python" || clean === "python3") return "python";
  if (clean === "js" || clean === "javascript" || clean === "node" || clean === "nodejs") return "js";

  // Auto-detect fallback if not explicitly passed
  if (/\bfrom\s+discord\b|\bimport\s+discord\b|\bdef\s+\w+\s*\(/.test(code)) {
    return "python";
  }
  return "js";
}

function getBotFilePath(botId, language = "js") {
  const safeName = String(botId).replace(/[^a-zA-Z0-9_-]/g, "_") || "bot";
  const ext = language === "python" ? "py" : "js";
  return path.join(DYNAMIC_DIR, `${safeName}.${ext}`);
}

function removeBotFiles(botId) {
  for (const ext of ["js", "py"]) {
    const filePath = getBotFilePath(botId, ext === "py" ? "python" : "js");
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}

function getSpawnCommand(language, filePath) {
  if (language === "python") {
    return {
      cmd: process.env.PYTHON_BIN || "python3",
      args: ["-u", filePath],
    };
  }
  return {
    cmd: process.execPath,
    args: [filePath],
  };
}

function classifyLogLine(text, isStderr = false) {
  const lower = text.toLowerCase();
  if (
    isStderr ||
    lower.includes("error") ||
    lower.includes("err!") ||
    lower.includes("unhandled") ||
    lower.includes("exception") ||
    lower.includes("traceback") ||
    lower.includes("modulenotfounderror")
  ) {
    return "error";
  }
  if (lower.includes("warn")) {
    return "warn";
  }
  return "info";
}

function appendBotLog(botId, message, isStderr = false) {
  const clean = String(message || "").trim();
  if (!clean) return;

  if (!runtimeMap.has(botId)) {
    runtimeMap.set(botId, { child: null, logs: [] });
  }
  const rt = runtimeMap.get(botId);
  const lines = clean.split(/\r?\n/);

  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = {
      time: nowIso(),
      level: classifyLogLine(line, isStderr),
      message: line.trim(),
    };
    rt.logs.push(entry);
    if (rt.logs.length > MAX_LOG_LINES) {
      rt.logs.shift();
    }
    if (entry.level === "error") {
      console.error(`[${botId}] [ERROR] ${entry.message}`);
    } else if (entry.level === "warn") {
      console.warn(`[${botId}] [WARN] ${entry.message}`);
    } else {
      console.log(`[${botId}] ${entry.message}`);
    }
  }
}

function isChildAlive(botId) {
  const rt = runtimeMap.get(botId);
  return Boolean(rt && rt.child && rt.child.exitCode === null && !rt.child.killed);
}

async function stopBotProcess(botId, nextStatus = "stopped") {
  const rt = runtimeMap.get(botId);
  if (rt && rt.child && rt.child.exitCode === null && !rt.child.killed) {
    rt.child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (rt.child && rt.child.exitCode === null) {
          rt.child.kill("SIGKILL");
        }
        resolve();
      }, 3000);
      rt.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rt.child = null;
  }

  const ref = doc(botsCol, botId);
  const snap = await getDoc(ref);
  if (snap.exists()) {
    await updateDoc(ref, {
      status: nextStatus,
      updatedAt: nowIso(),
    });
  }
  appendBotLog(botId, `Process state set to: ${nextStatus}`);
}

async function startBotFromRecord(botId, { isRestart = false, isRedeploy = false } = {}) {
  const ref = doc(botsCol, botId);
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    throw new Error("Bot not found in Firestore");
  }

  const botData = snap.data();
  const code = String(botData.code || "");
  if (!code.trim()) {
    throw new Error("Bot code is empty");
  }

  const language = normalizeLanguage(botData.language, code);

  if (isChildAlive(botId)) {
    await stopBotProcess(botId, "restarting");
  }

  // Ensure stale file of opposite extension doesn't linger
  removeBotFiles(botId);
  const filePath = getBotFilePath(botId, language);
  fs.writeFileSync(filePath, code, "utf8");

  const childEnv = {
    ...process.env,
    PYTHONUNBUFFERED: "1",
    ...(botData.envVars && typeof botData.envVars === "object" ? botData.envVars : {}),
  };

  if (!runtimeMap.has(botId)) {
    runtimeMap.set(botId, { child: null, logs: [] });
  }
  const rt = runtimeMap.get(botId);

  const { cmd, args } = getSpawnCommand(language, filePath);
  const child = spawn(cmd, args, {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  rt.child = child;

  child.stdout.on("data", (chunk) => {
    appendBotLog(botId, chunk.toString(), false);
  });

  child.stderr.on("data", (chunk) => {
    appendBotLog(botId, chunk.toString(), true);
  });

  child.on("exit", async (codeExit, signal) => {
    appendBotLog(botId, `Exited (code=${codeExit}, signal=${signal || "none"})`, codeExit !== 0);
    const currentRt = runtimeMap.get(botId);
    if (currentRt && currentRt.child === child) {
      currentRt.child = null;
    }
    try {
      const currentSnap = await getDoc(ref);
      if (currentSnap.exists() && !["stopped", "restarting", "redeploying"].includes(currentSnap.data().status)) {
        await updateDoc(ref, {
          status: "crashed",
          updatedAt: nowIso(),
        });
      }
    } catch (e) {
      console.error("Error updating exit status:", e.message);
    }
  });

  const startedAt = nowIso();
  const nextRestarts = (botData.restartsCount || 0) + (isRestart || isRedeploy ? 1 : 0);

  await updateDoc(ref, {
    language,
    status: "running",
    startedAt,
    updatedAt: startedAt,
    restartsCount: nextRestarts,
  });

  const actionLabel = isRedeploy ? "Redeployed & Started" : isRestart ? "Restarted" : "Started";
  appendBotLog(botId, `${actionLabel} [${language.toUpperCase()}] (PID ${child.pid})`);

  return {
    botId,
    language,
    pid: child.pid,
    status: "running",
    startedAt,
    restartsCount: nextRestarts,
  };
}

async function compute30DayUptime(botId, currentRunning) {
  const cutoffMs = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const q = query(uptimeCol, where("botId", "==", botId), limit(5000));
  const snapshot = await getDocs(q);

  let totalChecks = 0;
  let upChecks = 0;

  snapshot.forEach((d) => {
    const item = d.data();
    const ts = Date.parse(item.checkedAt || "");
    if (!Number.isNaN(ts) && ts >= cutoffMs) {
      totalChecks += 1;
      if (item.up) upChecks += 1;
    }
  });

  if (totalChecks === 0) {
    return {
      uptimePercent30d: currentRunning ? 100 : 0,
      checksCount30d: 0,
      upChecks30d: 0,
    };
  }

  const pct = Number(((upChecks / totalChecks) * 100).toFixed(2));
  return {
    uptimePercent30d: pct,
    checksCount30d: totalChecks,
    upChecks30d: upChecks,
  };
}

// ==================== ROUTES ====================
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    runtimes: ["js", "python"],
    timestamp: nowIso(),
  });
});

app.get("/bots", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const snap = await getDocs(botsCol);
    const list = [];

    for (const docSnap of snap.docs) {
      const data = docSnap.data();
      const botId = docSnap.id;
      const alive = isChildAlive(botId);
      const effectiveStatus = alive ? "running" : data.status === "running" ? "crashed" : (data.status || "stopped");
      const rt = runtimeMap.get(botId);
      const logs = rt ? rt.logs : [];
      const errorCount = logs.filter((l) => l.level === "error").length;
      const warnCount = logs.filter((l) => l.level === "warn").length;
      const uptime30d = await compute30DayUptime(botId, alive);

      list.push({
        id: botId,
        name: data.name || botId,
        language: normalizeLanguage(data.language, data.code || ""),
        status: effectiveStatus,
        pid: alive ? rt.child.pid : null,
        createdAt: data.createdAt || null,
        startedAt: data.startedAt || null,
        updatedAt: data.updatedAt || null,
        restartsCount: data.restartsCount || 0,
        envKeys: Object.keys(data.envVars || {}),
        errorCount,
        warnCount,
        ...uptime30d,
      });
    }

    res.json({ bots: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/bots/:botId", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const botId = req.params.botId;
    const ref = doc(botsCol, botId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      return res.status(404).json({ error: "Bot not found" });
    }

    const data = snap.data();
    const alive = isChildAlive(botId);
    const effectiveStatus = alive ? "running" : data.status === "running" ? "crashed" : (data.status || "stopped");
    const rt = runtimeMap.get(botId);
    const logs = rt ? rt.logs : [];
    const uptime30d = await compute30DayUptime(botId, alive);

    const levelFilter = (req.query.level || "all").toLowerCase();
    const filteredLogs =
      levelFilter === "all" ? logs : logs.filter((l) => l.level === levelFilter);

    res.json({
      bot: {
        id: botId,
        name: data.name || botId,
        language: normalizeLanguage(data.language, data.code || ""),
        status: effectiveStatus,
        pid: alive ? rt.child.pid : null,
        code: data.code || "",
        envVars: data.envVars || {},
        createdAt: data.createdAt || null,
        startedAt: data.startedAt || null,
        updatedAt: data.updatedAt || null,
        restartsCount: data.restartsCount || 0,
        errorCount: logs.filter((l) => l.level === "error").length,
        warnCount: logs.filter((l) => l.level === "warn").length,
        ...uptime30d,
      },
      logs: filteredLogs,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/bots", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const { name, code, language, envVars, autoStart = true } = req.body || {};
    if (!code || !String(code).trim()) {
      return res.status(400).json({ error: "Bot code is required" });
    }

    const botId = generateBotId();
    const createdAt = nowIso();
    const resolvedLang = normalizeLanguage(language, String(code));
    const cleanEnv =
      envVars && typeof envVars === "object" && !Array.isArray(envVars) ? envVars : {};

    const record = {
      id: botId,
      name: String(name || botId).trim(),
      language: resolvedLang,
      code: String(code),
      envVars: cleanEnv,
      status: "stopped",
      createdAt,
      startedAt: null,
      updatedAt: createdAt,
      restartsCount: 0,
    };

    await setDoc(doc(botsCol, botId), record);
    appendBotLog(botId, `Bot created in Firestore with ID: ${botId} (${resolvedLang})`);

    let startResult = null;
    if (autoStart) {
      startResult = await startBotFromRecord(botId);
    }

    res.status(201).json({
      status: "created",
      bot: {
        ...record,
        status: startResult ? startResult.status : "stopped",
        pid: startResult ? startResult.pid : null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/bots/:botId", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const botId = req.params.botId;
    const ref = doc(botsCol, botId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      return res.status(404).json({ error: "Bot not found" });
    }

    const existing = snap.data();
    const updates = { updatedAt: nowIso() };

    if (typeof req.body.name === "string" && req.body.name.trim()) {
      updates.name = req.body.name.trim();
    }
    if (typeof req.body.code === "string") {
      updates.code = req.body.code;
    }
    if (typeof req.body.language === "string" && req.body.language.trim()) {
      updates.language = normalizeLanguage(req.body.language, req.body.code ?? existing.code ?? "");
    }
    if (req.body.envVars && typeof req.body.envVars === "object" && !Array.isArray(req.body.envVars)) {
      updates.envVars = req.body.envVars;
    }

    await updateDoc(ref, updates);
    appendBotLog(botId, "Configuration/code updated in Firestore");

    res.json({
      status: "updated",
      bot: {
        ...existing,
        ...updates,
        id: botId,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/bots/:botId/start", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const result = await startBotFromRecord(req.params.botId);
    res.json({ status: "started", ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/bots/:botId/shutdown", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const botId = req.params.botId;
    const ref = doc(botsCol, botId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      return res.status(404).json({ error: "Bot not found" });
    }

    await stopBotProcess(botId, "stopped");
    res.json({ status: "shutdown", botId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/bots/:botId/restart", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const result = await startBotFromRecord(req.params.botId, { isRestart: true });
    res.json({ status: "restarted", ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/bots/:botId/redeploy", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const result = await startBotFromRecord(req.params.botId, { isRedeploy: true });
    res.json({ status: "redeployed", ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/bots/:botId", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const botId = req.params.botId;
    const ref = doc(botsCol, botId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      return res.status(404).json({ error: "Bot not found" });
    }

    await stopBotProcess(botId, "deleted");
    removeBotFiles(botId);
    runtimeMap.delete(botId);
    await deleteDoc(ref);

    res.json({ status: "deleted", botId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 30-DAY UPTIME RECORDER & AUTO-RECOVERY ====================
async function recordUptimeHeartbeat() {
  try {
    const snap = await getDocs(botsCol);
    const checkedAt = nowIso();
    const cutoffIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    for (const docSnap of snap.docs) {
      const botId = docSnap.id;
      const data = docSnap.data();
      let alive = isChildAlive(botId);

      if (!alive && data.status === "running" && data.code) {
        appendBotLog(botId, "Auto-recovering bot after container restart...");
        try {
          await startBotFromRecord(botId, { isRestart: true });
          alive = isChildAlive(botId);
        } catch (err) {
          appendBotLog(botId, `Auto-recovery failed: ${err.message}`, true);
        }
      }

      const logId = `${botId}_${Date.now()}`;
      await setDoc(doc(uptimeCol, logId), {
        botId,
        up: alive,
        status: alive ? "running" : (data.status || "stopped"),
        checkedAt,
      });
    }

    const oldQuery = query(uptimeCol, where("checkedAt", "<", cutoffIso), limit(100));
    const oldSnap = await getDocs(oldQuery);
    for (const oldDoc of oldSnap.docs) {
      await deleteDoc(oldDoc.ref);
    }
  } catch (err) {
    console.error("Uptime heartbeat error:", err.message);
  }
}

app.listen(PORT, "0.0.0.0", async () => {
  console.log(`🚀 Clouskee Dual-Runtime Bot Platform (JS + Python) running on port ${PORT}`);
  await recordUptimeHeartbeat();
  setInterval(recordUptimeHeartbeat, 5 * 60 * 1000);
});
