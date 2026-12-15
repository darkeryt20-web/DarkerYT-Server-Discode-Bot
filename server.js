const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const http = require("http");
const { WebSocketServer } = require("ws");

const { PORT, APP_NAME, CONTROL_API_KEY, ALLOWED_ORIGINS } = require("./config");
const { computeSystemMetrics } = require("./telemetry");
const {
  botsStore,
  setBroadcaster,
  getLastCleanMs,
  loadBotsFromFirebase,
  stopBotProcess,
  syncBotToFirebase,
  runPeriodicCleanup,
} = require("./botEngine");
const { createRouter } = require("./routes");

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

setBroadcaster(broadcastEvent);
app.use("/", createRouter({ authGuard, broadcastEvent }));

wss.on("connection", (ws) => {
  try {
    ws.send(
      JSON.stringify({
        type: "system_metrics",
        ts: new Date().toISOString(),
        payload: { system: computeSystemMetrics(botsStore, getLastCleanMs()) },
      })
    );
  } catch {
    // ignore
  }
});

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

(async () => {
  await loadBotsFromFirebase().catch((err) => {
    console.error("[Firebase Initial Load Error]:", err.message);
  });

  computeSystemMetrics(botsStore, getLastCleanMs());

  setInterval(() => {
    if (wss.clients.size > 0) {
      const m = computeSystemMetrics(botsStore, getLastCleanMs());
      broadcastEvent("system_metrics", { system: m });
    }
  }, 5000);

  setInterval(() => {
    runPeriodicCleanup().catch(() => {});
  }, 5 * 60 * 1000);

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[${APP_NAME}] Listening on 0.0.0.0:${PORT}`);
  });
})();
