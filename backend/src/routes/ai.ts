import { Router } from "express";
import { db } from "../db";
import { chat, chatJSON, ChatMessage } from "../lib/openai";
import { findScholarships } from "../lib/scholarships";
import {
    chatSuggestionsMessages,
    chatSystemMessage,
    compareMessages,
    dailyInsightMessages,
    Lang,
    marketMessages,
    recommendationsMessages,
    translateMessages,
    UserProfile,
} from "../lib/prompts";
import { allowanceOf, LIMIT_MESSAGES, releaseAiRequest, takeAiRequest, today, withAiUsage } from "../lib/ai-usage";
import { authUser } from "./auth";

export const aiRouter = Router();

// GET /api/ai/allowance — how many scholarship searches and plan builds the
// student has left this month. Declared before the middleware below, so
// reading it is not counted as an AI request.
aiRouter.get("/allowance", (req, res) => {
  const user = authUser(req);
  if (!user) return res.status(401).json({ error: "Please sign in to use this feature." });
  if (user.role !== "student") return res.status(403).json({ error: "This feature is available to student accounts." });
  return res.json(allowanceOf(user.id));
});

// Every AI call costs OpenAI credit, so only a signed-in student whose account
// still exists may use these routes, within a daily allowance per account
// (lib/ai-usage.ts). Counters are stored in the database, so a restart does
// not reset them, and each call's tokens are recorded for the owner's view.
aiRouter.use((req, res, next) => {
  const user = authUser(req);
  if (!user) return res.status(401).json({ error: "Please sign in to use this feature." });
  if (user.role !== "student") return res.status(403).json({ error: "This feature is available to student accounts." });
  const row = db.prepare("SELECT school_id AS schoolId FROM users WHERE id = ?").get(user.id) as { schoolId: string | null } | undefined;
  if (!row) return res.status(401).json({ error: "Invalid or expired session." });

  const route = req.path.replace(/^\/+|\/+$/g, "") || "other";
  const limit = takeAiRequest(user.id, row.schoolId, route);
  if (limit) return res.status(429).json({ error: LIMIT_MESSAGES[limit], limit });
  // A failure on our side (5xx) does not use up the student's allowance.
  const day = today();
  res.on("finish", () => {
    if (res.statusCode >= 500) releaseAiRequest(user.id, route, day);
  });
  withAiUsage(user.id, route, () => next());
});

const MAX_CHAT_TURNS = 40;
const MAX_CHAT_CHARS = 8000;

function getLang(value: unknown): Lang {
  return value === "ar" || value === "fr" ? value : "en";
}

// POST /api/ai/recommendations
// body: { profile: {...}, lang?: "en" | "ar" | "fr" }
aiRouter.post("/recommendations", async (req, res) => {
  const profile = (req.body?.profile ?? {}) as UserProfile;
  const lang = getLang(req.body?.lang);
  try {
    const result = await chatJSON(recommendationsMessages(profile, lang), 0.6);
    res.json(result);
  } catch (err) {
    console.error("AI recommendations error:", err);
    res.status(502).json({ error: "Failed to generate recommendations." });
  }
});

// POST /api/ai/daily-insight
// One insight is generated per date by the client and then cached in the
// student's persisted profile, avoiding a new AI call on every dashboard load.
aiRouter.post("/daily-insight", async (req, res) => {
  const profile = (req.body?.profile ?? {}) as UserProfile;
  const recommendations = req.body?.recommendations ?? null;
  const lang = getLang(req.body?.lang);
  const requestedDate = typeof req.body?.date === "string" ? req.body.date : "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
    ? requestedDate
    : new Date().toISOString().slice(0, 10);

  try {
    const result = await chatJSON<{ title: string; insight: string; action: string }>(
      dailyInsightMessages(profile, recommendations, date, lang),
      0.7
    );
    res.json(result);
  } catch (err) {
    console.error("AI daily insight error:", err);
    res.status(502).json({ error: "Failed to generate today's insight." });
  }
});

// POST /api/ai/market
// body: { profile: {...}, lang?: "en" | "ar" | "fr" }
aiRouter.post("/market", async (req, res) => {
  const profile = (req.body?.profile ?? {}) as UserProfile;
  const lang = getLang(req.body?.lang);
  try {
    const result = await chatJSON(marketMessages(profile, lang), 0.6);
    res.json(result);
  } catch (err) {
    console.error("AI market error:", err);
    res.status(502).json({ error: "Failed to generate market insights." });
  }
});

// POST /api/ai/scholarships
// body: { profile: {...}, lang?: "en" | "ar" | "fr" }
// Live web search of official sources first; honest fallback if unavailable.
// Results are stable: they only change when the student asks for a refresh.
aiRouter.post("/scholarships", async (req, res) => {
  const profile = (req.body?.profile ?? {}) as UserProfile;
  const lang = getLang(req.body?.lang);
  try {
    res.json(await findScholarships(profile, lang));
  } catch (err) {
    console.error("AI scholarships error:", err);
    res.status(502).json({ error: "Failed to generate scholarships." });
  }
});

// POST /api/ai/compare
// body: { profile: {...}, majors: string[], lang?: "en" | "ar" | "fr" }
aiRouter.post("/compare", async (req, res) => {
  const profile = (req.body?.profile ?? {}) as UserProfile;
  const lang = getLang(req.body?.lang);
  const majors = Array.isArray(req.body?.majors)
    ? (req.body.majors as unknown[]).filter((m): m is string => typeof m === "string").slice(0, 10)
    : [];
  const focus = typeof req.body?.focus === "string" ? req.body.focus : undefined;
  if (majors.length < 2) {
    return res.status(400).json({ error: "Provide at least two majors to compare." });
  }
  try {
    const result = await chatJSON(compareMessages(profile, majors, lang, focus), 0.5);
    res.json(result);
  } catch (err) {
    console.error("AI compare error:", err);
    res.status(502).json({ error: "Failed to generate comparison." });
  }
});

// POST /api/ai/translate
// body: { data: any, lang?: "en" | "ar" | "fr", preserve?: string[] }
// Localizes already-generated content WITHOUT regenerating it: only the
// human-readable text is translated; numbers, scores and enums stay identical.
aiRouter.post("/translate", async (req, res) => {
  const data = req.body?.data;
  const lang = getLang(req.body?.lang);
  const preserve = Array.isArray(req.body?.preserve)
    ? (req.body.preserve as unknown[]).filter((k): k is string => typeof k === "string")
    : [];
  if (data === undefined || data === null) {
    return res.status(400).json({ error: "Provide data to translate." });
  }
  try {
    const result = await chatJSON(translateMessages(data, lang, preserve), 0.2);
    res.json(result);
  } catch (err) {
    console.error("AI translate error:", err);
    res.status(502).json({ error: "Failed to translate content." });
  }
});

// POST /api/ai/chat-suggestions
// body: { profile: {...}, lang?: "en" | "ar" | "fr" }
aiRouter.post("/chat-suggestions", async (req, res) => {
  const profile = (req.body?.profile ?? {}) as UserProfile;
  const lang = getLang(req.body?.lang);
  try {
    const result = await chatJSON<{ suggestions: string[] }>(chatSuggestionsMessages(profile, lang), 0.7);
    res.json(result);
  } catch (err) {
    console.error("AI chat-suggestions error:", err);
    res.status(502).json({ error: "Failed to generate suggestions." });
  }
});

// POST /api/ai/chat
// body: { messages: {role, content}[], profile?: {...}, lang?: "en" | "ar" | "fr" }
aiRouter.post("/chat", async (req, res) => {
  const profile = (req.body?.profile ?? {}) as UserProfile;
  const lang = getLang(req.body?.lang);
  const history = Array.isArray(req.body?.messages)
    ? (req.body.messages as ChatMessage[])
    : [];

  const messages: ChatMessage[] = [
    chatSystemMessage(profile, lang),
    // The most recent turns only, each capped: keeps one request's cost bounded.
    ...history
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .slice(-MAX_CHAT_TURNS)
      .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHAT_CHARS) })),
  ];

  try {
    const reply = await chat(messages, { temperature: 0.8 });
    res.json({ reply });
  } catch (err) {
    console.error("AI chat error:", err);
    res.status(502).json({ error: "Failed to get a reply from the advisor." });
  }
});
