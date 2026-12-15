// Actions history (audit trail) for the owner and school admins.
//
// Every entry stores a snapshot of who did it and what it touched (names and
// emails at that moment), so the history stays readable even after a user or
// school is deleted. Secrets (passwords, temporary passwords, message bodies)
// are never recorded. Logging must never break the action itself.

import { randomUUID } from "crypto";
import { db } from "../db";

db.exec(`
  CREATE TABLE IF NOT EXISTS audit_log (
    id            TEXT PRIMARY KEY,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    actor_id      TEXT,
    actor_name    TEXT,
    actor_email   TEXT,
    actor_role    TEXT NOT NULL,
    school_id     TEXT,
    school_name   TEXT,
    action        TEXT NOT NULL,
    target_type   TEXT,
    target_id     TEXT,
    target_label  TEXT,
    details       TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_log_school ON audit_log(school_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor_id, created_at);
`);

export type AuditAction =
  | "auth.login"
  | "auth.password_change"
  | "school.create"
  | "school.update"
  | "school.delete"
  | "admin.create"
  | "admin.update"
  | "admin.delete"
  | "student.delete"
  | "student.remove"
  | "invitation.replace"
  | "password.issue"
  | "password.dismiss"
  | "support.message"
  | "backup.create"
  | "backup.download"
  | "backup.restore"
  | "backup.restore_school"
  | "backup.upload";

export type AuditEntryInput = {
  action: AuditAction;
  schoolId?: string | null;
  /** Use when the school no longer exists (e.g. after deleting it). */
  schoolName?: string | null;
  targetType?: "school" | "admin" | "student" | "invitation" | "request" | "account";
  targetId?: string | null;
  targetLabel?: string | null;
  /** Small, non-secret context: changed fields, plan, seats… */
  details?: Record<string, unknown>;
};

export type AuditEntry = {
  id: string;
  createdAt: string;
  actorId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  actorRole: string;
  schoolId: string | null;
  schoolName: string | null;
  action: AuditAction;
  targetType: string | null;
  targetId: string | null;
  targetLabel: string | null;
  details: Record<string, unknown> | null;
};

const SECRET_KEYS = /pass|secret|token|code_enc|body/i;

function scrub(details?: Record<string, unknown>): string | null {
  if (!details) return null;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (SECRET_KEYS.test(k) && k !== "passwordChanged") continue;
    clean[k] = v;
  }
  return Object.keys(clean).length ? JSON.stringify(clean) : null;
}

/** Record one action. Never throws. */
export function logAction(actorId: string, entry: AuditEntryInput): void {
  try {
    const actor = db
      .prepare("SELECT name, email, role FROM users WHERE id = ?")
      .get(actorId) as { name: string | null; email: string | null; role: string | null } | undefined;
    if (!actor || (actor.role !== "owner" && actor.role !== "admin")) return;
    const schoolName =
      entry.schoolName ??
      (entry.schoolId
        ? ((db.prepare("SELECT name FROM schools WHERE id = ?").get(entry.schoolId) as { name: string } | undefined)?.name ?? null)
        : null);
    db.prepare(`
      INSERT INTO audit_log (id, actor_id, actor_name, actor_email, actor_role, school_id, school_name, action, target_type, target_id, target_label, details)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      actorId,
      actor.name,
      actor.email,
      actor.role,
      entry.schoolId ?? null,
      schoolName,
      entry.action,
      entry.targetType ?? null,
      entry.targetId ?? null,
      entry.targetLabel ?? null,
      scrub(entry.details)
    );
  } catch (err) {
    console.warn("[audit] could not record action:", err instanceof Error ? err.message : err);
  }
}

type Row = {
  id: string; created_at: string; actor_id: string | null; actor_name: string | null; actor_email: string | null;
  actor_role: string; school_id: string | null; school_name: string | null; action: AuditAction;
  target_type: string | null; target_id: string | null; target_label: string | null; details: string | null;
};

function toEntry(r: Row): AuditEntry {
  let details: Record<string, unknown> | null = null;
  try { details = r.details ? JSON.parse(r.details) : null; } catch { details = null; }
  return {
    id: r.id, createdAt: r.created_at, actorId: r.actor_id, actorName: r.actor_name, actorEmail: r.actor_email,
    actorRole: r.actor_role, schoolId: r.school_id, schoolName: r.school_name, action: r.action,
    targetType: r.target_type, targetId: r.target_id, targetLabel: r.target_label, details,
  };
}

/** Newest first, keyset-paginated by created_at. */
export function listAudit(filter: { schoolId?: string; role?: string; before?: string; limit?: number }): { entries: AuditEntry[]; nextBefore: string | null } {
  const limit = Math.min(Math.max(Math.floor(filter.limit ?? 50), 1), 100);
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.schoolId) { where.push("school_id = ?"); params.push(filter.schoolId); }
  if (filter.role === "owner" || filter.role === "admin") { where.push("actor_role = ?"); params.push(filter.role); }
  if (filter.before) { where.push("created_at < ?"); params.push(filter.before); }
  const rows = db.prepare(`
    SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY created_at DESC, id DESC LIMIT ?
  `).all(...params, limit + 1) as Row[];
  const page = rows.slice(0, limit).map(toEntry);
  return { entries: page, nextBefore: rows.length > limit ? page[page.length - 1].createdAt : null };
}
