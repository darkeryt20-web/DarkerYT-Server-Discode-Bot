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
// PART 1: CONFIGURATION & FIREBASE INIT (BIT HOSTING)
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

const COL_BOTS = "clouskee_bots";

const botsStore = new Map();
const telemetryHistory = [];
let lastCpuSample = getCpuTotals();
let lastCleanMs = Date.now();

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
