// Readiness & action-plan engine ("My plan").
//
// The student picks 1-3 target majors (from their recommendations). The AI
// researches the real admission requirements, scores how ready the student is
// for each target, and turns every gap into a dated task. Everything the AI
// returns is validated here; the readiness number itself is computed by the
// server from the three sub-scores, so it is consistent and cannot drift.
//
// Storage (inside the student's profile JSON — all keys are server-owned and
// cannot be written through PATCH /auth/profile):
//   planByLang     { en?: Plan, ar?: Plan, fr?: Plan }  content per language
//   planBaseLang   language the plan was generated in (the canonical copy)
//   planProgress   { [taskId]: ISO date it was completed }
//   planCustom     tasks the student added themselves
//   planBaseline   { [majorId]: { readiness, at } } first readiness ever measured
//   planSelection  the targets the student chose (for "update my plan")

import { randomBytes } from "crypto";
import { chatJSON, searchJSON } from "./openai";
import {
  Lang,
  planMessages,
  planSearchPrompt,
  planStudentSummary,
  PlanTargetInput,
  translateMessages,
  UserProfile,
} from "./prompts";
import { hostOf, isAllowedUrl, rootDomain } from "./scholarships";

export const PLAN_AREAS = ["academic", "skills", "requirements", "application", "financial"] as const;
export const PLAN_PRIORITIES = ["high", "medium", "low"] as const;
export const DUE_STATUSES = ["confirmed", "estimated", "none"] as const;
export const REQ_STATUSES = ["met", "missing", "unknown"] as const;
export const MAX_TARGETS = 3;
export const MAX_TASKS = 14;
export const MAX_CUSTOM_TASKS = 20;
const MAX_DUE_DAYS = 730;

export type PlanArea = typeof PLAN_AREAS[number];
export type PlanPriority = typeof PLAN_PRIORITIES[number];
export type DueStatus = typeof DUE_STATUSES[number];
export type ReqStatus = typeof REQ_STATUSES[number];
export type Breakdown = { academic: number; skills: number; requirements: number };

export type PlanRequirement = { text: string; status: ReqStatus; sourceUrl: string };

export type PlanTarget = {
  id: string; // = majorId
  majorId: string;
  major: string;
  university: string;
  readiness: number; // measured at generation, computed from the breakdown
  breakdown: Breakdown;
  summary: string;
  strengths: string[];
  gaps: string[];
  requirements: PlanRequirement[];
  sourceUrls: string[];
};

export type PlanTask = {
  id: string;
  targetId: string; // a target id, or "" when the task serves every target
  title: string;
  detail: string;
  area: PlanArea;
  priority: PlanPriority;
  due: string; // YYYY-MM-DD or ""
  dueStatus: DueStatus;
  impact: number; // readiness points gained when completed
  sourceUrl: string;
  carried: boolean; // completed in an earlier version of the plan
};

export type Plan = {
  v: 1;
  id: string;
  generatedAt: string;
  mode: "live" | "fallback";
  targets: PlanTarget[];
  tasks: PlanTask[];
};

export type PlanCustomTask = { id: string; title: string; due: string; createdAt: string };
export type PlanSelection = { majorId: string; university: string };
export type PlanBaseline = Record<string, { readiness: number; at: string }>;
export type PlanLang = Lang;

// Weights of the readiness score. Shown to students and schools as-is.
export const READINESS_WEIGHTS: Breakdown = { academic: 0.5, skills: 0.3, requirements: 0.2 };

const clamp = (n: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, n));
const score = (v: unknown) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? clamp(n) : null;
};
const text = (v: unknown, max = 300) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const list = (v: unknown, max: number, len = 200) =>
  (Array.isArray(v) ? v : []).map((x) => text(x, len)).filter(Boolean).slice(0, max);
function canonicalEnum<T extends readonly string[]>(value: unknown, allowed: T): T[number] | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return allowed.find((item) => item === normalized) ?? null;
}

export function readinessFrom(b: Breakdown): number {
  return clamp(Math.round(b.academic * READINESS_WEIGHTS.academic + b.skills * READINESS_WEIGHTS.skills + b.requirements * READINESS_WEIGHTS.requirements));
}

export type ReadinessLevel = "ready" | "close" | "building" | "early";
export function readinessLevel(n: number): ReadinessLevel {
  return n >= 80 ? "ready" : n >= 65 ? "close" : n >= 45 ? "building" : "early";
}

export function isISODate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const DEFAULT_IMPACT: Record<PlanPriority, number> = { high: 8, medium: 5, low: 3 };

/** A target the student chose, resolved against their recommendations. */
export type ResolvedTarget = PlanTargetInput;

/**
 * Pure normalization of the model's raw output (no network). Throws when the
 * answer is unusable (a target missing, no tasks) so the student can retry
 * instead of seeing a half-built plan.
 */
export function normalizePlan(
  raw: unknown,
  ctx: { targets: ResolvedTarget[]; live: boolean; today: string; searchSources: string[]; planId: string; generatedAt: string }
): Plan {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawTargets = Array.isArray(data.targets) ? data.targets : [];
  const rawTasks = Array.isArray(data.tasks) ? data.tasks : [];
  const searchRoots = new Set(ctx.searchSources.map(hostOf).filter((h): h is string => !!h).map(rootDomain));
  const url = (v: unknown) => {
    const u = text(v, 500);
    return isAllowedUrl(u) ? u : "";
  };

  const targets: PlanTarget[] = ctx.targets.map((want) => {
    const found = rawTargets.find(
      (t) => t && typeof t === "object" && text((t as Record<string, unknown>).majorId, 120) === want.majorId
    ) as Record<string, unknown> | undefined;
    if (!found) throw new Error(`The AI answer is missing the target "${want.majorId}".`);
    const b = (found.breakdown && typeof found.breakdown === "object" ? found.breakdown : {}) as Record<string, unknown>;
    const academic = score(b.academic);
    const skills = score(b.skills);
    const requirements = score(b.requirements);
    if (academic === null || skills === null || requirements === null) {
      throw new Error(`The AI answer has no readiness scores for "${want.majorId}".`);
    }
    const breakdown = { academic, skills, requirements };
    // The university must be the one the student chose, or (for "best fit")
    // one of the real candidates we offered — never a made-up name.
    const proposed = text(found.university, 160);
    const university = want.university
      ? want.university
      : want.candidateUniversities.find((u) => u.toLowerCase() === proposed.toLowerCase()) ?? "";
    const requirementsList: PlanRequirement[] = (Array.isArray(found.requirements) ? found.requirements : [])
      .map((r) => {
        if (!r || typeof r !== "object") return null;
        const rr = r as Record<string, unknown>;
        const t = text(rr.text, 200);
        if (!t) return null;
        return { text: t, status: canonicalEnum(rr.status, REQ_STATUSES) ?? "unknown", sourceUrl: url(rr.sourceUrl) };
      })
      .filter((r): r is PlanRequirement => !!r)
      .slice(0, 8);
    const sourceUrls = [...new Set([
      ...(Array.isArray(found.sourceUrls) ? found.sourceUrls : []).map(url),
      ...requirementsList.map((r) => r.sourceUrl),
    ].filter(Boolean))].slice(0, 5);
    return {
      id: want.majorId,
      majorId: want.majorId,
      major: want.major,
      university,
      readiness: readinessFrom(breakdown),
      breakdown,
      summary: text(found.summary, 500),
      strengths: list(found.strengths, 4),
      gaps: list(found.gaps, 5),
      requirements: requirementsList,
      sourceUrls,
    };
  });

  const targetIds = new Set(targets.map((t) => t.id));
  const allSourceRoots = new Set([
    ...searchRoots,
    ...targets.flatMap((t) => t.sourceUrls).map(hostOf).filter((h): h is string => !!h).map(rootDomain),
  ]);
  const maxDue = addDays(ctx.today, MAX_DUE_DAYS);
  const seen = new Set<string>();
  const tasks: PlanTask[] = [];
  for (const entry of rawTasks) {
    if (tasks.length >= MAX_TASKS) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const t = entry as Record<string, unknown>;
    const title = text(t.title, 140);
    if (!title) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const wanted = text(t.targetMajorId ?? t.targetId, 120);
    const priority = canonicalEnum(t.priority, PLAN_PRIORITIES) ?? "medium";
    const sourceUrl = url(t.sourceUrl);
    let due = isISODate(t.due) && t.due >= ctx.today && t.due <= maxDue ? t.due : "";
    let dueStatus: DueStatus = due ? canonicalEnum(t.dueStatus, DUE_STATUSES) ?? "estimated" : "none";
    if (dueStatus === "none") due = "";
    // A "confirmed" date must come from a live search that actually read the
    // official page; anything else is only an estimate.
    if (dueStatus === "confirmed") {
      const backed = ctx.live && !!sourceUrl && allSourceRoots.has(rootDomain(hostOf(sourceUrl) ?? ""));
      if (!backed) dueStatus = "estimated";
    }
    const impactRaw = Math.round(Number(t.impact));
    tasks.push({
      id: "",
      targetId: targetIds.has(wanted) ? wanted : "",
      title,
      detail: text(t.detail, 320),
      area: canonicalEnum(t.area, PLAN_AREAS) ?? "application",
      priority,
      due,
      dueStatus,
      impact: Number.isFinite(impactRaw) && impactRaw > 0 ? clamp(impactRaw, 1, 15) : DEFAULT_IMPACT[priority],
      sourceUrl,
      carried: false,
    });
  }
  if (tasks.length === 0) throw new Error("The AI answer has no tasks.");

  // Completing every task can lift a target to at most 97: scale the points
  // down when the AI promised more than the remaining distance.
  for (const target of targets) {
    const own = tasks.filter((x) => x.targetId === target.id || x.targetId === "");
    const sum = own.reduce((s, x) => s + x.impact, 0);
    const room = Math.max(0, 97 - target.readiness);
    if (sum > room) {
      const ratio = room / sum;
      for (const x of own) x.impact = Math.min(x.impact, Math.max(room > 0 ? 1 : 0, Math.floor(x.impact * ratio)));
    }
  }

  // Dated tasks first (soonest first), then by priority.
  const rank = { high: 0, medium: 1, low: 2 } as const;
  tasks.sort((a, b) =>
    (a.due ? 0 : 1) - (b.due ? 0 : 1) || (a.due && b.due ? a.due.localeCompare(b.due) : 0) || rank[a.priority] - rank[b.priority]
  );
  tasks.forEach((x, i) => { x.id = `${ctx.planId}-${i + 1}`; });

  return { v: 1, id: ctx.planId, generatedAt: ctx.generatedAt, mode: ctx.live ? "live" : "fallback", targets, tasks };
}

/** Validate a stored plan (also used for anything read back from the DB). */
export function isPlan(value: unknown): value is Plan {
  const p = value as Plan;
  return !!p && typeof p === "object" && p.v === 1 && typeof p.id === "string" && Array.isArray(p.targets) && Array.isArray(p.tasks);
}

const COUNTRY_CODES: Record<string, string> = {
  lebanon: "LB", syria: "SY", jordan: "JO", iraq: "IQ", egypt: "EG", palestine: "PS", france: "FR",
  "saudi arabia": "SA", "united arab emirates": "AE", uae: "AE", qatar: "QA", kuwait: "KW", oman: "OM", bahrain: "BH",
};

/** Research requirements, score readiness and build the dated task list. */
export async function generatePlan(
  profile: UserProfile,
  targets: ResolvedTarget[],
  lang: Lang,
  completed: string[]
): Promise<Plan> {
  const today = new Date().toISOString().slice(0, 10);
  const planId = `p${randomBytes(4).toString("hex")}`;
  const generatedAt = new Date().toISOString();
  const summary = planStudentSummary(profile);
  try {
    const { instructions, input } = planSearchPrompt(summary, targets, completed, lang, today);
    const where = String(summary.preferredStudyCountry || summary.country || "lebanon").trim().toLowerCase();
    const result = await searchJSON<unknown>({ instructions, input, country: COUNTRY_CODES[where] ?? "LB" });
    return normalizePlan(result.data, { targets, live: true, today, searchSources: result.sources, planId, generatedAt });
  } catch (err) {
    console.warn("[plan] live search unavailable, using fallback:", err instanceof Error ? err.message : err);
    const raw = await chatJSON<unknown>(planMessages(summary, targets, completed, lang, today), 0.3);
    return normalizePlan(raw, { targets, live: false, today, searchSources: [], planId, generatedAt });
  }
}

// ---- Translation ---------------------------------------------------------------

// Only prose travels to the translator; every machine field (ids, scores,
// dates, enums, links, university names) is copied from the source here.
type Prose = {
  targets: { major: string; summary: string; strengths: string[]; gaps: string[]; requirements: string[] }[];
  tasks: { title: string; detail: string }[];
};

function proseOf(plan: Plan): Prose {
  return {
    targets: plan.targets.map((t) => ({ major: t.major, summary: t.summary, strengths: t.strengths, gaps: t.gaps, requirements: t.requirements.map((r) => r.text) })),
    tasks: plan.tasks.map((x) => ({ title: x.title, detail: x.detail })),
  };
}

export function mergeTranslation(source: Plan, raw: unknown): Plan {
  const out = raw as Prose;
  const sameLen = (a: unknown, n: number) => Array.isArray(a) && a.length === n;
  if (!out || !sameLen(out.targets, source.targets.length) || !sameLen(out.tasks, source.tasks.length)) {
    throw new Error("Translation changed the plan structure.");
  }
  const keepList = (tr: unknown, src: string[], max: number, len = 200) => {
    const l = list(tr, max, len);
    return l.length === src.length ? l : src;
  };
  return {
    ...source,
    targets: source.targets.map((t, i) => {
      const tr = out.targets[i] ?? ({} as Prose["targets"][number]);
      const reqs = keepList(tr.requirements, t.requirements.map((r) => r.text), 8);
      return {
        ...t,
        major: text(tr.major, 160) || t.major,
        summary: text(tr.summary, 500) || t.summary,
        strengths: keepList(tr.strengths, t.strengths, 4),
        gaps: keepList(tr.gaps, t.gaps, 5),
        requirements: t.requirements.map((r, k) => ({ ...r, text: reqs[k] || r.text })),
      };
    }),
    tasks: source.tasks.map((x, i) => {
      const tr = out.tasks[i] ?? ({} as Prose["tasks"][number]);
      return { ...x, title: text(tr.title, 140) || x.title, detail: text(tr.detail, 320) || x.detail };
    }),
  };
}

export async function translatePlan(source: Plan, lang: Lang): Promise<Plan> {
  const raw = await chatJSON<unknown>(translateMessages(proseOf(source), lang), 0.2);
  return mergeTranslation(source, raw);
}

/** A translation is reused only while it still mirrors its source. */
export function planMatches(src: Plan | undefined, tr: Plan | undefined): boolean {
  return !!src && !!tr && src.id === tr.id && src.targets.length === tr.targets.length && src.tasks.length === tr.tasks.length &&
    src.tasks.every((x, i) => tr.tasks[i]?.id === x.id);
}

// ---- Reading the stored state --------------------------------------------------

const LANGS: Lang[] = ["en", "ar", "fr"];
const asLang = (v: unknown): Lang | null => (v === "en" || v === "ar" || v === "fr" ? v : null);

export function planByLangOf(profile: UserProfile): Partial<Record<Lang, Plan>> {
  const raw = (profile as Record<string, unknown>).planByLang;
  const out: Partial<Record<Lang, Plan>> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const l of LANGS) {
      const p = (raw as Record<string, unknown>)[l];
      if (isPlan(p)) out[l] = p;
    }
  }
  return out;
}

/** The canonical plan (the language it was generated in). */
export function basePlanOf(profile: UserProfile): { plan: Plan; lang: Lang } | null {
  const map = planByLangOf(profile);
  const base = asLang((profile as Record<string, unknown>).planBaseLang);
  if (base && map[base]) return { plan: map[base]!, lang: base };
  const any = LANGS.find((l) => map[l]);
  return any ? { plan: map[any]!, lang: any } : null;
}

export function progressOf(profile: UserProfile): Record<string, string> {
  const raw = (profile as Record<string, unknown>).planProgress;
  const out: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function customOf(profile: UserProfile): PlanCustomTask[] {
  const raw = (profile as Record<string, unknown>).planCustom;
  return (Array.isArray(raw) ? raw : []).filter(
    (c): c is PlanCustomTask => !!c && typeof c === "object" && typeof (c as PlanCustomTask).id === "string" && typeof (c as PlanCustomTask).title === "string"
  ).map((c) => ({ id: c.id, title: c.title, due: isISODate(c.due) ? c.due : "", createdAt: typeof c.createdAt === "string" ? c.createdAt : "" }));
}

export function baselineOf(profile: UserProfile): PlanBaseline {
  const raw = (profile as Record<string, unknown>).planBaseline;
  const out: PlanBaseline = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      const b = v as { readiness?: unknown; at?: unknown };
      const r = score(b?.readiness);
      if (r !== null && typeof b?.at === "string") out[k] = { readiness: r, at: b.at };
    }
  }
  return out;
}

export function selectionOf(profile: UserProfile): PlanSelection[] {
  const raw = (profile as Record<string, unknown>).planSelection;
  return (Array.isArray(raw) ? raw : [])
    .filter((s): s is PlanSelection => !!s && typeof s === "object" && typeof (s as PlanSelection).majorId === "string")
    .map((s) => ({ majorId: s.majorId, university: typeof s.university === "string" ? s.university : "" }))
    .slice(0, MAX_TARGETS);
}

/** Readiness right now: the measured score plus the points of completed tasks. */
export function liveReadiness(plan: Plan, target: PlanTarget, progress: Record<string, string>): number {
  const gained = plan.tasks
    .filter((x) => !x.carried && progress[x.id] && (x.targetId === target.id || x.targetId === ""))
    .reduce((s, x) => s + x.impact, 0);
  return clamp(target.readiness + gained);
}

export type PlanSnapshot = {
  hasPlan: boolean;
  primary: { majorId: string; major: string; university: string; readiness: number; baseline: number | null; level: ReadinessLevel } | null;
  targets: { majorId: string; major: string; university: string; readiness: number }[];
  tasksTotal: number;
  tasksDone: number;
  overdue: number;
  nextDue: { title: string; due: string } | null;
  generatedAt: string | null;
};

/** Compact, language-neutral summary used by the school and owner dashboards. */
export function planSnapshot(profile: UserProfile, today = new Date().toISOString().slice(0, 10)): PlanSnapshot {
  const base = basePlanOf(profile);
  const progress = progressOf(profile);
  const custom = customOf(profile);
  if (!base) {
    return { hasPlan: false, primary: null, targets: [], tasksTotal: 0, tasksDone: 0, overdue: 0, nextDue: null, generatedAt: null };
  }
  const { plan } = base;
  const baseline = baselineOf(profile);
  const targets = plan.targets.map((t) => ({ majorId: t.majorId, major: t.major, university: t.university, readiness: liveReadiness(plan, t, progress) }));
  const first = targets[0];
  const all = [
    ...plan.tasks.map((x) => ({ id: x.id, title: x.title, due: x.due })),
    ...custom.map((c) => ({ id: c.id, title: c.title, due: c.due })),
  ];
  const open = all.filter((x) => !progress[x.id]);
  const dated = open.filter((x) => x.due).sort((a, b) => a.due.localeCompare(b.due));
  const upcoming = dated.find((x) => x.due >= today);
  return {
    hasPlan: true,
    primary: first
      ? { ...first, baseline: baseline[first.majorId]?.readiness ?? null, level: readinessLevel(first.readiness) }
      : null,
    targets,
    tasksTotal: all.length,
    tasksDone: all.length - open.length,
    overdue: dated.filter((x) => x.due < today).length,
    nextDue: upcoming ? { title: upcoming.title, due: upcoming.due } : null,
    generatedAt: plan.generatedAt,
  };
}

/** Profile keys only the plan API may write (never accepted from the client). */
export const PLAN_KEYS = ["planByLang", "planBaseLang", "planProgress", "planCustom", "planBaseline", "planSelection"] as const;
export function stripPlanKeys(patch: Record<string, unknown>) {
  for (const k of PLAN_KEYS) delete patch[k];
}
