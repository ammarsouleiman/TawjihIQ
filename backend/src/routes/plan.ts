import { randomBytes } from "crypto";
import { Request, Router } from "express";
import { db } from "../db";
import {
  baselineOf,
  basePlanOf,
  customOf,
  generatePlan,
  isISODate,
  MAX_CUSTOM_TASKS,
  MAX_TARGETS,
  Plan,
  planByLangOf,
  planMatches,
  PlanSelection,
  PlanTask,
  progressOf,
  ResolvedTarget,
  selectionOf,
  translatePlan,
} from "../lib/plan";
import { Lang, UserProfile } from "../lib/prompts";
import { LIMIT_MESSAGES, releaseAiRequest, takeAiRequest, today, withAiUsage } from "../lib/ai-usage";
import { authUser, parseProfile } from "./auth";
import { recordEvent } from "./notifications";

// "My plan" API. Plan content, readiness and progress are written ONLY here
// (PATCH /auth/profile refuses these keys), so what a school sees is exactly
// what the engine measured and what the student actually completed.
export const planRouter = Router();

// Plan builds are counted in the shared AI allowance (lib/ai-usage.ts):
// 3 per month by default (live web search), stored in the database.
const generating = new Set<string>();

function schoolIdOf(userId: string): string | null {
  const row = db.prepare("SELECT school_id AS schoolId FROM users WHERE id = ?").get(userId) as { schoolId: string | null } | undefined;
  return row?.schoolId ?? null;
}

// Record the tokens of the AI calls these two routes make (lib/ai-usage.ts).
// The request itself is counted inside each handler, after validation.
const AI_ROUTES: Record<string, string> = { "/generate": "plan-generate", "/translate": "plan-translate" };
planRouter.use((req, _res, next) => {
  const route = req.method === "POST" ? AI_ROUTES[req.path] : undefined;
  const user = route ? requireStudent(req) : null;
  if (route && user) return withAiUsage(user.id, route, next);
  next();
});

const getLang = (v: unknown): Lang => (v === "ar" || v === "fr" ? v : "en");
const asLang = (v: unknown): Lang | null => (v === "en" || v === "ar" || v === "fr" ? v : null);

function requireStudent(req: Request) {
  const user = authUser(req);
  return user && user.role === "student" ? user : null;
}

function loadProfile(userId: string): UserProfile | null {
  const row = db.prepare("SELECT profile FROM users WHERE id = ?").get(userId) as { profile: string | null } | undefined;
  return row ? parseProfile(row.profile) : null;
}

/** Read-modify-write in one synchronous step (no request can interleave). */
function updateProfile(userId: string, mutate: (profile: UserProfile) => void): UserProfile | null {
  const profile = loadProfile(userId);
  if (!profile) return null;
  mutate(profile);
  db.prepare("UPDATE users SET profile = ? WHERE id = ?").run(JSON.stringify(profile), userId);
  return profile;
}

/** Everything the client needs to render the plan. */
function stateOf(profile: UserProfile) {
  const base = basePlanOf(profile);
  const map = planByLangOf(profile);
  // Only translations that still mirror the canonical plan are returned.
  const planByLang: Partial<Record<Lang, Plan>> = {};
  if (base) {
    for (const [l, p] of Object.entries(map) as [Lang, Plan][]) if (l === base.lang || planMatches(base.plan, p)) planByLang[l] = p;
  }
  return {
    planByLang,
    planBaseLang: base?.lang ?? null,
    planProgress: progressOf(profile),
    planCustom: customOf(profile),
    planBaseline: baselineOf(profile),
    planSelection: selectionOf(profile),
  };
}

type RecMajor = { id?: unknown; name?: unknown; category?: unknown; subjects?: unknown; skills?: unknown; universities?: unknown };

/** Resolve the chosen targets against the student's own recommendations. */
function resolveTargets(profile: UserProfile, selection: PlanSelection[], lang: Lang): ResolvedTarget[] | string {
  const p = profile as Record<string, unknown>;
  const map = (p.recommendationsByLang && typeof p.recommendationsByLang === "object" ? p.recommendationsByLang : {}) as Record<string, { majors?: RecMajor[] }>;
  const baseLang = asLang(p.recommendationsBaseLang);
  const recs = map[lang] ?? (baseLang ? map[baseLang] : undefined) ?? map.en ?? map.ar ?? map.fr;
  const majors = Array.isArray(recs?.majors) ? recs!.majors : [];
  if (majors.length === 0) return "Generate your major matches before building a plan.";
  const strings = (v: unknown, n: number) =>
    (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === "string" && !!x.trim()).slice(0, n).map((x) => x.trim().slice(0, 120));
  const out: ResolvedTarget[] = [];
  for (const sel of selection) {
    const major = majors.find((m) => m && m.id === sel.majorId);
    if (!major || typeof major.name !== "string") return "One of the chosen majors is no longer in your matches.";
    const candidates = (Array.isArray(major.universities) ? major.universities : [])
      .map((u) => (u && typeof u === "object" ? (u as { name?: unknown }).name : null))
      .filter((n): n is string => typeof n === "string" && !!n.trim())
      .map((n) => n.trim())
      .slice(0, 6);
    let university = "";
    if (sel.university) {
      university = candidates.find((c) => c.toLowerCase() === sel.university.toLowerCase()) ?? "";
      if (!university) return "Choose a university from the list for each major.";
    }
    out.push({
      majorId: sel.majorId,
      major: major.name.trim().slice(0, 160),
      category: typeof major.category === "string" ? major.category : "",
      requiredSubjects: strings(major.subjects, 8),
      keySkills: strings(major.skills, 8),
      university,
      candidateUniversities: candidates,
    });
  }
  return out;
}

function parseSelection(raw: unknown): PlanSelection[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_TARGETS) return null;
  const out: PlanSelection[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const majorId = typeof (item as PlanSelection).majorId === "string" ? (item as PlanSelection).majorId.trim().slice(0, 120) : "";
    const university = typeof (item as PlanSelection).university === "string" ? (item as PlanSelection).university.trim().slice(0, 160) : "";
    if (!majorId || out.some((s) => s.majorId === majorId)) return null;
    out.push({ majorId, university });
  }
  return out;
}

// GET /api/plan — the current plan state (also included in the profile).
planRouter.get("/", (req, res) => {
  const user = requireStudent(req);
  if (!user) return res.status(403).json({ error: "Student access required." });
  const profile = loadProfile(user.id);
  if (!profile) return res.status(404).json({ error: "Account not found." });
  return res.json(stateOf(profile));
});

// POST /api/plan/generate  { targets: [{ majorId, university }], lang }
planRouter.post("/generate", async (req, res) => {
  const user = requireStudent(req);
  if (!user) return res.status(403).json({ error: "Student access required." });
  const lang = getLang(req.body?.lang);
  const selection = parseSelection(req.body?.targets);
  if (!selection) return res.status(400).json({ error: `Choose between 1 and ${MAX_TARGETS} different majors.` });

  const profile = loadProfile(user.id);
  if (!profile) return res.status(404).json({ error: "Account not found." });
  const targets = resolveTargets(profile, selection, lang);
  if (typeof targets === "string") return res.status(400).json({ error: targets });

  if (generating.has(user.id)) return res.status(409).json({ error: "Your plan is already being prepared." });
  const limit = takeAiRequest(user.id, schoolIdOf(user.id), "plan-generate");
  if (limit) return res.status(429).json({ error: LIMIT_MESSAGES[limit], limit });
  const day = today();
  generating.add(user.id);

  try {
    // Completed tasks are kept (and never suggested again).
    const prev = basePlanOf(profile);
    const progress = progressOf(profile);
    const done = prev ? prev.plan.tasks.filter((x) => progress[x.id]) : [];
    let carried: PlanTask[] = done;
    if (done.length && prev) {
      const localized = planByLangOf(profile)[lang];
      if (prev.lang === lang) carried = done;
      else if (localized && planMatches(prev.plan, localized)) carried = done.map((x) => localized.tasks.find((y) => y.id === x.id) ?? x);
      else {
        try {
          carried = (await translatePlan({ ...prev.plan, targets: [], tasks: done }, lang)).tasks;
        } catch {
          carried = done;
        }
      }
    }
    const customDone = customOf(profile).filter((c) => progress[c.id]).map((c) => c.title);
    const plan = await generatePlan(profile, targets, lang, [...carried.map((x) => x.title), ...customDone]);

    const targetIds = new Set(plan.targets.map((t) => t.id));
    const carriedTitles = new Set(carried.map((x) => x.title.toLowerCase()));
    plan.tasks = [
      ...plan.tasks.filter((x) => !carriedTitles.has(x.title.toLowerCase())),
      ...carried.map((x) => ({ ...x, carried: true, impact: 0, targetId: targetIds.has(x.targetId) ? x.targetId : "" })),
    ];

    // Re-read: the student may have ticked tasks while the plan was building.
    const saved = updateProfile(user.id, (fresh) => {
      const freshProgress = progressOf(fresh);
      const keep = new Set([...plan.tasks.map((x) => x.id), ...customOf(fresh).map((c) => c.id)]);
      const nextProgress = Object.fromEntries(Object.entries(freshProgress).filter(([id]) => keep.has(id)));
      const baseline = baselineOf(fresh);
      for (const t of plan.targets) if (!baseline[t.majorId]) baseline[t.majorId] = { readiness: t.readiness, at: plan.generatedAt };
      fresh.planByLang = { [lang]: plan };
      fresh.planBaseLang = lang;
      fresh.planProgress = nextProgress;
      fresh.planBaseline = baseline;
      fresh.planSelection = selection;
    });
    if (!saved) return res.status(404).json({ error: "Account not found." });
    recordEvent(user.id, "plan_ready", { targets: plan.targets.length, mode: plan.mode });
    return res.json(stateOf(saved));
  } catch (err) {
    console.error("[plan] generation failed:", err);
    releaseAiRequest(user.id, "plan-generate", day); // a failed build is not counted
    return res.status(502).json({ error: "We couldn't build your plan right now. Please try again." });
  } finally {
    generating.delete(user.id);
  }
});

// POST /api/plan/translate  { lang } — localize the canonical plan (prose only).
planRouter.post("/translate", async (req, res) => {
  const user = requireStudent(req);
  if (!user) return res.status(403).json({ error: "Student access required." });
  const lang = getLang(req.body?.lang);
  const profile = loadProfile(user.id);
  if (!profile) return res.status(404).json({ error: "Account not found." });
  const base = basePlanOf(profile);
  if (!base) return res.status(404).json({ error: "No plan yet." });
  if (base.lang === lang || planMatches(base.plan, planByLangOf(profile)[lang])) return res.json(stateOf(profile));
  const limit = takeAiRequest(user.id, schoolIdOf(user.id), "plan-translate");
  if (limit) return res.status(429).json({ error: LIMIT_MESSAGES[limit], limit });
  const day = today();
  try {
    const translated = await translatePlan(base.plan, lang);
    const saved = updateProfile(user.id, (fresh) => {
      const freshBase = basePlanOf(fresh);
      // The plan was regenerated meanwhile: this translation is already stale.
      if (!freshBase || freshBase.plan.id !== base.plan.id) return;
      fresh.planByLang = { ...planByLangOf(fresh), [lang]: translated };
    });
    return res.json(stateOf(saved ?? profile));
  } catch (err) {
    console.error("[plan] translation failed:", err);
    releaseAiRequest(user.id, "plan-translate", day);
    return res.status(502).json({ error: "Translation failed." });
  }
});

// POST /api/plan/tasks/:id  { done: boolean }
planRouter.post("/tasks/:id", (req, res) => {
  const user = requireStudent(req);
  if (!user) return res.status(403).json({ error: "Student access required." });
  const id = String(req.params.id);
  const done = req.body?.done === true;
  let found = false;
  const saved = updateProfile(user.id, (profile) => {
    const base = basePlanOf(profile);
    found = !!base?.plan.tasks.some((x) => x.id === id) || customOf(profile).some((c) => c.id === id);
    if (!found) return;
    const progress = progressOf(profile);
    if (done) progress[id] = progress[id] ?? new Date().toISOString();
    else delete progress[id];
    profile.planProgress = progress;
  });
  if (!saved) return res.status(404).json({ error: "Account not found." });
  if (!found) return res.status(404).json({ error: "Task not found." });
  return res.json({ planProgress: progressOf(saved) });
});

// POST /api/plan/custom  { title, due? } — a task the student adds themselves.
planRouter.post("/custom", (req, res) => {
  const user = requireStudent(req);
  if (!user) return res.status(403).json({ error: "Student access required." });
  const title = typeof req.body?.title === "string" ? req.body.title.replace(/\s+/g, " ").trim() : "";
  const due = typeof req.body?.due === "string" ? req.body.due.trim() : "";
  if (title.length < 2 || title.length > 140) return res.status(400).json({ error: "Write a task between 2 and 140 characters." });
  if (due && !isISODate(due)) return res.status(400).json({ error: "Invalid date." });
  let full = false;
  const saved = updateProfile(user.id, (profile) => {
    const custom = customOf(profile);
    if (custom.length >= MAX_CUSTOM_TASKS) {
      full = true;
      return;
    }
    custom.push({ id: `c${randomBytes(5).toString("hex")}`, title, due, createdAt: new Date().toISOString() });
    profile.planCustom = custom;
  });
  if (!saved) return res.status(404).json({ error: "Account not found." });
  if (full) return res.status(400).json({ error: `You can add up to ${MAX_CUSTOM_TASKS} tasks of your own.` });
  return res.status(201).json({ planCustom: customOf(saved) });
});

// DELETE /api/plan/custom/:id
planRouter.delete("/custom/:id", (req, res) => {
  const user = requireStudent(req);
  if (!user) return res.status(403).json({ error: "Student access required." });
  const id = String(req.params.id);
  let found = false;
  const saved = updateProfile(user.id, (profile) => {
    const custom = customOf(profile);
    found = custom.some((c) => c.id === id);
    if (!found) return;
    profile.planCustom = custom.filter((c) => c.id !== id);
    const progress = progressOf(profile);
    delete progress[id];
    profile.planProgress = progress;
  });
  if (!saved) return res.status(404).json({ error: "Account not found." });
  if (!found) return res.status(404).json({ error: "Task not found." });
  return res.json({ planCustom: customOf(saved), planProgress: progressOf(saved) });
});
