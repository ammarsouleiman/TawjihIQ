// Self-check for the readiness & plan engine (no network, no API key).
// Run: npx ts-node --transpile-only src/lib/plan.check.ts
import assert from "node:assert/strict";
import {
  liveReadiness,
  mergeTranslation,
  normalizePlan,
  planMatches,
  planSnapshot,
  readinessFrom,
  readinessLevel,
  ResolvedTarget,
  stripPlanKeys,
} from "./plan";

const today = "2026-12-05";
const targets: ResolvedTarget[] = [
  { majorId: "computer-science", major: "Computer Science", category: "IT", requiredSubjects: ["Mathematics"], keySkills: ["Coding"], university: "", candidateUniversities: ["American University of Beirut", "Lebanese American University"] },
  { majorId: "civil-engineering", major: "Civil Engineering", category: "Engineering", requiredSubjects: ["Physics"], keySkills: ["Drawing"], university: "Notre Dame University", candidateUniversities: ["Notre Dame University"] },
];
const ctx = (live: boolean, searchSources: string[] = []) => ({ targets, live, today, searchSources, planId: "ptest", generatedAt: `${today}T10:00:00.000Z` });

const raw = {
  targets: [
    {
      majorId: "computer-science",
      university: "american university of beirut", // case differs: must map to the real candidate
      breakdown: { academic: 82, skills: 61.6, requirements: 30 },
      summary: "Strong maths, no SAT yet.",
      strengths: ["Maths 17/20"],
      gaps: ["No SAT score", "English test missing"],
      requirements: [
        { text: "SAT or ACT", status: "missing", sourceUrl: "https://www.aub.edu.lb/admissions" },
        { text: "Weird", status: "bogus", sourceUrl: "https://facebook.com/x" },
      ],
      sourceUrls: ["https://www.aub.edu.lb/admissions", "http://insecure.example.com"],
    },
    {
      majorId: "civil-engineering",
      university: "Invented University", // ignored: the student chose NDU
      breakdown: { academic: 70, skills: 50, requirements: 20 },
      summary: "Good physics.",
      strengths: [],
      gaps: ["Technical drawing"],
      requirements: [{ text: "GS track", status: "met", sourceUrl: "" }],
      sourceUrls: [],
    },
    { majorId: "not-chosen", breakdown: { academic: 1, skills: 1, requirements: 1 } },
  ],
  tasks: [
    { targetMajorId: "computer-science", title: "Register for the SAT", detail: "October session.", area: "requirements", priority: "high", due: "2027-01-10", dueStatus: "confirmed", impact: 40, sourceUrl: "https://admissions.aub.edu.lb/sat" },
    { targetMajorId: "", title: "Take TOEFL iBT", detail: "All targets need English.", area: "requirements", priority: "high", due: "2026-01-01", dueStatus: "confirmed", impact: 9, sourceUrl: "" },
    { targetMajorId: "civil-engineering", title: "Practice technical drawing", detail: "Weekly.", area: "skills", priority: "medium", due: "", dueStatus: "confirmed", impact: "x", sourceUrl: "" },
    { targetMajorId: "nope", title: "Apply to NDU", detail: "Online portal.", area: "weird", priority: "urgent", due: "2027-02-30", dueStatus: "estimated", impact: 6, sourceUrl: "https://www.ndu.edu.lb/apply" },
    { targetMajorId: "computer-science", title: "register for the sat", detail: "duplicate", area: "requirements", priority: "high", due: "", dueStatus: "none", impact: 3, sourceUrl: "" },
    { title: "", detail: "no title" },
  ],
};

function run() {
  // Readiness formula and levels.
  assert.equal(readinessFrom({ academic: 80, skills: 60, requirements: 30 }), 64);
  assert.equal(readinessLevel(80), "ready");
  assert.equal(readinessLevel(79), "close");
  assert.equal(readinessLevel(65), "close");
  assert.equal(readinessLevel(64), "building");
  assert.equal(readinessLevel(44), "early");

  const plan = normalizePlan(raw, ctx(true, ["https://www.aub.edu.lb/admissions/x"]));
  assert.equal(plan.targets.length, 2, "only the chosen targets");
  const cs = plan.targets[0];
  const ce = plan.targets[1];
  assert.equal(cs.university, "American University of Beirut", "best-fit university must be a real candidate");
  assert.equal(ce.university, "Notre Dame University", "the student's own choice wins");
  assert.deepEqual(cs.breakdown, { academic: 82, skills: 62, requirements: 30 });
  assert.equal(cs.readiness, readinessFrom(cs.breakdown), "readiness is computed by the server");
  assert.equal(cs.requirements[1].status, "unknown");
  assert.equal(cs.requirements[1].sourceUrl, "", "blocked hosts are dropped");
  assert.deepEqual(cs.sourceUrls, ["https://www.aub.edu.lb/admissions"], "http links are dropped");

  // Tasks: blank + duplicate dropped, ids assigned, dates sanitized.
  assert.equal(plan.tasks.length, 4);
  assert.ok(plan.tasks.every((t, i) => t.id === `ptest-${i + 1}`));
  const sat = plan.tasks.find((t) => t.title === "Register for the SAT")!;
  assert.equal(sat.dueStatus, "confirmed", "date backed by a searched official domain stays confirmed");
  const toefl = plan.tasks.find((t) => t.title === "Take TOEFL iBT")!;
  assert.equal(toefl.due, "", "past dates are removed");
  assert.equal(toefl.dueStatus, "none");
  assert.equal(toefl.targetId, "", "shared task");
  const drawing = plan.tasks.find((t) => t.title === "Practice technical drawing")!;
  assert.equal(drawing.dueStatus, "none", "no date means no date status");
  assert.equal(drawing.impact, 5, "invalid impact falls back to the priority default");
  const ndu = plan.tasks.find((t) => t.title === "Apply to NDU")!;
  assert.equal(ndu.due, "", "impossible calendar dates are removed");
  assert.equal(ndu.targetId, "", "unknown target becomes shared");
  assert.equal(ndu.area, "application");
  assert.equal(ndu.priority, "medium");
  assert.equal(plan.tasks[0].title, "Register for the SAT", "dated tasks first");

  // Points never promise more than the distance to 97.
  for (const t of plan.targets) {
    const sum = plan.tasks.filter((x) => x.targetId === t.id || x.targetId === "").reduce((s, x) => s + x.impact, 0);
    assert.ok(t.readiness + sum <= 97 || sum <= plan.tasks.length, `${t.id}: ${t.readiness}+${sum}`);
  }

  // Fallback mode can never claim a confirmed date.
  const offline = normalizePlan(raw, ctx(false));
  assert.equal(offline.mode, "fallback");
  assert.ok(offline.tasks.every((t) => t.dueStatus !== "confirmed"));

  // Live search that never visited the domain: estimated.
  const unbacked = normalizePlan(raw, ctx(true, ["https://example.org/page"]));
  // cs.sourceUrls still contains aub.edu.lb, so the SAT date stays backed by the target's own sources
  assert.equal(unbacked.tasks.find((t) => t.title === "Register for the SAT")!.dueStatus, "confirmed");
  const noSources = normalizePlan({ ...raw, targets: raw.targets.map((t) => ({ ...t, sourceUrls: [], requirements: [] })) }, ctx(true, []));
  assert.equal(noSources.tasks.find((t) => t.title === "Register for the SAT")!.dueStatus, "estimated");

  // A missing target or no tasks is an error (the student retries).
  assert.throws(() => normalizePlan({ ...raw, targets: [raw.targets[0]] }, ctx(true)));
  assert.throws(() => normalizePlan({ ...raw, tasks: [] }, ctx(true)));
  assert.throws(() => normalizePlan({ ...raw, targets: [{ ...raw.targets[0], breakdown: {} }, raw.targets[1]] }, ctx(true)));

  // Live readiness adds completed task points (never for carried tasks).
  const progress = { [sat.id]: `${today}T12:00:00Z`, [toefl.id]: `${today}T12:00:00Z` };
  assert.equal(liveReadiness(plan, cs, progress), Math.min(100, cs.readiness + sat.impact + toefl.impact));
  assert.equal(liveReadiness(plan, ce, progress), Math.min(100, ce.readiness + toefl.impact), "shared task counts for every target");
  const carriedPlan = { ...plan, tasks: plan.tasks.map((t) => (t.id === sat.id ? { ...t, carried: true } : t)) };
  assert.equal(liveReadiness(carriedPlan, cs, progress), Math.min(100, cs.readiness + toefl.impact));

  // Translation: prose only, structure enforced, machine fields copied.
  const tr = mergeTranslation(plan, {
    targets: plan.targets.map((t) => ({ major: `AR ${t.major}`, summary: "ملخص", strengths: t.strengths.map(() => "قوة"), gaps: t.gaps.map(() => "فجوة"), requirements: t.requirements.map(() => "شرط") })),
    tasks: plan.tasks.map((x) => ({ title: `AR ${x.title}`, detail: "تفصيل", due: "1999-01-01", impact: 99 })),
  });
  assert.equal(tr.tasks[0].due, plan.tasks[0].due, "translator cannot change dates");
  assert.equal(tr.tasks[0].impact, plan.tasks[0].impact, "translator cannot change points");
  assert.equal(tr.targets[0].readiness, plan.targets[0].readiness);
  assert.equal(tr.targets[0].university, plan.targets[0].university, "university names are never translated");
  assert.ok(tr.tasks[0].title.startsWith("AR "));
  assert.ok(planMatches(plan, tr));
  assert.throws(() => mergeTranslation(plan, { targets: [], tasks: [] }), "structure change is rejected");
  assert.ok(!planMatches(plan, { ...tr, id: "other" }));

  // Snapshot for dashboards.
  const profile = {
    planByLang: { ar: tr, en: plan },
    planBaseLang: "en",
    planProgress: progress,
    planCustom: [{ id: "c1", title: "Visit AUB open day", due: "2026-11-01", createdAt: today }],
    planBaseline: { "computer-science": { readiness: cs.readiness, at: today } },
  };
  const snap = planSnapshot(profile, today);
  assert.equal(snap.hasPlan, true);
  assert.equal(snap.primary!.major, "Computer Science", "dashboards read the canonical language");
  assert.equal(snap.primary!.baseline, cs.readiness);
  assert.equal(snap.tasksTotal, plan.tasks.length + 1);
  assert.equal(snap.tasksDone, 2);
  assert.equal(snap.overdue, 1, "the custom task dated in the past is overdue");
  assert.deepEqual(planSnapshot({}, today).hasPlan, false);

  // Server-owned keys are stripped from client patches.
  const patch: Record<string, unknown> = { planByLang: {}, planProgress: {}, fullName: "x" };
  stripPlanKeys(patch);
  assert.deepEqual(Object.keys(patch), ["fullName"]);

  console.log("ALL PLAN CHECKS PASSED");
}

run();
