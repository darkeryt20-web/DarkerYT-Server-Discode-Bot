const { spawn } = require("child_process");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { doc, getDocs, setDoc, deleteDoc, collection, serverTimestamp } = require("firebase/firestore");
const { APP_NAME, BOTS_ROOT, COL_BOTS, MAX_LOG_LINES, db } = require("./config");

const botsStore = new Map();
let lastCleanMs = Date.now();
let broadcastFn = () => {};

function setBroadcaster(fn) {
  broadcastFn = typeof fn === "function" ? fn : () => {};
}

function getLastCleanMs() {
  return lastCleanMs;
}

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
  const pct = Math.min(100, Math.max(0, (getEffectiveUptimeMs(bot, nowMs) / windowMs) * 100));
  return Number(pct.toFixed(2));
}

function classifyLogLevel(hintedLevel, cleanLine) {
  const upper = cleanLine.toUpperCase();

  if (
    upper.includes("[ERROR]") ||
    upper.includes("[CRITICAL]") ||
    upper.includes("TRACEBACK (MOST RECENT CALL LAST)") ||
    upper.includes("UNHANDLED") ||
    upper.includes("EXCEPTION:") ||
    /\bOSError\b|\bRuntimeError\b|\bTypeError\b|\bValueError\b|\bKeyError\b|\bImportError\b|\bModuleNotFoundError\b/.test(
      cleanLine
    )
  ) {
    return "error";
  }

  if (upper.includes("[WARNING]") || upper.includes("[WARN ]") || upper.includes("[WARN]")) {
    return "warn";
  }

  if (
    upper.includes("[INFO ]") ||
    upper.includes("[INFO]") ||
    upper.includes("[DEBUG]")
  ) {
    return "info";
  }

  if (hintedLevel === "error") return "error";
  if (hintedLevel === "warn") return "warn";
  return "info";
}

function appendBotLog(bot, level, rawLine) {
  const cleanLine = String(rawLine || "").replace(/\r?\n$/, "");
  if (!cleanLine.trim()) return;

  const finalLevel = classifyLogLevel(level, cleanLine);
  if (finalLevel === "error") {
    bot.errorsCount = (bot.errorsCount || 0) + 1;
  } else if (finalLevel === "warn") {
    bot.warningsCount = (bot.warningsCount || 0) + 1;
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
  broadcastFn("bot_log", {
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
  const entry = getDefaultEntryFile(bot.runtime);
  bot.entryFile = entry;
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

async function syncBotToFirebase(bot) {
  const now = Date.now();
  await setDoc(
    doc(db, COL_BOTS, bot.id),
    {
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
    },
    { merge: true }
  );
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
      entryFile: getDefaultEntryFile(runtime),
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

async function startBotProcess(bot, { isRestart = false } = {}) {
  if (bot.child && !bot.child.killed) return bot;

  try {
    await writeBotFilesToDisk(bot);
    const dir = getBotDir(bot.id);
    const entry = getDefaultEntryFile(bot.runtime);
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
    delete childEnv.PORT;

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
    if (isRestart) bot.restarts = (bot.restarts || 0) + 1;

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
      for (const line of parts) appendBotLog(bot, "info", line);
    });

    child.on("error", (err) => {
      appendBotLog(bot, "error", `Process spawn/runtime error: ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (stdoutBuf.trim()) appendBotLog(bot, "info", stdoutBuf);
      if (stderrBuf.trim()) appendBotLog(bot, "info", stderrBuf);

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
      broadcastFn("bot_status", { bot: serializeBot(bot) });
    });

    await syncBotToFirebase(bot);
    broadcastFn("bot_status", { bot: serializeBot(bot) });
    return bot;
  } catch (err) {
    bot.status = "Crashed";
    bot.pid = null;
    bot.child = null;
    appendBotLog(bot, "error", `Failed to start bot: ${err.message}`);
    await syncBotToFirebase(bot).catch(() => {});
    broadcastFn("bot_status", { bot: serializeBot(bot) });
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
  broadcastFn("bot_status", { bot: serializeBot(bot) });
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
    const keep = new Set([getDefaultEntryFile(bot.runtime), ".env"]);
    await removeDirContentsExcept(dir, keep);
  }
  if (typeof global.gc === "function") {
    try {
      global.gc();
    } catch {
      // ignore
    }
  }
}

module.exports = {
  botsStore,
  setBroadcaster,
  getLastCleanMs,
  generateBotId,
  getDefaultEntryFile,
  appendBotLog,
  writeBotFilesToDisk,
  serializeBot,
  syncBotToFirebase,
  loadBotsFromFirebase,
  startBotProcess,
  stopBotProcess,
  runPeriodicCleanup,
  deleteBotFromDb: (botId) => deleteDoc(doc(db, COL_BOTS, botId)),
};
