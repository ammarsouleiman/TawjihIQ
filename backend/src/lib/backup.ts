// Database backups.
//
// SQLite's online backup API copies a consistent snapshot while the app keeps
// serving requests. Snapshots are written next to the database (on Railway:
// the persistent volume), checked for integrity, and rotated. The owner can
// also create one on demand and download it from the control panel to keep an
// off-site copy.
//
// Configuration (backend/.env):
//   BACKUP_DIR             folder for snapshots (default: "<db folder>/backups")
//   BACKUP_INTERVAL_HOURS  hours between automatic snapshots (default 24, 0 = off)
//   BACKUP_KEEP            how many snapshots to keep (default 14)

import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { db, dbPath } from "../db";

const NAME_RE = /^tawjihiq-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.db$/;

function config() {
  const dir = process.env.BACKUP_DIR?.trim() || path.join(path.dirname(dbPath), "backups");
  const interval = Number(process.env.BACKUP_INTERVAL_HOURS ?? 24);
  const keep = Number(process.env.BACKUP_KEEP ?? 14);
  return {
    dir,
    intervalHours: Number.isFinite(interval) && interval >= 0 ? interval : 24,
    keep: Number.isFinite(keep) && keep >= 1 ? Math.floor(keep) : 14,
  };
}

export type BackupInfo = { name: string; size: number; createdAt: string };

export function listBackups(): BackupInfo[] {
  const { dir } = config();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => NAME_RE.test(n))
    .map((name) => {
      const stat = fs.statSync(path.join(dir, name));
      return { name, size: stat.size, createdAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Absolute path of a backup, or null if the name is not a valid backup file. */
export function backupPath(name: string): string | null {
  if (!NAME_RE.test(name)) return null;
  const file = path.join(config().dir, name);
  return fs.existsSync(file) ? file : null;
}

let running: Promise<BackupInfo> | null = null;

/** Create a verified snapshot now (concurrent calls share one run). */
export function createBackup(): Promise<BackupInfo> {
  if (running) return running;
  running = (async () => {
    const { dir, keep } = config();
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
    const name = `tawjihiq-${stamp}.db`;
    const target = path.join(dir, name);
    const partial = `${target}.partial`;
    try {
      await db.backup(partial);
      // Make the snapshot one self-contained file (the live DB uses WAL, which
      // the copy inherits), then verify it passes SQLite's integrity check.
      const check = new Database(partial, { fileMustExist: true });
      try {
        check.pragma("journal_mode = DELETE");
        const result = check.pragma("quick_check", { simple: true });
        if (result !== "ok") throw new Error(`integrity check failed: ${String(result)}`);
      } finally {
        check.close();
      }
      fs.renameSync(partial, target);
    } catch (err) {
      fs.rmSync(partial, { force: true });
      throw err;
    } finally {
      for (const side of ["-wal", "-shm", "-journal"]) fs.rmSync(`${partial}${side}`, { force: true });
    }
    // Rotate: keep the newest `keep` snapshots.
    for (const old of listBackups().slice(keep)) fs.rmSync(path.join(dir, old.name), { force: true });
    const stat = fs.statSync(target);
    console.log(`[backup] created ${name} (${Math.round(stat.size / 1024)} KB)`);
    return { name, size: stat.size, createdAt: stat.mtime.toISOString() };
  })().finally(() => {
    running = null;
  });
  return running;
}

/** Start automatic backups: one at startup if the last is too old, then hourly checks. */
export function startBackupSchedule(): void {
  const { intervalHours } = config();
  if (intervalHours === 0) {
    console.warn("[backup] automatic backups are disabled (BACKUP_INTERVAL_HOURS=0)");
    return;
  }
  const due = () => {
    const last = listBackups()[0];
    return !last || Date.now() - new Date(last.createdAt).getTime() >= intervalHours * 3_600_000;
  };
  const tick = () => {
    if (!due()) return;
    createBackup().catch((err) => console.error("[backup] automatic backup failed:", err));
  };
  setTimeout(tick, 15_000).unref();
  setInterval(tick, 3_600_000).unref();
}
