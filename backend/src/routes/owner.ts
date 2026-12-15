import { allowanceFrom, monthlyAiUsage, monthlyAllowanceUse } from "../lib/ai-usage";
import bcrypt from "bcryptjs";
import { backupPath, createBackup, restoreBackup } from "../lib/backup";
import { listBackupsWithSchools, previewSchoolRestore, restoreSchool, SchoolNotInBackupError, withSchools } from "../lib/backup-school";
import { receiveBackup, UploadError, uploadName } from "../lib/backup-upload";
import { listAudit, logAction } from "../lib/audit";
import { normalizeName, personNameError } from "../lib/validation";
import { randomUUID } from "crypto";
import { Request, Router } from "express";
import { db } from "../db";
import { listSchoolInvitations, replaceInvitation, syncSchoolInvitations } from "../lib/invitations";
import { addSupportMessage, listSupportMessages, markSupportRead } from "../lib/support";
import { authUser, parseProfile, passwordPolicyError } from "./auth";
import { planSnapshot } from "../lib/plan";

export const ownerRouter = Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COMPLETION_FIELDS = [
  "fullName", "age", "country", "educationLevel", "gpa", "favoriteSubjects",
  "interests", "fields", "workStyle", "skills", "personality",
];

type OwnerStudentRow = {
  id: string;
  name: string;
  email: string;
  profile: string | null;
  school_id: string | null;
  school_name: string | null;
  created_at: string;
};

function profileCompletion(profile: Record<string, unknown>): number {
  const filled = COMPLETION_FIELDS.filter((key) => {
    const value = profile[key];
    if (value == null) return false;
    if (typeof value === "string") return value.trim() !== "";
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "object") return Object.keys(value as object).length > 0;
    return true;
  }).length;
  return Math.round((filled / COMPLETION_FIELDS.length) * 100);
}

function recommendationMajors(profile: Record<string, unknown>): { name?: string }[] {
  const byLang = profile.recommendationsByLang;
  if (!byLang || typeof byLang !== "object") return [];
  const map = byLang as Record<string, { majors?: { name?: string }[] }>;
  const base = profile.recommendationsBaseLang;
  const recommendations = (typeof base === "string" ? map[base] : undefined) ?? map.en ?? map.ar ?? map.fr;
  return Array.isArray(recommendations?.majors) ? recommendations.majors : [];
}

function publicStudent(row: OwnerStudentRow) {
  const profile = parseProfile(row.profile);
  const majors = recommendationMajors(profile);
  const plan = planSnapshot(profile);
  const text = (key: string) => typeof profile[key] === "string" ? String(profile[key]) : "";
  return {
    id: row.id,
    name: text("fullName") || row.name,
    email: row.email,
    schoolId: row.school_id,
    schoolName: row.school_name,
    country: text("country"),
    city: text("city"),
    educationLevel: text("educationLevel"),
    currentMajor: text("currentMajor"),
    completion: profileCompletion(profile),
    hasPlan: plan.hasPlan,
    readiness: plan.primary?.readiness ?? null,
    hasRecommendations: majors.length > 0,
    topMajor: typeof majors[0]?.name === "string" ? majors[0].name : null,
    createdAt: row.created_at,
  };
}

// Verified company owner, or null (caller returns 403).
function requireOwner(req: Request) {
  const user = authUser(req);
  if (!user || user.role !== "owner") return null;
  return user;
}

// A short, human-friendly, unambiguous school code (no 0/O/1/I).
function generateCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = "";
    for (let i = 0; i < 6; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
    const taken = db.prepare("SELECT id FROM schools WHERE code = ?").get(code);
    if (!taken) return code;
  }
  return randomUUID().slice(0, 6).toUpperCase();
}

// GET /api/owner/overview  — aggregate stats across all schools.
ownerRouter.get("/overview", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const totalSchools = (db.prepare("SELECT COUNT(*) AS c FROM schools").get() as { c: number }).c;
  const totalStudents = (db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'student' AND school_id IS NOT NULL").get() as { c: number }).c;
  const totalAdmins = (db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get() as { c: number }).c;
  const totalSeats = (db.prepare("SELECT COALESCE(SUM(seats), 0) AS s FROM schools").get() as { s: number }).s;

  // AI use this month (lib/ai-usage.ts): the real cost behind each student.
  const usage = monthlyAiUsage();
  const ai = { month: usage.month, dailyLimit: usage.dailyLimit, chatDaily: usage.chatDaily, monthlyScholarships: usage.monthlyScholarships, monthlyPlans: usage.monthlyPlans, pricesSet: usage.pricesSet, ...usage.total };

  return res.json({ totalSchools, totalStudents, totalAdmins, totalSeats, ai });
});

// GET /api/owner/schools  — all schools with student & admin counts.
ownerRouter.get("/schools", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const rows = db
    .prepare(
      `SELECT s.id, s.name, s.code, s.plan, s.seats, s.created_at,
              s.support_email AS supportEmail, s.support_phone AS supportPhone,
              (SELECT COUNT(*) FROM users u WHERE u.school_id = s.id AND u.role = 'student') AS students,
              (SELECT COUNT(*) FROM users u WHERE u.school_id = s.id AND u.role = 'admin')   AS admins
         FROM schools s
        ORDER BY s.created_at DESC`
    )
    .all() as {
    id: string;
    name: string;
    code: string | null;
    plan: string;
    seats: number;
    created_at: string;
    students: number;
    admins: number;
    supportEmail: string | null;
    supportPhone: string | null;
  }[];

  const usage = monthlyAiUsage();
  const schools = rows.map((row) => {
    const ai = usage.bySchool.get(row.id) ?? usage.empty;
    return { ...row, ai: { requests: ai.requests, students: ai.students, costUsd: ai.costUsd } };
  });
  return res.json({ schools });
});

// GET /api/owner/students?schoolId=... — searchable roster data for the owner.
ownerRouter.get("/students", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const schoolId = String(req.query.schoolId ?? "").trim();
  const sql = `SELECT u.id, u.name, u.email, u.profile, u.school_id, u.created_at,
                      s.name AS school_name
                 FROM users u
            LEFT JOIN schools s ON s.id = u.school_id
                WHERE u.role = 'student'${schoolId ? " AND u.school_id = ?" : ""}
             ORDER BY u.created_at DESC`;
  const rows = (schoolId ? db.prepare(sql).all(schoolId) : db.prepare(sql).all()) as OwnerStudentRow[];
  const aiUse = monthlyAllowanceUse();
  return res.json({ students: rows.map((row) => ({ ...publicStudent(row), allowance: allowanceFrom(aiUse.get(row.id)) })) });
});

// DELETE /api/owner/students/:id — permanently remove a student account.
ownerRouter.delete("/students/:id", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const student = db.prepare("SELECT school_id AS schoolId, name, email FROM users WHERE id = ? AND role = 'student'").get(req.params.id) as { schoolId: string | null; name: string | null; email: string | null } | undefined;
  if (student?.schoolId) {
    db.prepare("UPDATE school_invitations SET status = 'revoked', revoked_at = datetime('now') WHERE used_by_user_id = ?").run(req.params.id);
  }
  const result = db.prepare("DELETE FROM users WHERE id = ? AND role = 'student'").run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: "Student not found." });
  logAction(owner.id, { action: "student.delete", schoolId: student?.schoolId, targetType: "student", targetId: req.params.id, targetLabel: student?.name || student?.email || null, details: { email: student?.email ?? null } });
  if (student?.schoolId) {
    const school = db.prepare("SELECT seats FROM schools WHERE id = ?").get(student.schoolId) as { seats: number } | undefined;
    if (school) syncSchoolInvitations(student.schoolId, school.seats);
  }
  return res.json({ ok: true });
});

// POST /api/owner/schools  { name, plan?, seats? }  — create a school + code.
ownerRouter.post("/schools", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const name = String(req.body?.name ?? "").trim();
  const plan = String(req.body?.plan ?? "trial").trim() || "trial";
  const seatsRaw = Number(req.body?.seats);
  const seats = Number.isFinite(seatsRaw) && seatsRaw > 0 ? Math.floor(seatsRaw) : 50;
  if (!name) return res.status(400).json({ error: "School name is required." });

  const id = randomUUID();
  const code = generateCode();
  db.prepare(
    "INSERT INTO schools (id, name, code, plan, seats) VALUES (?, ?, ?, ?, ?)"
  ).run(id, name, code, plan, seats);
  syncSchoolInvitations(id, seats);
  logAction(owner.id, { action: "school.create", schoolId: id, targetType: "school", targetId: id, targetLabel: name, details: { plan, seats, code } });

  return res.status(201).json({ school: { id, name, code, plan, seats, students: 0, admins: 0, supportEmail: null, supportPhone: null } });
});

// POST /api/owner/schools/:id/admin  { name, email, password }  — create a
// school admin bound to that school.
ownerRouter.post("/schools/:id/admin", async (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const schoolId = req.params.id;
  const name = normalizeName(req.body?.name);
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");

  if (!name || !email || !password) {
    return res.status(400).json({ error: "Name, email and password are required." });
  }
  const nameError = personNameError(name);
  if (nameError) return res.status(400).json({ error: nameError });
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }
  const policyError = passwordPolicyError(password);
  if (policyError) return res.status(400).json({ error: policyError });

  const school = db.prepare("SELECT id FROM schools WHERE id = ?").get(schoolId);
  if (!school) return res.status(404).json({ error: "School not found." });

  const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
  if (existing) {
    return res.status(409).json({ error: "An account with this email already exists." });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const id = randomUUID();
  db.prepare(
    "INSERT INTO users (id, name, email, password_hash, role, school_id) VALUES (?, ?, ?, ?, 'admin', ?)"
  ).run(id, name, email, passwordHash, schoolId);
  logAction(owner.id, { action: "admin.create", schoolId, targetType: "admin", targetId: id, targetLabel: name, details: { email } });

  return res.status(201).json({ admin: { id, name, email } });
});

// GET /api/owner/schools/:id/admins  — the school's admin accounts.
ownerRouter.get("/schools/:id/admins", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const admins = db
    .prepare(
      "SELECT id, name, email, created_at FROM users WHERE school_id = ? AND role = 'admin' ORDER BY created_at ASC"
    )
    .all(req.params.id) as { id: string; name: string; email: string; created_at: string }[];

  return res.json({ admins });
});

ownerRouter.get("/schools/:id/invitations", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  const school = db.prepare("SELECT id FROM schools WHERE id = ?").get(req.params.id);
  if (!school) return res.status(404).json({ error: "School not found." });
  return res.json({ invitations: listSchoolInvitations(req.params.id) });
});

ownerRouter.post("/schools/:id/invitations/:invitationId/replace", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  const invitation = replaceInvitation(req.params.id, req.params.invitationId);
  if (!invitation) return res.status(400).json({ error: "Only unused invitations can be replaced." });
  logAction(owner.id, { action: "invitation.replace", schoolId: req.params.id, targetType: "invitation", targetId: req.params.invitationId });
  return res.status(201).json({ invitation });
});

// PATCH /api/owner/admins/:id  { name?, email?, password? }  — edit an admin.
ownerRouter.patch("/admins/:id", async (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const adminId = req.params.id;
  const row = db
    .prepare("SELECT id, name, email, password_hash FROM users WHERE id = ? AND role = 'admin'")
    .get(adminId) as { id: string; name: string; email: string; password_hash: string } | undefined;
  if (!row) return res.status(404).json({ error: "Admin not found." });

  let nextName = row.name;
  let nextEmail = row.email;
  let nextHash = row.password_hash;

  if (req.body?.name !== undefined) {
    const name = normalizeName(req.body.name);
    const nameError = personNameError(name);
    if (nameError) return res.status(400).json({ error: nameError });
    nextName = name;
  }
  if (req.body?.email !== undefined) {
    const email = String(req.body.email).trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Please enter a valid email address." });
    if (email !== row.email) {
      const taken = db.prepare("SELECT id FROM users WHERE email = ? AND id != ?").get(email, adminId);
      if (taken) return res.status(409).json({ error: "An account with this email already exists." });
    }
    nextEmail = email;
  }
  const password = String(req.body?.password ?? "");
  if (password) {
    const policyError = passwordPolicyError(password);
    if (policyError) return res.status(400).json({ error: policyError });
    nextHash = await bcrypt.hash(password, 10);
  }

  db.prepare("UPDATE users SET name = ?, email = ?, password_hash = ? WHERE id = ?").run(
    nextName,
    nextEmail,
    nextHash,
    adminId
  );
  const changes: Record<string, [string, string]> = {};
  if (nextName !== row.name) changes.name = [row.name, nextName];
  if (nextEmail !== row.email) changes.email = [row.email, nextEmail];
  const adminSchool = db.prepare("SELECT school_id AS schoolId FROM users WHERE id = ?").get(adminId) as { schoolId: string | null } | undefined;
  if (Object.keys(changes).length || nextHash !== row.password_hash) {
    logAction(owner.id, { action: "admin.update", schoolId: adminSchool?.schoolId, targetType: "admin", targetId: adminId, targetLabel: nextName, details: { changes, passwordChanged: nextHash !== row.password_hash } });
  }
  return res.json({ admin: { id: adminId, name: nextName, email: nextEmail } });
});

// DELETE /api/owner/admins/:id  — remove an admin account.
ownerRouter.delete("/admins/:id", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const adminRow = db.prepare("SELECT name, email, school_id AS schoolId FROM users WHERE id = ? AND role = 'admin'").get(req.params.id) as { name: string | null; email: string | null; schoolId: string | null } | undefined;
  const result = db.prepare("DELETE FROM users WHERE id = ? AND role = 'admin'").run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: "Admin not found." });
  logAction(owner.id, { action: "admin.delete", schoolId: adminRow?.schoolId, targetType: "admin", targetId: req.params.id, targetLabel: adminRow?.name || adminRow?.email || null, details: { email: adminRow?.email ?? null } });
  return res.json({ ok: true });
});

// PATCH /api/owner/schools/:id — edit school, plan, capacity or support info.
ownerRouter.patch("/schools/:id", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const schoolId = req.params.id;
  const row = db
    .prepare("SELECT id, name, code, plan, seats, support_email AS supportEmail, support_phone AS supportPhone FROM schools WHERE id = ?")
    .get(schoolId) as { id: string; name: string; code: string | null; plan: string; seats: number; supportEmail: string | null; supportPhone: string | null } | undefined;
  if (!row) return res.status(404).json({ error: "School not found." });

  let nextName = row.name;
  let nextPlan = row.plan;
  let nextSeats = row.seats;
  let nextSupportEmail = row.supportEmail;
  let nextSupportPhone = row.supportPhone;
  if (req.body?.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name) return res.status(400).json({ error: "School name is required." });
    nextName = name;
  }
  if (req.body?.plan !== undefined) {
    nextPlan = String(req.body.plan).trim() || row.plan;
  }
  if (req.body?.seats !== undefined) {
    const seats = Number(req.body.seats);
    if (Number.isFinite(seats) && seats > 0) nextSeats = Math.floor(seats);
  }
  if (req.body?.supportEmail !== undefined) {
    const email = String(req.body.supportEmail ?? "").trim().toLowerCase();
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: "Please enter a valid support email." });
    nextSupportEmail = email || null;
  }
  if (req.body?.supportPhone !== undefined) {
    const phone = String(req.body.supportPhone ?? "").trim();
    if (phone.length > 40) return res.status(400).json({ error: "Support phone number is too long." });
    nextSupportPhone = phone || null;
  }

  db.prepare("UPDATE schools SET name = ?, plan = ?, seats = ?, support_email = ?, support_phone = ? WHERE id = ?").run(
    nextName,
    nextPlan,
    nextSeats,
    nextSupportEmail,
    nextSupportPhone,
    schoolId
  );
  syncSchoolInvitations(schoolId, nextSeats);
  const schoolChanges: Record<string, [unknown, unknown]> = {};
  if (nextName !== row.name) schoolChanges.name = [row.name, nextName];
  if (nextPlan !== row.plan) schoolChanges.plan = [row.plan, nextPlan];
  if (nextSeats !== row.seats) schoolChanges.seats = [row.seats, nextSeats];
  if (nextSupportEmail !== row.supportEmail) schoolChanges.supportEmail = [row.supportEmail, nextSupportEmail];
  if (nextSupportPhone !== row.supportPhone) schoolChanges.supportPhone = [row.supportPhone, nextSupportPhone];
  if (Object.keys(schoolChanges).length) {
    logAction(owner.id, { action: "school.update", schoolId, targetType: "school", targetId: schoolId, targetLabel: nextName, details: { changes: schoolChanges } });
  }
  return res.json({ school: { id: schoolId, name: nextName, code: row.code, plan: nextPlan, seats: nextSeats, supportEmail: nextSupportEmail, supportPhone: nextSupportPhone } });
});

// DELETE /api/owner/schools/:id  — delete a school; its admins are removed and
// its students are detached (kept, but no longer linked to any school).
ownerRouter.delete("/schools/:id", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });

  const schoolId = req.params.id;
  const school = db.prepare("SELECT id, name FROM schools WHERE id = ?").get(schoolId) as { id: string; name: string } | undefined;
  if (!school) return res.status(404).json({ error: "School not found." });

  const tx = db.transaction(() => {
    db.prepare("DELETE FROM users WHERE school_id = ? AND role = 'admin'").run(schoolId);
    db.prepare("UPDATE users SET school_id = NULL WHERE school_id = ? AND role = 'student'").run(schoolId);
    db.prepare("DELETE FROM schools WHERE id = ?").run(schoolId);
  });
  tx();
  logAction(owner.id, { action: "school.delete", schoolId, schoolName: school.name, targetType: "school", targetId: schoolId, targetLabel: school.name });
  return res.json({ ok: true });
});

// ---- Support chat with school admins (one thread per school) ----------------
// Every school, with its latest message and unread count; active threads first.
ownerRouter.get("/support", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  const threads = db.prepare(`
    SELECT s.id AS schoolId, s.name AS schoolName, s.code AS schoolCode,
           (SELECT body FROM support_messages m WHERE m.school_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS lastMessage,
           (SELECT sender_role FROM support_messages m WHERE m.school_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS lastSenderRole,
           (SELECT MAX(created_at) FROM support_messages m WHERE m.school_id = s.id) AS lastAt,
           (SELECT COUNT(*) FROM support_messages m WHERE m.school_id = s.id AND m.sender_role = 'admin' AND m.read_at IS NULL) AS unread
      FROM schools s
     ORDER BY lastAt IS NULL, lastAt DESC, s.name COLLATE NOCASE
  `).all();
  return res.json({ threads });
});

function schoolExists(schoolId: string): boolean {
  return !!db.prepare("SELECT id FROM schools WHERE id = ?").get(schoolId);
}

ownerRouter.get("/support/:schoolId", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  if (!schoolExists(req.params.schoolId)) return res.status(404).json({ error: "School not found." });
  markSupportRead(req.params.schoolId, "owner");
  return res.json({ messages: listSupportMessages(req.params.schoolId) });
});

ownerRouter.post("/support/:schoolId", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  if (!schoolExists(req.params.schoolId)) return res.status(404).json({ error: "School not found." });
  const result = addSupportMessage(req.params.schoolId, owner.id, "owner", req.body?.body);
  if ("error" in result) return res.status(400).json(result);
  logAction(owner.id, { action: "support.message", schoolId: req.params.schoolId });
  return res.status(201).json(result);
});

// GET /api/owner/audit?schoolId=&role=owner|admin&before=&limit=
// The full actions history across all schools, newest first.
ownerRouter.get("/audit", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  return res.json(listAudit({
    schoolId: typeof req.query.schoolId === "string" && req.query.schoolId ? req.query.schoolId : undefined,
    role: typeof req.query.role === "string" ? req.query.role : undefined,
    before: typeof req.query.before === "string" && req.query.before ? req.query.before : undefined,
    limit: Number(req.query.limit) || 50,
  }));
});

// ---- Database backups (owner only) -------------------------------------------
// GET /api/owner/backups — snapshots kept on the server, newest first, with the
// schools each one holds.
ownerRouter.get("/backups", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  return res.json({ backups: listBackupsWithSchools() });
});

// POST /api/owner/backups — create a verified snapshot now.
ownerRouter.post("/backups", async (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  try {
    const backup = await createBackup("manual");
    logAction(owner.id, { action: "backup.create", targetLabel: backup.name, details: { size: backup.size } });
    return res.status(201).json({ backup: withSchools(backup) });
  } catch (err) {
    console.error("Backup error:", err);
    return res.status(500).json({ error: "Could not create the backup." });
  }
});

// POST /api/owner/backups/upload — send a downloaded backup back to the server.
// Body: the raw file (application/octet-stream); header X-Backup-Name: its name.
// It is only added to the list after strict checks; nothing is restored here.
ownerRouter.post("/backups/upload", async (req, res) => {
  const owner = requireOwner(req);
  if (!owner) {
    req.resume();
    return res.status(403).json({ error: "Owner access required." });
  }
  try {
    const backup = await receiveBackup(req, uploadName(req.get("X-Backup-Name")));
    logAction(owner.id, { action: "backup.upload", targetLabel: backup.name, details: { size: backup.size } });
    return res.status(201).json({ backup: withSchools(backup) });
  } catch (err) {
    if (err instanceof UploadError) return res.status(err.status).json({ error: err.message });
    console.error("Backup upload error:", err);
    return res.status(500).json({ error: "Could not save the backup." });
  }
});

// GET /api/owner/backups/:name — download one snapshot (contains all data: keep it safe).
ownerRouter.get("/backups/:name", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  const file = backupPath(req.params.name);
  if (!file) return res.status(404).json({ error: "Backup not found." });
  logAction(owner.id, { action: "backup.download", targetLabel: req.params.name });
  res.set("Cache-Control", "no-store");
  return res.download(file, req.params.name);
});

// POST /api/owner/backups/:name/restore  { confirm: "RESTORE" }
// Replaces all data with that snapshot (the activity log is kept). A backup of
// the current data is taken first, so the restore itself can be undone.
ownerRouter.post("/backups/:name/restore", async (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  if (req.body?.confirm !== "RESTORE") return res.status(400).json({ error: "Restore must be confirmed." });
  if (!backupPath(req.params.name)) return res.status(404).json({ error: "Backup not found." });
  try {
    const result = await restoreBackup(req.params.name);
    logAction(owner.id, {
      action: "backup.restore",
      targetLabel: result.restoredFrom,
      details: { safetyBackup: result.safetyBackup, tables: result.tables, rows: result.rows },
    });
    return res.json(result);
  } catch (err) {
    console.error("Restore error:", err);
    return res.status(500).json({ error: err instanceof Error ? err.message : "Could not restore the backup." });
  }
});

// GET /api/owner/backups/:name/schools/:schoolId — what restoring only this
// school would change. Nothing is modified.
ownerRouter.get("/backups/:name/schools/:schoolId", (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  if (!backupPath(req.params.name)) return res.status(404).json({ error: "Backup not found." });
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ preview: previewSchoolRestore(req.params.name, req.params.schoolId) });
  } catch (err) {
    if (err instanceof SchoolNotInBackupError) return res.status(404).json({ error: err.message });
    console.error("Restore preview error:", err);
    return res.status(500).json({ error: "Could not read the backup." });
  }
});

// POST /api/owner/backups/:name/schools/:schoolId/restore
//   { confirm: "RESTORE", exclude?: string[] }
// Restores one school and its accounts; every other school stays as it is.
ownerRouter.post("/backups/:name/schools/:schoolId/restore", async (req, res) => {
  const owner = requireOwner(req);
  if (!owner) return res.status(403).json({ error: "Owner access required." });
  if (req.body?.confirm !== "RESTORE") return res.status(400).json({ error: "Restore must be confirmed." });
  const exclude = req.body?.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some((id) => typeof id !== "string")) {
    return res.status(400).json({ error: "Invalid list of accounts." });
  }
  if (!backupPath(req.params.name)) return res.status(404).json({ error: "Backup not found." });
  try {
    const result = await restoreSchool(req.params.name, req.params.schoolId, exclude);
    logAction(owner.id, {
      action: "backup.restore_school",
      schoolId: result.schoolId,
      targetType: "school",
      targetId: result.schoolId,
      targetLabel: result.schoolName,
      details: { backup: result.restoredFrom, safetyBackup: result.safetyBackup, updated: result.updated, returned: result.returned, skipped: result.skipped },
    });
    return res.json(result);
  } catch (err) {
    if (err instanceof SchoolNotInBackupError) return res.status(404).json({ error: err.message });
    console.error("School restore error:", err);
    return res.status(500).json({ error: err instanceof Error ? err.message : "Could not restore the school." });
  }
});
