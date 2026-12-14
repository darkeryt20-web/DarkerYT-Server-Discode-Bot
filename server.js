const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const PORT = Number(process.env.PORT || 8000);
const CONTROL_API_KEY = process.env.CONTROL_API_KEY || "";
const DYNAMIC_DIR = "/tmp/dynamic_bots";

fs.mkdirSync(DYNAMIC_DIR, { recursive: true });

// { [botId]: { child, botId, source, startedAt } }
const runningBots = new Map();

function isAuthorized(req) {
  if (!CONTROL_API_KEY) return true;
  const auth = req.headers["authorization"] || "";
  return auth === `Bearer ${CONTROL_API_KEY}`;
}

function stopExistingBot(botId) {
  const existing = runningBots.get(botId);
  if (!existing) return false;

  if (!existing.child.killed && existing.child.exitCode === null) {
    existing.child.kill("SIGTERM");
  }
  runningBots.delete(botId);
  return true;
}

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    runningCount: runningBots.size,
  });
});

app.get("/bots", (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const bots = {};
  for (const [botId, entry] of runningBots.entries()) {
    const alive = entry.child.exitCode === null && !entry.child.killed;
    bots[botId] = {
      running: alive,
      pid: entry.child.pid,
      source: entry.source,
      startedAt: entry.startedAt,
    };
    if (!alive) {
      runningBots.delete(botId);
    }
  }

  res.json({ bots });
});

app.post("/bots/start", (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const { bot_id, custom_code, script_file, bot_token } = req.body || {};
  const botId = String(bot_id || "").trim();

  if (!botId) {
    return res.status(400).json({ error: "bot_id is required" });
  }

  let targetPath = "";
  let sourceLabel = "";

  if (custom_code && String(custom_code).trim()) {
    const safeName = botId.replace(/[^a-zA-Z0-9_-]/g, "_") || "bot";
    targetPath = path.join(DYNAMIC_DIR, `${safeName}.js`);
    fs.writeFileSync(targetPath, String(custom_code), "utf8");
    sourceLabel = targetPath;
  } else if (script_file) {
    const resolved = path.resolve(process.cwd(), String(script_file));
    if (!resolved.startsWith(process.cwd()) || !fs.existsSync(resolved)) {
      return res.status(404).json({ error: `Script not found: ${script_file}` });
    }
    targetPath = resolved;
    sourceLabel = script_file;
  } else {
    return res.status(400).json({ error: "Provide custom_code or script_file" });
  }

  // Kalin e botId eka run wenawa nam eka witharak restart karanawa
  stopExistingBot(botId);

  const childEnv = { ...process.env };
  if (bot_token) {
    childEnv.DISCORD_TOKEN = String(bot_token);
    childEnv.BOT_TOKEN = String(bot_token);
  }

  const child = spawn(process.execPath, [targetPath], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (chunk) => {
    console.log(`[${botId}] ${chunk.toString().trim()}`);
  });

  child.stderr.on("data", (chunk) => {
    console.error(`[${botId} ERR] ${chunk.toString().trim()}`);
  });

  child.on("exit", (code) => {
    console.log(`[${botId}] exited with code ${code}`);
    const current = runningBots.get(botId);
    if (current && current.child === child) {
      runningBots.delete(botId);
    }
  });

  const startedAt = new Date().toISOString();
  runningBots.set(botId, { child, botId, source: sourceLabel, startedAt });

  res.json({
    status: "started",
    bot_id: botId,
    pid: child.pid,
    source: sourceLabel,
    startedAt,
  });
});

app.post("/bots/stop", (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const botId = String((req.body && req.body.bot_id) || "").trim();
  if (!botId) {
    return res.status(400).json({ error: "bot_id is required" });
  }

  const stopped = stopExistingBot(botId);
  if (!stopped) {
    return res.status(404).json({ error: "Bot not found or already stopped" });
  }

  res.json({ status: "stopped", bot_id: botId });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 JS Bot Controller running on port ${PORT}`);
});
