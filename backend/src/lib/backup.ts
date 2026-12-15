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
//   BACKUP_KEEP            how many automatic (daily) snapshots to keep (default 14)
//   BACKUP_KEEP_EXTRA      how many manual and safety snapshots to keep (default 10)
//
// The file name says what a snapshot is: no ending = automatic, "-manual",
// "-safety" (made before a restore) or "-upload" (sent back by the owner). Each
// kind is rotated on its own, so extra copies never push out the daily ones.

import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { db, dbPath } from "../db";

const NAME_RE = /^tawjihiq-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z(?:-(manual|safety|upload))?\.db$/;
/** Uploaded copies kept on the server. */
const KEEP_UPLOADS = 3;

function config() {
  const dir = process.env.BACKUP_DIR?.trim() || path.join(path.dirname(dbPath), "backups");
  const interval = Number(process.env.BACKUP_INTERVAL_HOURS ?? 24);
  const keep = Number(process.env.BACKUP_KEEP ?? 14);
  const extra = Number(process.env.BACKUP_KEEP_EXTRA ?? 10);
  return {
    dir,
    intervalHours: Number.isFinite(interval) && interval >= 0 ? interval : 24,
    keep: Number.isFinite(keep) && keep >= 1 ? Math.floor(keep) : 14,
    keepExtra: Number.isFinite(extra) && extra >= 1 ? Math.floor(extra) : 10,
  };
}

export type BackupKind = "auto" | "manual" | "safety" | "upload";
/** `createdAt` is the date of the data, also for an uploaded copy. */
export type BackupInfo = { name: string; size: number; createdAt: string; kind: BackupKind };

/** File name for a snapshot of the data at `ms`. */
export function backupName(ms: number, kind: BackupKind): string {
  const stamp = new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
  return `tawjihiq-${stamp}${kind === "auto" ? "" : `-${kind}`}.db`;
}

/** Date and kind from a backup file name, or null if it is not one. */
export function parseBackupName(name: string): { createdAt: string; kind: BackupKind } | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const at = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
  if (Number.isNaN(at.getTime())) return null;
  return { createdAt: at.toISOString(), kind: (m[5] as BackupKind | undefined) ?? "auto" };
}

export function backupInfo(name: string): BackupInfo {
  const parsed = parseBackupName(name);
  if (!parsed) throw new Error("Not a backup file name.");
  return { name, size: fs.statSync(path.join(config().dir, name)).size, ...parsed };
}

export const backupDir = () => config().dir;

export function listBackups(): BackupInfo[] {
  const { dir } = config();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => parseBackupName(n))
    .map(backupInfo)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Absolute path of a backup, or null if the name is not a valid backup file. */
export function backupPath(name: string): string | null {
  if (!parseBackupName(name)) return null;
  const file = path.join(config().dir, name);
  return fs.existsSync(file) ? file : null;
}

/** Delete what is over the limit, each kind on its own. */
export function rotateBackups(): void {
  const { dir, keep, keepExtra } = config();
  const all = listBackups();
  const uploads = all
    .filter((b) => b.kind === "upload")
    .map((b) => ({ ...b, sentAt: fs.statSync(path.join(dir, b.name)).mtimeMs }))
    .sort((a, b) => b.sentAt - a.sentAt);
  const over = [
    ...all.filter((b) => b.kind === "auto").slice(keep),
    ...all.filter((b) => b.kind === "manual" || b.kind === "safety").slice(keepExtra),
    ...uploads.slice(KEEP_UPLOADS),
  ];
  for (const old of over) fs.rmSync(path.join(dir, old.name), { force: true });
}

let running: Promise<BackupInfo> | null = null;

/** Create a verified snapshot now (concurrent calls share one run). */
export function createBackup(kind: BackupKind): Promise<BackupInfo> {
  if (running) return running;
  running = (async () => {
    const { dir } = config();
    fs.mkdirSync(dir, { recursive: true });
    // Names are per second: always later than the last copy, so nothing is
    // overwritten and rotation never takes the new one for an old one.
    const last = listBackups().find((b) => b.kind !== "upload");
    const at = Math.max(Date.now(), last ? new Date(last.createdAt).getTime() + 1000 : 0);
    const name = backupName(at, kind);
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
    rotateBackups();
    const info = backupInfo(name);
    console.log(`[backup] created ${name} (${Math.round(info.size / 1024)} KB)`);
    return info;
  })().finally(() => {
    running = null;
  });
  return running;
}

/** Remove half-written files left by a server that was stopped mid-way. */
function cleanLeftovers(): void {
  const { dir } = config();
  if (!fs.existsSync(dir)) return;
  for (const n of fs.readdirSync(dir)) {
    if (/\.partial(-wal|-shm|-journal)?$/.test(n) || /^\.restore-/.test(n)) fs.rmSync(path.join(dir, n), { force: true });
  }
}

/** Start automatic backups: one at startup if the last is too old, then hourly checks. */
export function startBackupSchedule(): void {
  cleanLeftovers();
  const { intervalHours } = config();
  if (intervalHours === 0) {
    console.warn("[backup] automatic backups are disabled (BACKUP_INTERVAL_HOURS=0)");
    return;
  }
  const due = () => {
    // Only automatic copies count: a manual one must not delay the daily one.
    const last = listBackups().find((b) => b.kind === "auto");
    return !last || Date.now() - new Date(last.createdAt).getTime() >= intervalHours * 3_600_000;
  };
  const tick = () => {
    if (!due()) return;
    createBackup("auto").catch((err) => console.error("[backup] automatic backup failed:", err));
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
    const safety = await createBackup("safety");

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
