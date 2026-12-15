// Clean stop during a deploy.
//
// Railway sends SIGTERM to the old server before starting the new one (they can
// never run together: the database volume has one owner). From that moment:
//   - new requests get 503 + { maintenance: true }, without being processed, so
//     the app shows its "updating" screen and safely repeats them afterwards;
//   - requests already running (an AI answer, a restore…) are allowed to finish;
//   - the database is closed properly and the process exits.

import { NextFunction, Request, Response } from "express";
import { Server } from "http";
import { db } from "../db";

/** Exit anyway after this long; must stay below `drainingSeconds` in railway.toml. */
const MAX_WAIT_MS = 25_000;

let stopping = false;
let active = 0;
let onIdle: () => void = () => {};

/** Counts running requests and refuses new ones once the server is stopping. */
export function pauseWhileStopping(_req: Request, res: Response, next: NextFunction) {
  if (stopping) {
    res.set({ Connection: "close", "Retry-After": "5", "Cache-Control": "no-store" });
    res.status(503).json({ error: "The platform is being updated. Please wait a moment.", maintenance: true });
    return;
  }
  active++;
  res.once("close", () => {
    active--;
    if (stopping && active === 0) onIdle();
  });
  next();
}

export function closeOnShutdown(server: Server) {
  let done = false;
  const exit = (code: number) => {
    if (done) return;
    done = true;
    try {
      db.close();
    } catch (err) {
      console.error("[shutdown] could not close the database:", err);
    }
    process.exit(code);
  };
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[shutdown] ${signal}: finishing ${active} request(s), refusing new ones`);
    onIdle = () => server.close(() => exit(0));
    // Keep answering "updating" while requests finish; then close.
    if (active === 0) onIdle();
    server.closeIdleConnections();
    setTimeout(() => {
      console.warn(`[shutdown] ${active} request(s) still running; stopping now`);
      exit(0);
    }, MAX_WAIT_MS).unref();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}
