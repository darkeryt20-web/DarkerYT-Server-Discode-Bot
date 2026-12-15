const express = require("express");
const fsp = require("fs/promises");
const path = require("path");
const { APP_NAME, BOTS_ROOT, SERVER_START_MS } = require("./config");
const {
  botsStore,
  getLastCleanMs,
  generateBotId,
  getDefaultEntryFile,
  appendBotLog,
  writeBotFilesToDisk,
  serializeBot,
  syncBotToFirebase,
  startBotProcess,
  stopBotProcess,
  runPeriodicCleanup,
  deleteBotFromDb,
} = require("./botEngine");

function buildServerStatus() {
  const uptimeSec = Math.floor(process.uptime());
  const activeBotsCount = Array.from(botsStore.values()).filter((b) => b.status === "Running").length;
  return {
    appName: APP_NAME,
    status: "online",
    serverStartedAt: new Date(SERVER_START_MS).toISOString(),
    processUptimeSec: uptimeSec,
    uptimeSec,
    activeBotsCount,
    totalBotsCount: botsStore.size,
    lastCleanupAt: new Date(getLastCleanMs()).toISOString(),
    timestamp: new Date().toISOString(),
  };
}

function createRouter({ authGuard, broadcastEvent }) {
  const router = express.Router();

  router.get("/health", (req, res) => {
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

  router.get("/api/overview", authGuard, (req, res) => {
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

    res.json({ ok: true, summary, server: buildServerStatus(), bots });
  });

  router.get("/api/system/metrics", authGuard, (req, res) => {
    res.json({ ok: true, server: buildServerStatus() });
  });

  router.post("/api/system/cleanup", authGuard, async (req, res) => {
    await runPeriodicCleanup();
    res.json({ ok: true, message: "Cleanup completed", server: buildServerStatus() });
  });

  router.get("/api/bots", authGuard, (req, res) => {
    const ownerUid = req.query.ownerUid ? String(req.query.ownerUid) : null;
    const allBots = Array.from(botsStore.values());
    const bots = (ownerUid ? allBots.filter((b) => b.ownerUid === ownerUid) : allBots).map((b) =>
      serializeBot(b, false)
    );
    res.json({ ok: true, bots });
  });

  router.get("/api/bots/:botId", authGuard, (req, res) => {
    const bot = botsStore.get(req.params.botId);
    if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
    const revealEnv = req.query.revealEnv === "true";
    res.json({ ok: true, bot: serializeBot(bot, revealEnv) });
  });

  router.post("/api/bots", authGuard, async (req, res) => {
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

  router.put("/api/bots/:botId", authGuard, async (req, res) => {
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

  router.post("/api/bots/:botId/start", authGuard, async (req, res) => {
    const bot = botsStore.get(req.params.botId);
    if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
    await startBotProcess(bot, { isRestart: false });
    res.json({ ok: true, bot: serializeBot(bot) });
  });

  router.post("/api/bots/:botId/stop", authGuard, async (req, res) => {
    const bot = botsStore.get(req.params.botId);
    if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
    await stopBotProcess(bot, "Stopped");
    res.json({ ok: true, bot: serializeBot(bot) });
  });

  router.post("/api/bots/:botId/restart", authGuard, async (req, res) => {
    const bot = botsStore.get(req.params.botId);
    if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
    await stopBotProcess(bot, "Stopped");
    await startBotProcess(bot, { isRestart: true });
    res.json({ ok: true, bot: serializeBot(bot) });
  });

  router.post("/api/bots/:botId/redeploy", authGuard, async (req, res) => {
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

  router.delete("/api/bots/:botId", authGuard, async (req, res) => {
    const bot = botsStore.get(req.params.botId);
    if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });

    await stopBotProcess(bot, "Stopped");
    botsStore.delete(bot.id);
    await fsp.rm(path.join(BOTS_ROOT, bot.id), { recursive: true, force: true }).catch(() => {});
    await deleteBotFromDb(bot.id).catch(() => {});
    broadcastEvent("bot_deleted", { botId: bot.id });

    res.json({ ok: true, deletedId: bot.id });
  });

  router.get("/api/bots/:botId/logs", authGuard, (req, res) => {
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

  router.post("/api/bots/:botId/logs/clear", authGuard, async (req, res) => {
    const bot = botsStore.get(req.params.botId);
    if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
    bot.logs = [];
    bot.errorsCount = 0;
    bot.warningsCount = 0;
    await syncBotToFirebase(bot);
    broadcastEvent("bot_logs_cleared", { botId: bot.id });
    res.json({ ok: true, botId: bot.id });
  });

  return router;
}

module.exports = { createRouter, buildServerStatus };
