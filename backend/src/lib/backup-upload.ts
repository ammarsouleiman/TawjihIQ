// Receive a backup the owner downloaded earlier, so it can be restored again
// (for example after the server's storage was lost).
//
// The file is written aside and must pass every check before it joins the list:
// a real SQLite file, intact, only plain tables and indexes (no triggers, views
// or virtual tables), the TawjihIQ tables, valid references and an owner account.

import Database from "better-sqlite3";
import { randomUUID } from "crypto";
import { Request } from "express";
import fs from "fs";
import path from "path";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { BackupInfo, backupDir, backupInfo, backupName, parseBackupName, rotateBackups } from "./backup";

const MAX_BYTES = (Number(process.env.BACKUP_UPLOAD_MAX_MB) || 500) * 1024 * 1024;
const HEADER = Buffer.from("SQLite format 3\0", "latin1");
const REQUIRED: Record<string, string[]> = {
  users: ["id", "name", "email", "password_hash", "role", "school_id", "profile", "created_at"],
  schools: ["id", "name", "code", "plan", "seats"],
  school_invitations: ["id", "school_id", "code", "status", "used_by_user_id"],
};

export class UploadError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
const invalid = (why: string) => new UploadError(`This file is not a valid TawjihIQ backup: ${why}.`, 400);

/** Check the file and return the date of its data (used if its name has no date). */
function inspect(file: string): number {
  const head = Buffer.alloc(HEADER.length);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!head.equals(HEADER)) throw invalid("it is not a database file");

  let source: InstanceType<typeof Database> | null = null;
  try {
    const opened = new Database(file, { fileMustExist: true });
    source = opened;
    opened.pragma("trusted_schema = OFF");
    opened.pragma("journal_mode = DELETE"); // one self-contained file
    if (opened.pragma("quick_check", { simple: true }) !== "ok") throw invalid("it is damaged");
    const objects = opened.prepare("SELECT type, sql FROM sqlite_master").all() as { type: string; sql: string | null }[];
    if (objects.some((o) => !["table", "index"].includes(o.type) || /^\s*CREATE\s+VIRTUAL/i.test(o.sql ?? ""))) {
      throw invalid("it contains unexpected content");
    }
    for (const [table, columns] of Object.entries(REQUIRED)) {
      const found = new Set((opened.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name));
      if (columns.some((c) => !found.has(c))) throw invalid("some data is missing");
    }
    if (opened.prepare("PRAGMA foreign_key_check").all().length) throw invalid("its data is inconsistent");
    if (!opened.prepare("SELECT 1 FROM users WHERE role = 'owner'").get()) throw invalid("it has no owner account");

    const dates = [opened.prepare("SELECT MAX(created_at) AS at FROM users").get() as { at: string | null }];
    if (opened.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'").get()) {
      dates.push(opened.prepare("SELECT MAX(created_at) AS at FROM audit_log").get() as { at: string | null });
    }
    // SQLite's datetime('now') is UTC without saying so.
    const times = dates
      .map((d) => (d.at ? Date.parse(/[TZ]/.test(d.at) ? d.at : `${d.at.replace(" ", "T")}Z`) : NaN))
      .filter((ms) => Number.isFinite(ms) && ms <= Date.now());
    return times.length ? Math.max(...times) : Date.now();
  } catch (err) {
    if (err instanceof UploadError) throw err;
    throw invalid("it cannot be read");
  } finally {
    source?.close();
  }
}

export async function receiveBackup(req: Request, originalName: string): Promise<BackupInfo> {
  if (Number(req.headers["content-length"] ?? 0) > MAX_BYTES) {
    req.resume();
    throw new UploadError("This file is too large.", 413);
  }
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const partial = path.join(dir, `.upload-${randomUUID()}.partial`);
  try {
    let size = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        if (size > MAX_BYTES) done(new UploadError("This file is too large.", 413));
        else done(null, chunk);
      },
    });
    await pipeline(req, limit, fs.createWriteStream(partial));
    const dataDate = inspect(partial);
    // Browsers rename a second download to "name (1).db": ignore that part.
    const named = parseBackupName(originalName.trim().replace(/\s*\(\d+\)(?=\.db$)/, ""));
    const namedMs = named ? Date.parse(named.createdAt) : NaN;
    const at = Number.isFinite(namedMs) && namedMs <= Date.now() ? namedMs : dataDate;
    const name = backupName(at, "upload");
    fs.renameSync(partial, path.join(dir, name));
    rotateBackups();
    const info = backupInfo(name);
    console.log(`[backup] received ${name} (${Math.round(info.size / 1024)} KB)`);
    return info;
  } finally {
    for (const end of ["", "-wal", "-shm", "-journal"]) fs.rmSync(`${partial}${end}`, { force: true });
  }
}

/** The file's name as sent by the browser (URL-encoded); only used to read its date. */
export function uploadName(header: string | undefined): string {
  try {
    return decodeURIComponent(header ?? "");
  } catch {
    return "";
  }
}
