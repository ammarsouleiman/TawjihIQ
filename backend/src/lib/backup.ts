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
    // Names are per second: never overwrite a backup made in the same second.
    const nameAt = (ms: number) =>
      `tawjihiq-${new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-")}.db`;
    let at = Date.now();
    while (fs.existsSync(path.join(dir, nameAt(at)))) at += 1000;
    const name = nameAt(at);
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

// ---- Restore ------------------------------------------------------------------

// Tables never overwritten by a restore: the actions history must keep every
// event, including what happened after the snapshot and the restore itself.
const PRESERVED_TABLES = new Set(["audit_log"]);

export type RestoreResult = {
  restoredFrom: string;
  /** Snapshot of the data as it was just before the restore (to undo it). */
  safetyBackup: string;
  tables: number;
  rows: number;
};

type ColumnInfo = { name: string };

/**
 * Replace the live data with a snapshot, safely:
 * 1. the snapshot is copied aside and integrity-checked,
 * 2. a fresh backup of the current data is taken first (so the restore can be undone),
 * 3. every table is replaced inside ONE transaction on the live connection —
 *    it either fully succeeds or nothing changes. No file is swapped under the
 *    running server, and columns added since the snapshot are handled.
 */
export async function restoreBackup(name: string): Promise<RestoreResult> {
  const source = backupPath(name);
  if (!source) throw new Error("Backup not found.");
  const { dir } = config();

  // 1. Work on a private copy (rotation could otherwise delete the source mid-way).
  const work = path.join(dir, `.restore-${Date.now()}.db`);
  fs.copyFileSync(source, work);
  try {
    const check = new Database(work, { readonly: true, fileMustExist: true });
    try {
      const result = check.pragma("quick_check", { simple: true });
      if (result !== "ok") throw new Error(`The backup failed its integrity check: ${String(result)}`);
    } finally {
      check.close();
    }

    // 2. Safety copy of the current state.
    const safety = await createBackup();

    // 3. Transactional replace on the live connection.
    const tablesOf = (schema: string) =>
      (db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]).map((r) => r.name);
    const columnsOf = (schema: string, table: string) =>
      (db.prepare(`PRAGMA ${schema}.table_info("${table.replace(/"/g, '""')}")`).all() as ColumnInfo[]).map((c) => c.name);
    const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

    db.prepare("ATTACH DATABASE ? AS restore_src").run(work);
    let tables = 0;
    let rows = 0;
    db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        const live = tablesOf("main").filter((t) => !PRESERVED_TABLES.has(t));
        const snap = new Set(tablesOf("restore_src"));
        for (const table of live) {
          db.prepare(`DELETE FROM main.${q(table)}`).run();
          if (!snap.has(table)) continue; // table did not exist yet: empty, as it was then
          const srcCols = new Set(columnsOf("restore_src", table));
          const cols = columnsOf("main", table).filter((c) => srcCols.has(c)).map(q).join(", ");
          if (!cols) continue;
          rows += db.prepare(`INSERT INTO main.${q(table)} (${cols}) SELECT ${cols} FROM restore_src.${q(table)}`).run().changes;
          tables++;
        }
        // AUTOINCREMENT counters follow the snapshot too.
        const hasSeq = (schema: string) =>
          !!db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name = 'sqlite_sequence'`).get();
        if (hasSeq("main") && hasSeq("restore_src")) {
          db.prepare("DELETE FROM main.sqlite_sequence WHERE name NOT IN ('audit_log')").run();
          db.prepare("INSERT INTO main.sqlite_sequence (name, seq) SELECT name, seq FROM restore_src.sqlite_sequence WHERE name NOT IN ('audit_log')").run();
        }
        const violations = db.prepare("PRAGMA main.foreign_key_check").all();
        if (violations.length) throw new Error(`The backup has ${violations.length} broken references; nothing was changed.`);
      })();
    } finally {
      db.pragma("foreign_keys = ON");
      db.prepare("DETACH DATABASE restore_src").run();
    }
    console.log(`[backup] restored ${name} (${tables} tables, ${rows} rows); previous state saved as ${safety.name}`);
    return { restoredFrom: name, safetyBackup: safety.name, tables, rows };
  } finally {
    for (const f of [work, `${work}-wal`, `${work}-shm`, `${work}-journal`]) fs.rmSync(f, { force: true });
  }
}
