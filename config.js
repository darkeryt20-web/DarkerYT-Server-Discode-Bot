require("dotenv").config();
const path = require("path");
const { initializeApp } = require("firebase/app");
const { getFirestore } = require("firebase/firestore");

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

const COL_BOTS = "clouskee_bots";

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

module.exports = {
  PORT,
  APP_NAME,
  CONTROL_API_KEY,
  ALLOWED_ORIGINS,
  BASE_DIR,
  BOTS_ROOT,
  SERVER_START_MS,
  MAX_LOG_LINES,
  MAX_HISTORY_POINTS,
  COL_BOTS,
  db,
};
