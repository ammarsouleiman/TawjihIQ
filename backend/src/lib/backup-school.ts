// Restore ONE school from a backup, leaving every other school untouched.
//
// What goes back to the chosen date:
//   - the school's students and admins: name, profile, recommendations, plan, chat…
//   - accounts deleted or detached since then come back, with their invitation
//   - a school deleted since then is re-created with its invitations
// What is never rolled back:
//   - accounts that joined after the backup (kept as they are)
//   - sign-in details of accounts that still exist (nobody is locked out)
//   - an existing school's name, plan and seats (today's agreement)
//   - AI usage counters (real cost), support messages and the activity log
// People who now belong to another school, or whose email is used by a newer
// account, are skipped and reported.

import Database from "better-sqlite3";
import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { db } from "../db";
import { BackupInfo, backupPath, createBackup, listBackups } from "./backup";
import { syncSchoolInvitations } from "./invitations";

type Snapshot = InstanceType<typeof Database>;
type Row = Record<string, unknown>;
type UserRow = Row & { id: string; name: string; email: string; role: string; school_id: string | null };

export type BackupSchool = { id: string; name: string; students: number; admins: number };
export type BackupWithSchools = BackupInfo & { schools: BackupSchool[] };

export type SchoolAccount = { id: string; name: string; email: string; role: "student" | "admin" };
export type SchoolRestorePreview = {
  /** `deleted`: removed since the backup, so it will be re-created. */
  school: { id: string; name: string; deleted: boolean };
  /** Existing accounts whose data differs and goes back to the backup. */
  changed: number;
  /** Existing accounts that are already identical to the backup. */
  same: number;
  /** Accounts deleted or removed from the school since then. */
  returning: SchoolAccount[];
  /** Accounts that joined after the backup: not touched. */
  keptNewer: number;
  skipped: (SchoolAccount & { reason: "moved" | "email" })[];
  seats: number;
  /** Students in the school now; returning students are added to this. */
  studentsNow: number;
};
export type SchoolRestoreResult = {
  restoredFrom: string;
  safetyBackup: string;
  schoolId: string;
  schoolName: string;
  updated: number;
  returned: number;
  skipped: number;
};

export class SchoolNotInBackupError extends Error {}

// Columns that keep today's value for accounts that still exist.
const KEEP_LIVE = new Set(["id", "email", "password_hash", "must_change_password", "temp_password_expires_at", "role", "created_at"]);

const columnsOf = (source: Snapshot, table: string) =>
  (source.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
const hasTable = (source: Snapshot, table: string) =>
  !!source.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);

/** Insert a snapshot row, using only the columns both databases have. */
function insertRow(snap: Snapshot, table: string, row: Row, mode: "INSERT" | "INSERT OR IGNORE" = "INSERT"): number {
  const known = new Set(columnsOf(snap, table));
  const cols = columnsOf(db, table).filter((c) => known.has(c));
  return db
    .prepare(`${mode} INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .run(...cols.map((c) => row[c] ?? null)).changes;
}

// ---- Which schools each backup holds ----------------------------------------
const summaries = new Map<string, BackupSchool[]>();

function schoolsIn(backup: BackupInfo): BackupSchool[] {
  const key = `${backup.name}|${backup.createdAt}`;
  const known = summaries.get(key);
  if (known) return known;
  const file = backupPath(backup.name);
  if (!file) return [];
  try {
    const snap = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const schools = snap.prepare(`
        SELECT s.id, s.name,
               (SELECT COUNT(*) FROM users u WHERE u.school_id = s.id AND u.role = 'student') AS students,
               (SELECT COUNT(*) FROM users u WHERE u.school_id = s.id AND u.role = 'admin')   AS admins
          FROM schools s ORDER BY s.name
      `).all() as BackupSchool[];
      summaries.set(key, schools);
      return schools;
    } finally {
      snap.close();
    }
  } catch (err) {
    console.warn(`[backup] could not read the schools in ${backup.name}:`, err instanceof Error ? err.message : err);
    return [];
  }
}

export const withSchools = (backup: BackupInfo): BackupWithSchools => ({ ...backup, schools: schoolsIn(backup) });

export function listBackupsWithSchools(): BackupWithSchools[] {
  const backups = listBackups();
  const current = new Set(backups.map((b) => `${b.name}|${b.createdAt}`));
  for (const key of [...summaries.keys()]) if (!current.has(key)) summaries.delete(key);
  return backups.map(withSchools);
}

// ---- Compare the backup with today's data -----------------------------------
type Plan = {
  schoolRow: Row & { id: string; name: string };
  deleted: boolean;
  update: { row: UserRow; differs: boolean }[];
  returning: { row: UserRow; exists: boolean }[];
  skipped: { row: UserRow; reason: "moved" | "email" }[];
  keptNewer: number;
};

const account = (row: UserRow): SchoolAccount => ({
  id: row.id,
  name: row.name,
  email: row.email,
  role: row.role === "admin" ? "admin" : "student",
});

function plan(snap: Snapshot, schoolId: string): Plan {
  const schoolRow = snap.prepare("SELECT * FROM schools WHERE id = ?").get(schoolId) as Plan["schoolRow"] | undefined;
  if (!schoolRow) throw new SchoolNotInBackupError("This school is not in that backup.");
  const members = snap
    .prepare("SELECT * FROM users WHERE school_id = ? AND role IN ('student', 'admin') ORDER BY role, name")
    .all(schoolId) as UserRow[];
  const liveById = db.prepare("SELECT * FROM users WHERE id = ?");
  const liveByEmail = db.prepare("SELECT id FROM users WHERE email = ? COLLATE NOCASE");
  const result: Plan = {
    schoolRow,
    deleted: !db.prepare("SELECT 1 FROM schools WHERE id = ?").get(schoolId),
    update: [],
    returning: [],
    skipped: [],
    keptNewer: 0,
  };
  for (const row of members) {
    const live = liveById.get(row.id) as UserRow | undefined;
    if (!live) {
      if (liveByEmail.get(row.email)) result.skipped.push({ row, reason: "email" });
      else result.returning.push({ row, exists: false });
    } else if (live.role === "owner" || (live.school_id && live.school_id !== schoolId)) {
      result.skipped.push({ row, reason: "moved" });
    } else if (!live.school_id) {
      result.returning.push({ row, exists: true });
    } else {
      const differs = Object.keys(row).some((c) => !KEEP_LIVE.has(c) && c in live && live[c] !== row[c]);
      result.update.push({ row, differs });
    }
  }
  const ids = new Set(members.map((m) => m.id));
  const now = db.prepare("SELECT id FROM users WHERE school_id = ?").all(schoolId) as { id: string }[];
  result.keptNewer = now.filter((u) => !ids.has(u.id)).length;
  return result;
}

/** What restoring this school would do, without changing anything. */
export function previewSchoolRestore(name: string, schoolId: string): SchoolRestorePreview {
  const file = backupPath(name);
  if (!file) throw new Error("Backup not found.");
  const snap = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const p = plan(snap, schoolId);
    const live = db.prepare(`
      SELECT s.name, s.seats, (SELECT COUNT(*) FROM users u WHERE u.school_id = s.id AND u.role = 'student') AS students
        FROM schools s WHERE s.id = ?
    `).get(schoolId) as { name: string; seats: number; students: number } | undefined;
    return {
      school: { id: schoolId, name: live?.name ?? p.schoolRow.name, deleted: p.deleted },
      changed: p.update.filter((u) => u.differs).length,
      same: p.update.filter((u) => !u.differs).length,
      returning: p.returning.map((r) => account(r.row)),
      keptNewer: p.keptNewer,
      skipped: p.skipped.map((s) => ({ ...account(s.row), reason: s.reason })),
      seats: live?.seats ?? Number(p.schoolRow.seats),
      studentsNow: live?.students ?? 0,
    };
  } finally {
    snap.close();
  }
}

// ---- Restore ------------------------------------------------------------------
/** Give a returning student their invitation back, so seats are counted correctly. */
function relinkInvitation(snap: Snapshot, schoolId: string, userId: string) {
  const activate = db.prepare(`
    UPDATE school_invitations
       SET status = 'activated', used_by_user_id = ?, used_at = COALESCE(used_at, datetime('now')),
           revoked_at = NULL, reserved_token = NULL, reserved_email = NULL, reserved_until = NULL
     WHERE id = ?
  `);
  const held = db.prepare("SELECT id, school_id FROM school_invitations WHERE used_by_user_id = ?").get(userId) as
    | { id: string; school_id: string }
    | undefined;
  if (held?.school_id === schoolId) {
    activate.run(userId, held.id);
    return;
  }
  // A leftover from another school they have since left (one invitation per person).
  if (held) db.prepare("UPDATE school_invitations SET used_by_user_id = NULL WHERE id = ?").run(held.id);

  const old = snap
    .prepare("SELECT * FROM school_invitations WHERE school_id = ? AND used_by_user_id = ?")
    .get(schoolId, userId) as (Row & { id: string }) | undefined;
  if (old) {
    const live = db.prepare("SELECT used_by_user_id AS usedBy FROM school_invitations WHERE id = ?").get(old.id) as
      | { usedBy: string | null }
      | undefined;
    const usable = live ? !live.usedBy : insertRow(snap, "school_invitations", old, "INSERT OR IGNORE") > 0;
    if (usable) {
      activate.run(userId, old.id);
      return;
    }
  }
  db.prepare(`
    INSERT INTO school_invitations (id, school_id, code, status, used_by_user_id, used_at)
    VALUES (?, ?, ?, 'activated', ?, datetime('now'))
  `).run(randomUUID(), schoolId, `LEGACY-${randomUUID()}`, userId);
}

/**
 * Restore one school. A full backup of today's data is made first, and all
 * changes happen in ONE transaction: it fully succeeds or nothing changes.
 * `exclude` holds returning accounts the owner chose not to bring back.
 */
export async function restoreSchool(name: string, schoolId: string, exclude: string[] = []): Promise<SchoolRestoreResult> {
  const source = backupPath(name);
  if (!source) throw new Error("Backup not found.");
  // Work on a private copy: the safety backup below may rotate the source away.
  const work = path.join(path.dirname(source), `.restore-${randomUUID()}.db`);
  fs.copyFileSync(source, work);
  let opened: Snapshot | null = null;
  try {
    const snap = new Database(work, { readonly: true, fileMustExist: true });
    opened = snap;
    const check = snap.pragma("quick_check", { simple: true });
    if (check !== "ok") throw new Error(`The backup failed its integrity check: ${String(check)}`);
    plan(snap, schoolId); // refuse early, before making the safety copy

    const safety = await createBackup("safety");
    const left = new Set(exclude);
    let updated = 0;
    let returned = 0;
    let skipped = 0;
    let schoolName = "";

    db.transaction(() => {
      // Compared again here: data may have changed since the preview.
      const p = plan(snap, schoolId);
      skipped = p.skipped.length;

      if (p.deleted) {
        const codeTaken = p.schoolRow.code && db.prepare("SELECT 1 FROM schools WHERE code = ?").get(p.schoolRow.code);
        insertRow(snap, "schools", codeTaken ? { ...p.schoolRow, code: null } : p.schoolRow);
        const invitations = snap.prepare("SELECT * FROM school_invitations WHERE school_id = ?").all(schoolId) as Row[];
        for (const i of invitations) {
          // Used ones are linked again below, when their student returns.
          const status = i.status === "activated" ? "revoked" : i.status === "reserved" ? "available" : i.status;
          insertRow(
            snap,
            "school_invitations",
            { ...i, status, used_by_user_id: null, reserved_token: null, reserved_email: null, reserved_until: null },
            "INSERT OR IGNORE"
          );
        }
      }

      const snapCols = new Set(columnsOf(snap, "users"));
      const cols = columnsOf(db, "users").filter((c) => snapCols.has(c) && !KEEP_LIVE.has(c));
      const update = db.prepare(`UPDATE users SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`);
      const goBack = (row: UserRow) => update.run(...cols.map((c) => row[c] ?? null), row.id);

      for (const { row, differs } of p.update) {
        if (!differs) continue;
        goBack(row);
        updated++;
      }
      for (const { row, exists } of p.returning) {
        if (left.has(row.id)) continue;
        if (exists) {
          goBack(row);
        } else {
          insertRow(snap, "users", row);
          if (hasTable(snap, "user_notifications")) {
            const notes = snap.prepare("SELECT * FROM user_notifications WHERE user_id = ?").all(row.id) as Row[];
            for (const n of notes) insertRow(snap, "user_notifications", n, "INSERT OR IGNORE");
          }
        }
        if (row.role === "student") relinkInvitation(snap, schoolId, row.id);
        returned++;
      }

      // Messages lost with a deleted school or admin come back; newer ones stay.
      if (hasTable(snap, "support_messages")) {
        const userExists = db.prepare("SELECT 1 FROM users WHERE id = ?");
        const relink = db.prepare("UPDATE support_messages SET sender_id = ? WHERE id = ? AND sender_id IS NULL");
        const messages = snap.prepare("SELECT * FROM support_messages WHERE school_id = ?").all(schoolId) as (Row & {
          id: string;
          sender_id: string | null;
        })[];
        for (const m of messages) {
          const sender = m.sender_id && userExists.get(m.sender_id) ? m.sender_id : null;
          insertRow(snap, "support_messages", { ...m, sender_id: sender }, "INSERT OR IGNORE");
          if (sender) relink.run(sender, m.id);
        }
      }

      const school = db.prepare("SELECT name, seats FROM schools WHERE id = ?").get(schoolId) as { name: string; seats: number };
      schoolName = school.name;
      syncSchoolInvitations(schoolId, school.seats);
      const broken = db.prepare("PRAGMA foreign_key_check").all();
      if (broken.length) throw new Error(`The restore would leave ${broken.length} broken references; nothing was changed.`);
    })();

    console.log(`[backup] restored school ${schoolId} from ${name} (${updated} updated, ${returned} returned); previous state saved as ${safety.name}`);
    return { restoredFrom: name, safetyBackup: safety.name, schoolId, schoolName, updated, returned, skipped };
  } finally {
    opened?.close();
    for (const f of [work, `${work}-wal`, `${work}-shm`, `${work}-journal`]) fs.rmSync(f, { force: true });
  }
}
