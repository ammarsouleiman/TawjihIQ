import { Router } from "express";
import { randomUUID } from "crypto";
import { db } from "../db";
import { basePlanOf, customOf, planByLangOf, progressOf } from "../lib/plan";
import { authUserId, parseProfile } from "./auth";

export const notificationsRouter = Router();

type NotifPrefs = {
  push?: boolean;
  reminders?: boolean;
  updates?: boolean;
  tips?: boolean;
};

type Localized = { en: string; ar: string; fr: string };
type Built = { id: string; pref: keyof NotifPrefs; target: string; title: Localized; body: Localized; time: Localized };

const eventCatalog = {
  plan_ready: {
    pref: "updates", target: "plan",
    title: { en: "Your plan is ready", ar: "خطتك جاهزة", fr: "Votre plan est prêt" },
    body: { en: "Your readiness for each goal and your dated tasks are ready to follow.", ar: "جاهزيتك لكل هدف ومهامك مع مواعيدها جاهزة للمتابعة.", fr: "Votre niveau de préparation pour chaque objectif et vos tâches datées sont prêts." },
  },
  recommendations_ready: {
    pref: "updates", target: "results",
    title: { en: "Your major matches are ready", ar: "تخصصاتك المطابقة جاهزة", fr: "Vos spécialisations recommandées sont prêtes" },
    body: { en: "TawjihIQ completed your personalized major recommendations.", ar: "أكمل توجيه توصيات التخصصات المخصصة لك.", fr: "TawjihIQ a terminé vos recommandations de spécialisations personnalisées." },
  },
  market_ready: {
    pref: "updates", target: "market",
    title: { en: "Job-market analysis ready", ar: "تحليل سوق العمل جاهز", fr: "Analyse du marché du travail prête" },
    body: { en: "New demand and career-trend insights were generated for your fields.", ar: "تم إنشاء رؤى جديدة حول الطلب واتجاهات المهن في مجالاتك.", fr: "De nouvelles analyses de la demande et des tendances des métiers ont été générées pour vos domaines." },
  },
  scholarships_ready: {
    pref: "updates", target: "scholarships",
    title: { en: "Scholarship matches are ready", ar: "المنح المطابقة جاهزة", fr: "Vos bourses recommandées sont prêtes" },
    body: { en: "A new set of funding opportunities was generated for your profile.", ar: "تم إنشاء مجموعة جديدة من فرص التمويل المناسبة لملفك.", fr: "Une nouvelle sélection d'opportunités de financement a été générée pour votre profil." },
  },
  comparison_ready: {
    pref: "updates", target: "compare",
    title: { en: "Your major comparison is ready", ar: "مقارنة التخصصات جاهزة", fr: "Votre comparaison de spécialisations est prête" },
    body: { en: "The selected majors were compared side by side to help you decide.", ar: "تمت مقارنة التخصصات المختارة جنبًا إلى جنب لمساعدتك في القرار.", fr: "Les spécialisations choisies ont été comparées côte à côte pour vous aider à décider." },
  },
  major_saved: {
    pref: "tips", target: "shortlist",
    title: { en: "Major saved", ar: "تم حفظ التخصص", fr: "Spécialisation enregistrée" },
    body: { en: "A major was added to your shortlist.", ar: "تمت إضافة تخصص إلى قائمتك المحفوظة.", fr: "Une spécialisation a été ajoutée à votre sélection." },
  },
  scholarship_saved: {
    pref: "tips", target: "shortlist",
    title: { en: "Scholarship saved", ar: "تم حفظ المنحة", fr: "Bourse enregistrée" },
    body: { en: "A scholarship was added to your saved opportunities.", ar: "تمت إضافة منحة إلى الفرص المحفوظة لديك.", fr: "Une bourse a été ajoutée à vos opportunités enregistrées." },
  },
} as const satisfies Record<string, { pref: keyof NotifPrefs; target: string; title: Localized; body: Localized }>;

type NotificationEvent = keyof typeof eventCatalog;

/** Record a trusted event from the server itself (never from client input). */
export function recordEvent(userId: string, event: NotificationEvent, details?: Record<string, unknown>) {
  try {
    const raw = details ? JSON.stringify(details) : null;
    db.prepare("INSERT INTO user_notifications (id, user_id, event_type, details) VALUES (?, ?, ?, ?)")
      .run(randomUUID(), userId, event, raw && raw.length <= 2000 ? raw : null);
  } catch (err) {
    console.error("[notifications] could not record event:", err);
  }
}

function relativeTime(value: string, lang: "en" | "ar" | "fr"): string {
  const parsed = new Date(`${value.replace(" ", "T")}Z`).getTime();
  const minutes = Math.max(0, Math.floor((Date.now() - parsed) / 60000));
  if (minutes < 1) return lang === "ar" ? "الآن" : lang === "fr" ? "À l'instant" : "Just now";
  if (minutes < 60) return lang === "ar" ? `منذ ${minutes} د` : lang === "fr" ? `Il y a ${minutes} min` : `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return lang === "ar" ? `منذ ${hours} س` : lang === "fr" ? `Il y a ${hours} h` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return lang === "ar" ? `منذ ${days} ي` : lang === "fr" ? `Il y a ${days} j` : `${days}d ago`;
}

// POST /api/notifications/event
// Records trusted application events. Copy and navigation targets come from the
// server catalog, so clients cannot inject arbitrary notification content.
notificationsRouter.post("/event", (req, res) => {
  const userId = authUserId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  const event = req.body?.event as NotificationEvent;
  if (!event || !(event in eventCatalog) || event === "plan_ready") {
    return res.status(400).json({ error: "Unknown notification event." });
  }
  const rawDetails = req.body?.details && typeof req.body.details === "object"
    ? JSON.stringify(req.body.details)
    : null;
  const details = rawDetails && rawDetails.length <= 2000 ? rawDetails : null;
  const id = randomUUID();
  db.prepare("INSERT INTO user_notifications (id, user_id, event_type, details) VALUES (?, ?, ?, ?)")
    .run(id, userId, event, details);
  return res.status(201).json({ id });
});

// POST /api/notifications/read
notificationsRouter.post("/read", (req, res) => {
  const userId = authUserId(req);
  if (!userId) return res.status(401).json({ error: "Not authenticated." });
  const ids = Array.isArray(req.body?.ids)
    ? (req.body.ids as unknown[]).filter((id): id is string => typeof id === "string").slice(0, 100)
    : [];
  if (!ids.length) return res.json({ ok: true });

  const placeholders = ids.map(() => "?").join(",");
  db.prepare(`UPDATE user_notifications SET read_at = datetime('now') WHERE user_id = ? AND id IN (${placeholders})`)
    .run(userId, ...ids);

  // Legacy/derived reminders use stable string ids and remain profile-backed.
  const row = db.prepare("SELECT profile FROM users WHERE id = ?").get(userId) as { profile: string | null } | undefined;
  if (row) {
    const profile = parseProfile(row.profile);
    const previous = Array.isArray(profile.seenNotifications) ? profile.seenNotifications as string[] : [];
    profile.seenNotifications = Array.from(new Set([...previous, ...ids])).slice(-500);
    db.prepare("UPDATE users SET profile = ? WHERE id = ?").run(JSON.stringify(profile), userId);
  }
  return res.json({ ok: true });
});

// GET /api/notifications?lang=en|ar|fr  (Authorization: Bearer <token>)
// Notifications are derived from the signed-in user's profile and filtered by
// their saved notificationPrefs. Same profile-JSON model as the rest of the
// app — no separate table.
notificationsRouter.get("/", (req, res) => {
  const userId = authUserId(req);
  if (!userId) return res.json([]);

  const row = db
    .prepare("SELECT profile FROM users WHERE id = ?")
    .get(userId) as { profile: string | null } | undefined;
  if (!row) return res.json([]);

  const profile = parseProfile(row.profile);
  const lang: "en" | "ar" | "fr" = req.query.lang === "ar" || req.query.lang === "fr" ? req.query.lang : "en";
  const unreadOnly = req.query.unread === "1";
  const prefs = (profile.notificationPrefs ?? {}) as NotifPrefs;
  // Unset prefs default to on (matches the frontend defaults). `push` is the
  // master switch: when off, the user receives nothing.
  const enabled = (k: keyof NotifPrefs) => prefs.push !== false && prefs[k] !== false;

  const recMap = profile.recommendationsByLang;
  const hasRecs = !!recMap && typeof recMap === "object" && Object.keys(recMap as object).length > 0;
  const basePlan = basePlanOf(profile);
  const marketMap = profile.marketByLang;
  const hasMarket = !!marketMap && typeof marketMap === "object" && Object.keys(marketMap as object).length > 0;
  const savedMajors = Array.isArray(profile.savedMajors) ? profile.savedMajors : [];
  const savedScholarships = Array.isArray(profile.savedScholarships) ? profile.savedScholarships : [];
  // Mirrors the frontend's required personal fields for a "complete" profile.
  const REQUIRED_FIELDS = ["fullName", "age", "country", "city", "school", "educationLevel", "preferredLanguage"];
  const profileComplete = REQUIRED_FIELDS.every((k) => {
    const v = (profile as Record<string, unknown>)[k];
    return typeof v === "string" && v.trim() !== "";
  });
  // Ids the user has already opened — never resurfaced (same profile-JSON model).
  const seen = Array.isArray(profile.seenNotifications) ? (profile.seenNotifications as string[]) : [];

  const eventRows = db.prepare(`
    SELECT id, event_type, created_at
    FROM user_notifications
    WHERE user_id = ? ${unreadOnly ? "AND read_at IS NULL" : ""}
    ORDER BY created_at DESC
    LIMIT 100
  `).all(userId) as { id: string; event_type: string; created_at: string }[];

  const eventNotifications = eventRows.flatMap((row) => {
    const definition = eventCatalog[row.event_type as NotificationEvent];
    if (!definition || !enabled(definition.pref)) return [];
    return [{
      id: row.id,
      target: definition.target,
      title: definition.title[lang],
      body: definition.body[lang],
      time: relativeTime(row.created_at, lang),
    }];
  });
  const recordedEventTypes = new Set(
    (db.prepare("SELECT DISTINCT event_type FROM user_notifications WHERE user_id = ?").all(userId) as { event_type: string }[])
      .map((row) => row.event_type)
  );

  const built: Built[] = [];

  if (!profileComplete) {
    built.push({
      id: "complete-profile",
      pref: "reminders",
      target: "setup",
      title: { en: "Complete your profile", ar: "أكمل ملفك الشخصي", fr: "Complétez votre profil" },
      body: {
        en: "Add your details so we can tailor recommendations to you.",
        ar: "أضف بياناتك حتى نخصّص التوصيات بما يناسبك.",
        fr: "Ajoutez vos informations pour que nous puissions personnaliser vos recommandations.",
      },
      time: { en: "Reminder", ar: "تذكير", fr: "Rappel" },
    });
  }

  if (hasRecs && !basePlan) {
    built.push({
      id: "build-plan",
      pref: "reminders",
      target: "plan",
      title: { en: "Build your plan", ar: "ابنِ خطتك", fr: "Créez votre plan" },
      body: {
        en: "Choose the majors you're aiming for to see how ready you are and what to do next.",
        ar: "اختر التخصصات التي تستهدفها لتعرف مدى جاهزيتك وما عليك فعله بعد ذلك.",
        fr: "Choisissez les spécialisations visées pour voir votre niveau de préparation et la suite à donner.",
      },
      time: { en: "Reminder", ar: "تذكير", fr: "Rappel" },
    });
  }

  // Plan deadlines: due within a week, or already overdue. The id embeds the
  // date, so a task whose date changes surfaces again.
  if (basePlan) {
    const progress = progressOf(profile);
    const localized = planByLangOf(profile)[lang];
    const today = new Date().toISOString().slice(0, 10);
    const weekAhead = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    const titleOf = (id: string, fallback: string) =>
      (localized?.id === basePlan.plan.id ? localized.tasks.find((x) => x.id === id)?.title : undefined) ?? fallback;
    const due = [
      ...basePlan.plan.tasks.map((x) => ({ id: x.id, title: titleOf(x.id, x.title), due: x.due })),
      ...customOf(profile).map((c) => ({ id: c.id, title: c.title, due: c.due })),
    ]
      .filter((x) => x.due && !progress[x.id] && x.due <= weekAhead)
      .sort((a, b) => a.due.localeCompare(b.due))
      .slice(0, 5);
    for (const x of due) {
      const overdue = x.due < today;
      built.push({
        id: `plan-${overdue ? "overdue" : "due"}-${x.id}-${x.due}`,
        pref: "reminders",
        target: "plan",
        title: overdue
          ? { en: "Task overdue", ar: "مهمة متأخرة", fr: "Tâche en retard" }
          : { en: "Deadline coming up", ar: "موعد يقترب", fr: "Échéance proche" },
        body: { en: `${x.title} — ${x.due}`, ar: `${x.title} — ${x.due}`, fr: `${x.title} — ${x.due}` },
        time: { en: "Reminder", ar: "تذكير", fr: "Rappel" },
      });
    }
  }

  if (hasRecs && !recordedEventTypes.has("recommendations_ready")) {
    built.push({
      id: "recs-ready",
      pref: "updates",
      target: "results",
      title: { en: "Your matches are ready", ar: "توصياتك جاهزة", fr: "Vos recommandations sont prêtes" },
      body: {
        en: "We've matched you with majors that fit your profile. Open Majors to explore them.",
        ar: "طابقناك مع تخصصات تناسب ملفك. افتح التخصصات لاستكشافها.",
        fr: "Nous avons trouvé des spécialisations adaptées à votre profil. Ouvrez Spécialisations pour les découvrir.",
      },
      time: { en: "New", ar: "جديد", fr: "Nouveau" },
    });
  }

  if (hasMarket && !recordedEventTypes.has("market_ready")) {
    built.push({
      id: "market-ready",
      pref: "updates",
      target: "market",
      title: { en: "Explore your job market", ar: "استكشف سوق العمل", fr: "Explorez votre marché du travail" },
      body: {
        en: "Demand and salary insights for your fields are ready to view.",
        ar: "رؤى الطلب والرواتب لمجالاتك جاهزة للعرض.",
        fr: "Les analyses de la demande et des salaires pour vos domaines sont prêtes.",
      },
      time: { en: "New", ar: "جديد", fr: "Nouveau" },
    });
  }

  if (savedMajors.length >= 2) {
    built.push({
      id: "compare-shortlist",
      pref: "tips",
      target: "shortlist",
      title: { en: "Compare your shortlist", ar: "قارن قائمتك المختصرة", fr: "Comparez votre sélection" },
      body: {
        en: `You've saved ${savedMajors.length} majors — compare them side by side to decide.`,
        ar: `حفظت ${savedMajors.length} تخصصات — قارنها جنبًا إلى جنب لتقرّر.`,
        fr: `Vous avez enregistré ${savedMajors.length} spécialisations — comparez-les côte à côte pour décider.`,
      },
      time: { en: "Tip", ar: "نصيحة", fr: "Conseil" },
    });
  }

  if (savedScholarships.length >= 1 && !recordedEventTypes.has("scholarship_saved")) {
    built.push({
      id: "saved-scholarships",
      pref: "tips",
      target: "shortlist",
      title: { en: "Track your scholarships", ar: "تابع منحك الدراسية", fr: "Suivez vos bourses" },
      body: {
        en: `You've saved ${savedScholarships.length} scholarship${savedScholarships.length > 1 ? "s" : ""} — keep an eye on their deadlines.`,
        ar: `حفظت ${savedScholarships.length} منحة — تابع مواعيدها النهائية.`,
        fr: `Vous avez enregistré ${savedScholarships.length} bourse${savedScholarships.length > 1 ? "s" : ""} — surveillez leurs dates limites.`,
      },
      time: { en: "Tip", ar: "نصيحة", fr: "Conseil" },
    });
  }

  const derivedNotifications = built
    .filter((n) => enabled(n.pref) && !seen.includes(n.id))
    .map((n) => ({ id: n.id, target: n.target, title: n.title[lang], body: n.body[lang], time: n.time[lang] }));

  return res.json([...eventNotifications, ...derivedNotifications]);
});
