import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import { db } from "./db";
import { startBackupSchedule } from "./lib/backup";
import { closeOnShutdown, pauseWhileStopping } from "./lib/shutdown";
import { router as apiRouter } from "./routes";
import { DEV_JWT_SECRET } from "./routes/auth";

dotenv.config();

// Sessions are signed with JWT_SECRET. In production, refuse to start without a
// real one: with the built-in development value anyone could forge a session.
if (process.env.NODE_ENV === "production") {
  const secret = process.env.JWT_SECRET?.trim() ?? "";
  if (!secret || secret === DEV_JWT_SECRET) {
    console.error("FATAL: JWT_SECRET is missing or is the development value. Set a long random JWT_SECRET in the environment.");
    process.exit(1);
  }
  if (secret.length < 32) console.warn("WARNING: JWT_SECRET is shorter than 32 characters; use a longer random value.");
}

const app = express();
const PORT = process.env.PORT || 5000;

// Trust Railway reverse proxy when deployed.
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

function parseAllowedOrigins(): string[] {
  const raw = process.env.ALLOWED_ORIGINS ?? process.env.FRONTEND_URL ?? "";
  return raw
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

const allowedOrigins = parseAllowedOrigins();

app.use(
  cors({
    // credentials:true is required so the browser sends/stores the session cookie.
    credentials: true,
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (allowedOrigins.length === 0) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error("CORS origin not allowed"));
    },
  })
);
app.use(pauseWhileStopping);
app.use(express.json({ limit: "2mb" }));

app.use("/api", apiRouter);

// Used by Railway and the uptime monitor: also checks that the database answers.
app.get("/health", (_req, res) => {
  try {
    db.prepare("SELECT 1").get();
    res.json({ status: "ok", service: "TawjihIQ API" });
  } catch (err) {
    console.error("[health] database check failed:", err);
    res.status(503).json({ status: "error", service: "TawjihIQ API" });
  }
});

startBackupSchedule();

const server = app.listen(PORT, () => {
  console.log(`TawjihIQ backend running on port ${PORT}`);
  // AI settings live only in the environment: say clearly at startup what is missing.
  const missing = ["OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_SEARCH_MODEL"].filter((k) => !process.env[k]?.trim());
  if (missing.length) console.warn(`WARNING: missing ${missing.join(", ")} — AI features that need them will fail until set.`);
});

closeOnShutdown(server);
