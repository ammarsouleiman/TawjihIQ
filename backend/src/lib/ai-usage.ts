// AI usage: the daily allowance per student and a record of what each school
// uses, so the owner can see the real cost per student.
//
// Counters live in the ai_usage table (not in memory), so a deploy or restart
// does not reset anyone's allowance. Token counts are added by lib/openai.ts
// through the request context set here.
//
// Optional env vars (USD), used only to show an estimated cost to the owner:
//   AI_PRICE_CHAT_INPUT / AI_PRICE_CHAT_OUTPUT       per 1M tokens, OPENAI_MODEL
//   AI_PRICE_SEARCH_INPUT / AI_PRICE_SEARCH_OUTPUT   per 1M tokens, OPENAI_SEARCH_MODEL
//   AI_PRICE_PER_WEB_SEARCH                          per web search call
// AI_DAILY_LIMIT overrides the daily allowance per student (default 100).
import { AsyncLocalStorage } from "node:async_hooks";
import { db } from "../db";

function envNumber(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** All AI requests one student may make per day (UTC), across every feature. */
export const AI_DAILY_LIMIT = Math.floor(envNumber("AI_DAILY_LIMIT") ?? 100) || 100;

/** Tighter daily limits for single features. */
const ROUTE_LIMITS: Record<string, number> = {
  chat: 60,
  scholarships: 10, // live web search: the most expensive call
  recommendations: 15,
  market: 15,
  "plan-generate": 8, // live web search as well
};

export const today = () => new Date().toISOString().slice(0, 10);
export const thisMonth = () => today().slice(0, 7);

type UsageContext = { userId: string; day: string; route: string };
const context = new AsyncLocalStorage<UsageContext>();

/**
 * Count one AI request for a student. Returns false (and counts nothing) when
 * the student has used today's allowance overall or for this feature.
 */
export function takeAiRequest(userId: string, schoolId: string | null, route: string): boolean {
  const day = today();
  return db.transaction(() => {
    const total = (db
      .prepare("SELECT COALESCE(SUM(requests), 0) AS n FROM ai_usage WHERE user_id = ? AND day = ?")
      .get(userId, day) as { n: number }).n;
    const onRoute = (db
      .prepare("SELECT requests AS n FROM ai_usage WHERE user_id = ? AND day = ? AND route = ?")
      .get(userId, day, route) as { n: number } | undefined)?.n ?? 0;
    const routeLimit = ROUTE_LIMITS[route];
    if (total >= AI_DAILY_LIMIT || (routeLimit !== undefined && onRoute >= routeLimit)) return false;
    db.prepare(`
      INSERT INTO ai_usage (user_id, school_id, day, route, requests) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT (user_id, day, route) DO UPDATE SET requests = requests + 1, school_id = excluded.school_id
    `).run(userId, schoolId, day, route);
    return true;
  })();
}

/** Run `fn` so that the OpenAI calls it makes are added to this request's row. */
export function withAiUsage<T>(userId: string, route: string, fn: () => T): T {
  return context.run({ userId, day: today(), route }, fn);
}

/** Called by lib/openai.ts after each successful call. No-op outside a request. */
export function recordAiTokens(kind: "chat" | "search", input: number, output: number, webSearches = 0) {
  const ctx = context.getStore();
  if (!ctx) return;
  const inCol = kind === "chat" ? "chat_input_tokens" : "search_input_tokens";
  const outCol = kind === "chat" ? "chat_output_tokens" : "search_output_tokens";
  try {
    db.prepare(`
      UPDATE ai_usage SET ${inCol} = ${inCol} + ?, ${outCol} = ${outCol} + ?, web_searches = web_searches + ?
      WHERE user_id = ? AND day = ? AND route = ?
    `).run(Math.max(0, input | 0), Math.max(0, output | 0), Math.max(0, webSearches | 0), ctx.userId, ctx.day, ctx.route);
  } catch (err) {
    console.warn("[ai-usage] could not record tokens:", err);
  }
}

export type AiUsageSummary = {
  requests: number;
  students: number;
  chatInputTokens: number;
  chatOutputTokens: number;
  searchInputTokens: number;
  searchOutputTokens: number;
  webSearches: number;
  /** Estimated USD, or null when no AI_PRICE_* variable is set. */
  costUsd: number | null;
};

type SumRow = {
  schoolId: string | null;
  requests: number;
  students: number;
  chatIn: number;
  chatOut: number;
  searchIn: number;
  searchOut: number;
  searches: number;
};

const PRICE_VARS = [
  "AI_PRICE_CHAT_INPUT",
  "AI_PRICE_CHAT_OUTPUT",
  "AI_PRICE_SEARCH_INPUT",
  "AI_PRICE_SEARCH_OUTPUT",
  "AI_PRICE_PER_WEB_SEARCH",
] as const;

function estimateCost(r: Omit<SumRow, "schoolId" | "requests" | "students">): number | null {
  const p = Object.fromEntries(PRICE_VARS.map((k) => [k, envNumber(k)])) as Record<(typeof PRICE_VARS)[number], number | null>;
  if (PRICE_VARS.every((k) => p[k] === null)) return null;
  const perM = (tokens: number, price: number | null) => (tokens / 1_000_000) * (price ?? 0);
  const cost =
    perM(r.chatIn, p.AI_PRICE_CHAT_INPUT) +
    perM(r.chatOut, p.AI_PRICE_CHAT_OUTPUT) +
    perM(r.searchIn, p.AI_PRICE_SEARCH_INPUT) +
    perM(r.searchOut, p.AI_PRICE_SEARCH_OUTPUT) +
    r.searches * (p.AI_PRICE_PER_WEB_SEARCH ?? 0);
  return Math.round(cost * 10_000) / 10_000;
}

function toSummary(r: SumRow | undefined): AiUsageSummary {
  const row = r ?? { schoolId: null, requests: 0, students: 0, chatIn: 0, chatOut: 0, searchIn: 0, searchOut: 0, searches: 0 };
  return {
    requests: row.requests,
    students: row.students,
    chatInputTokens: row.chatIn,
    chatOutputTokens: row.chatOut,
    searchInputTokens: row.searchIn,
    searchOutputTokens: row.searchOut,
    webSearches: row.searches,
    costUsd: estimateCost(row),
  };
}

const SUM_COLUMNS = `
  COALESCE(SUM(requests), 0) AS requests,
  COUNT(DISTINCT user_id) AS students,
  COALESCE(SUM(chat_input_tokens), 0) AS chatIn,
  COALESCE(SUM(chat_output_tokens), 0) AS chatOut,
  COALESCE(SUM(search_input_tokens), 0) AS searchIn,
  COALESCE(SUM(search_output_tokens), 0) AS searchOut,
  COALESCE(SUM(web_searches), 0) AS searches`;

/** AI use in one month (YYYY-MM): the total and per school id. */
export function monthlyAiUsage(month = thisMonth()) {
  const like = `${month}-%`;
  const total = db.prepare(`SELECT ${SUM_COLUMNS} FROM ai_usage WHERE day LIKE ?`).get(like) as SumRow;
  const rows = db
    .prepare(`SELECT school_id AS schoolId, ${SUM_COLUMNS} FROM ai_usage WHERE day LIKE ? GROUP BY school_id`)
    .all(like) as SumRow[];
  const bySchool = new Map<string, AiUsageSummary>();
  for (const r of rows) if (r.schoolId) bySchool.set(r.schoolId, toSummary(r));
  return {
    month,
    dailyLimit: AI_DAILY_LIMIT,
    pricesSet: PRICE_VARS.some((k) => envNumber(k) !== null),
    total: toSummary(total),
    bySchool,
    empty: toSummary(undefined),
  };
}
