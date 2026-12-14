require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");

const authRoutes = require("./routes/auth");
const matchRoutes = require("./routes/matches");
const Match = require("./models/match");

const app = express();
const PORT = process.env.PORT || 5000;

// ---------- Middleware ----------
const allowedOrigins = [
  'http://localhost:5173',                    // Vite web app
  'https://pitch-oracle-ai-seven.vercel.app', // deployed web app
  'http://localhost:8081',                    // Expo web
  process.env.FRONTEND_URL,                   // optional extra origin from Render env
].filter(Boolean)

app.use(
  cors({
    origin: (origin, cb) => {
      // No origin means a native app, curl, or a server-to-server call: allow it
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true)
      cb(new Error('Not allowed by CORS'))
    },
    credentials: true,
  })
)
app.use(express.json({ limit: "1mb" }));

// ---------- Routes ----------
// Light endpoint used by the keep-alive below and by uptime monitors. It never touches the database,
// so a ping stays fast, and "db" tells you whether MongoDB is connected.
app.get("/api/health", (_req, res) =>
  res.json({ status: "ok", db: mongoose.connection.readyState === 1 })
);
app.use("/api/auth", authRoutes);
app.use("/api/matches", matchRoutes);

app.get("/api/leagues", async (_req, res, next) => {
  try {
    const used = await Match.distinct("league");
    res.json({ leagues: [...new Set([...Match.TOP_LEAGUES, ...used])] });
  } catch (err) {
    next(err);
  }
});

// Unknown route
app.use((req, res) => {
  res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
});

// Error handler: turns Mongoose and other errors into clear JSON messages
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err.name === "ValidationError") {
    const message = Object.values(err.errors).map((e) => e.message).join(" ");
    return res.status(400).json({ message });
  }
  if (err.name === "CastError") {
    return res.status(400).json({ message: "Invalid ID." });
  }
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue || {})[0] || "value";
    return res.status(409).json({ message: `An account with this ${field} already exists.` });
  }
  if (err.status) {
    return res.status(err.status).json({ message: err.message });
  }
  console.error(err);
  res.status(500).json({ message: "Something went wrong on the server." });
});

// ---------- Keep-alive (Render free plan) ----------
// Render puts a free web service to sleep after 15 minutes without inbound traffic, and waking it takes
// about a minute. This calls the service's own public address on a timer so it never goes idle.
//   KEEP_ALIVE_SECONDS  how often to ping (default 15, minimum 5)
//   KEEP_ALIVE=off      switch it off without changing code
// Render sets RENDER_EXTERNAL_URL by itself, so nothing runs on your computer (it is empty there).
function startKeepAlive() {
  const base = process.env.RENDER_EXTERNAL_URL;
  if (!base || process.env.KEEP_ALIVE === "off") {
    console.log("Keep-alive is off (it only runs on Render).");
    return;
  }

  const seconds = Math.max(5, Number(process.env.KEEP_ALIVE_SECONDS) || 15);
  const url = `${base.replace(/\/$/, "")}/api/health`;
  let inFlight = false;
  let failing = false;

  const ping = async () => {
    if (inFlight) return; // the last ping has not finished yet
    inFlight = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": "keep-alive" } });
      if (!res.ok) throw new Error(`status ${res.status}`);
      if (failing) console.log("Keep-alive is working again.");
      failing = false;
    } catch (err) {
      // Log only the first failure of a run so the logs are not flooded every few seconds
      if (!failing) console.warn(`Keep-alive ping failed: ${err.name === "AbortError" ? "timed out" : err.message}`);
      failing = true;
    } finally {
      clearTimeout(timer);
      inFlight = false;
    }
  };

  setInterval(ping, seconds * 1000);
  console.log(`Keep-alive on: calling ${url} every ${seconds} seconds.`);
}

// ---------- Start ----------
const start = async () => {
  if (!process.env.MONGO_URI || !process.env.JWT_SECRET) {
    console.error("MONGO_URI and JWT_SECRET must be set in .env");
    process.exit(1);
  }
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("MongoDB connected");
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
      startKeepAlive();
    });
  } catch (err) {
    console.error("MongoDB connection failed:", err.message);
    process.exit(1);
  }
};

start();