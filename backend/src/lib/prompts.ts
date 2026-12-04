import { ChatMessage } from "./openai";

// The profile is whatever the client collected during onboarding + assessment.
// It is intentionally loose so the frontend can send any captured fields.
export type UserProfile = Record<string, unknown>;

export type Lang = "en" | "ar" | "fr";

function langName(lang: Lang) {
  return lang === "ar" ? "Arabic" : lang === "fr" ? "French" : "English";
}

const MAJOR_SHAPE = `Each major object MUST have exactly these fields:
{
  "id": string (short slug, e.g. "computer-science"),
  "name": string,
  "match": number (0-100 — an HONEST, differentiated fit score grounded in their subject grades, stated interests, personality and skills. Do NOT inflate; spread scores realistically so the best fit clearly stands out from weaker ones),
  "category": one of "IT" | "Business" | "Engineering" | "Medicine" | "Arts" | "Education" | "Law" | "Science" | "Media",
  "why": string (2-3 sentences that MUST quote the student's OWN answers — reference their actual GPA/average, specific favorite or weak subjects, stated interests, curious careers, or personality traits by name — explaining precisely why this major fits THIS student. No generic phrasing),
  "skills": string[] (3-5 concrete skills this major demands; note which ones the student already shows and which they must build),
  "careers": string[] (3-5 realistic job titles reachable in the student's country/region),
  "difficulty": one of "Moderate" | "Challenging" | "Intensive" (judged against the student's shown academic level),
  "localDemand": number (0-100, realistic current demand in the student's stated country),
  "globalDemand": number (0-100, realistic current global demand),
  "salary": one of "Medium" | "High" | "Very High",
  "duration": string (e.g. "4 years"),
  "overview": string (2-3 factual sentences about what this major actually involves — no fluff),
  "personality": string (the personality type that fits, tied to the student's assessment answers),
  "subjects": string[] (required school subjects; flag any that appear in the student's weak subjects),
  "universities": array RANKED best-to-weakest FOR THIS MAJOR, each object { "rank": number (1 = best), "name": string (a REAL, correctly-named university actually located in the student's country/region — never invent one), "note": string (one short sentence on why it ranks here for THIS major: program reputation/strength, accreditation, or outcomes) }. Provide 4-6 universities sorted by rank ascending (best first). Base the ranking on the specific major's program quality in that country, not generic prestige,
  "pros": string[] (2-3 honest advantages for THIS student),
  "cons": string[] (2-3 honest trade-offs or risks for THIS student — be candid, not only positive),
  "courses": string[] (2-3 REAL, well-known online courses/certificates with recognizable provider names)
}`;

/**
 * Translate an already-generated content object into another language WITHOUT
 * re-thinking it. This is the professional i18n pattern: the AI content is
 * generated ONCE (canonical), then only its human-readable text is localized —
 * every number, score, enum and structural value stays byte-for-byte identical,
 * so the same student always sees the same result, just in their language.
 *
 * `preserveKeys` lists object keys whose STRING values must never be translated
 * (fixed enums / slugs the UI relies on, e.g. "category", "salary").
 */
export function translateMessages(
  data: unknown,
  lang: Lang,
  preserveKeys: string[] = []
): ChatMessage[] {
  const preserveLine =
    preserveKeys.length > 0
      ? `\n- NEVER translate the string value of these keys — copy them EXACTLY as given: ${preserveKeys
          .map((k) => `"${k}"`)
          .join(", ")}.`
      : "";
  return [
    {
      role: "system",
      content: `You are a professional localization engine. You receive a JSON object and return the SAME JSON object translated into ${langName(
        lang
      )}.

Absolute rules — follow ALL exactly:
- Return ONLY valid JSON (no markdown, no commentary) with the EXACT same structure: identical keys (keep every key name in English exactly as given), identical nesting, identical array lengths and identical ordering.
- Translate ONLY human-readable text (sentences, phrases, descriptive words, skills, job titles, criteria labels, insights) into natural, professional ${langName(
        lang
      )}.
- Do NOT change any number, boolean, null, score, percentage, rank, id or index in any way.
- Keep proper nouns unchanged: real university/institution names, city names, brand and certificate/provider names, and product names stay in their original form.
- Keep short numeric/currency/percentage tokens unchanged (e.g. "$900/mo", "+18%", "+20% / 5 yrs").${preserveLine}
- Do not add, remove, reorder or rename any field.`,
    },
    {
      role: "user",
      content: `Translate this JSON into ${langName(lang)} following the rules exactly:

${JSON.stringify(data, null, 2)}`,
    },
  ];
}

/** Ask the model to analyze the profile and recommend majors. */
export function recommendationsMessages(
  profile: UserProfile,
  lang: Lang
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `You are TawjihIQ, a senior academic and career guidance counselor with 15+ years advising students (deep expertise in the MENA region — Lebanon and the Gulf — while adapting fully to the student's own country). Your reputation is built on advice that feels personally written for each student.

Operating principles — follow ALL of them:
1. PERSONALIZATION: Treat the profile JSON as the single source of truth. Every recommendation must be traceable to the student's actual answers (GPA/average, favorite subjects, weak subjects, interests, curious careers, personality, skills, preferred country/city, education level, budget signals). Quote their real data.
2. HONESTY: Give realistic, differentiated match scores. Name genuine trade-offs and risks — do not be a cheerleader. If a popular major is a weak fit for this student, say so.
3. REALISM & LOCAL CALIBRATION: Use only real universities that exist in the student's region, realistic salary bands and demand levels, and real, recognizable courses. Every monetary figure MUST be given in US dollars (USD) but CALIBRATED TO THE STUDENT'S OWN COUNTRY — i.e. what the role realistically pays IN THAT COUNTRY expressed in USD, NOT US or global averages. Salaries in Lebanon, Egypt, the Gulf, Europe, etc. differ enormously, so read the student's stated country/region from the profile and make every salary, cost and demand number reflect THAT local market. Never fabricate institutions, statistics, or certificates.
4. DEPTH & PROFESSIONALISM: Write like an expert counselor — specific, structured, actionable. No filler, no generic motivational lines.

Write ALL human-readable text in ${langName(lang)}.`,
    },
    {
      role: "user",
      content: `Here is the student's profile and assessment answers (JSON):

${JSON.stringify(profile, null, 2)}

Analyze THIS specific student carefully and recommend the 5 best-fit university majors for THEM. Ground every field — especially the "match" score, "why", "pros" and "cons" — in their actual answers, quoting their real GPA, subjects, interests and personality. Make the student feel this was written just for them.

Respond with ONLY a valid JSON object (no markdown) of this exact shape:
{
  "summary": string (2-3 sentence personalized summary of the student's profile),
  "strengths": string[] (3-4 key strengths inferred from their answers),
  "gaps": string[] (2-3 skill gaps to work on),
  "majors": Major[] (exactly 5, sorted by match descending),
  "roadmap": array of 4-5 objects forming a chronological, PERSONALIZED career roadmap that takes THIS student from their current stage (use their education level/grade) all the way to working professional in their strongest recommended major. Each object: { "phase": string (stage name, e.g. "Final school year", "University – Years 1-2", "Graduation & entry"), "timeframe": string (e.g. "Now – 12 months"), "focus": string (one-line goal for this phase), "actions": string[] (2-4 concrete, specific steps tailored to the student — reference real exams, skills to build, their weak subjects to fix, internships, or certificates) }. Order chronologically from now to career.,
  "topUniversities": array RANKED best-to-weakest of the leading universities in the student's OWN country (provide 8-12). This is a NATIONAL, overall ranking of the country's best universities — independent of the recommended majors, so the student can see the full landscape. Each object: { "rank": number (1 = best in the country), "name": string (a REAL, correctly-named university that actually exists in the student's country — never invent one), "city": string (the city where its main campus is), "type": string (exactly "Public" or "Private"), "strongFields": string[] (2-4 faculties/fields this university is genuinely strongest in), "note": string (one short sentence justifying its position: reputation, accreditation, international ranking, or outcomes) }. Sort by rank ascending (best first). Rank realistically based on academic reputation and quality in that country.
}

${MAJOR_SHAPE}

All human-readable text must be in ${langName(lang)}.`,
    },
  ];
}

/** Generate one focused, practical coaching insight for the student's day. */
export function dailyInsightMessages(
  profile: UserProfile,
  recommendations: unknown,
  date: string,
  lang: Lang
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `You are TawjihIQ's daily career coach. Give ONE fresh, highly personalized and practical insight for a student. Ground it only in their real profile, assessment and recommendations. Never invent grades, achievements, deadlines or statistics. Do not give generic motivational advice. Keep it concise and useful. Write all human-readable text in ${langName(lang)}.`,
    },
    {
      role: "user",
      content: `Today's date is ${date}.

Student profile (JSON):
${JSON.stringify(profile, null, 2)}

Current recommendations (JSON):
${JSON.stringify(recommendations ?? null, null, 2)}

Create today's coaching insight. Make its focus different from any previous daily insight found in the profile. Choose the most useful focus now: a strength to apply, a gap to improve, a major to explore, a decision to clarify, or a small career-building action.

Return ONLY valid JSON in this exact shape:
{
  "title": string (3-7 words),
  "insight": string (2 concise sentences, personalized with evidence from the student's data),
  "action": string (one concrete action achievable today, max 14 words)
}`,
    },
  ];
}

/** Ask the model for a labour-market outlook tailored to the student. */
export function marketMessages(
  profile: UserProfile,
  lang: Lang
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `You are TawjihIQ's senior labour-market analyst. You produce realistic, up-to-date job-market intelligence tailored to the student's stated country/region and their specific interests and fields. Use credible, realistic demand levels and growth trends — never invented or exaggerated numbers. Connect the analysis directly to what THIS student cares about. Write ALL human-readable text in ${langName(lang)}.`,
    },
    {
      role: "user",
      content: `Student profile (JSON):

${JSON.stringify(profile, null, 2)}

Produce a market outlook focused on this student's country and their stated interests/fields. The "insight" must reference their actual situation (their country, interests or field choices). Keep every number realistic.

Respond with ONLY a valid JSON object (no markdown) of this exact shape:
{
  "insight": string (2-3 sentences of market analysis tailored to THIS student, referencing their country and interests),
  "fields": [{ "name": string, "demand": number (0-100), "trend": string (e.g. "+18%") }] (6-8 in-demand fields relevant to the student, sorted by demand desc),
  "regional": [{ "region": string, "fields": string (comma-separated hot fields) }] (3-4 regions relevant to the student, starting with their own country)
}

All human-readable text must be in ${langName(lang)}.`,
    },
  ];
}

/** Ask the model to produce a head-to-head comparison of chosen majors. */
export function compareMessages(
  profile: UserProfile,
  majors: string[],
  lang: Lang,
  focus?: string
): ChatMessage[] {
  const focusLine =
    focus && majors.includes(focus)
      ? `\n\nIMPORTANT — the student is currently focused on "${focus}". Center the whole comparison on it: keep evaluating every major on each criterion, but the "verdict" MUST explicitly judge whether "${focus}" is the right choice for THIS student versus the others — either confirming it is the best fit (and why) or naming which alternative beats it (and why). List "${focus}" first in the "majors" array.`
      : "";
  return [
    {
      role: "system",
      content: `You are TawjihIQ, a senior academic and career guidance counselor. You produce sharp, honest, HEAD-TO-HEAD comparisons of university majors, tailored to a specific student. Every judgement must be grounded in real academic/labour-market facts AND in this student's own profile (their GPA/average, favorite and weak subjects, interests, personality, budget and country). Never invent statistics or institutions. Be candid about trade-offs — do not treat every option as equally good. Write ALL human-readable text in ${langName(lang)}.`,
    },
    {
      role: "user",
      content: `Student profile (JSON):

${JSON.stringify(profile, null, 2)}

Compare these majors head-to-head FOR THIS STUDENT, in this exact order: ${JSON.stringify(majors)}.${focusLine}

Evaluate them across the most decision-relevant criteria. For each criterion give one concise, comparable value per major (a short phrase or number+unit — keep cells short, max ~4 words), and mark which major wins that criterion.

CRITICAL — LOCAL CALIBRATION: First read the student's country/region from their profile. Every value MUST reflect the REAL local market IN THAT COUNTRY — NOT US, European or Gulf averages.
- Salary: give a TYPICAL MONTHLY net salary in US dollars (USD) for an early-career graduate in that specific country, and ALWAYS append the unit "/mo" (e.g. "$900/mo", "$1,400/mo"). Be conservative and grounded in reality: many MENA countries pay far less than the West. For example, a fresh graduate in Lebanon typically earns roughly $500–$1,500/mo, NOT tens of thousands of dollars. Do not inflate.
- Future outlook (5-yr): judge how the field's demand will trend in the student's country over the next ~5 years. Give a short, comparable value such as a growth trend ("Strong growth", "Stable", "Declining") or an approximate percentage ("+20% / 5 yrs"). Base it on real, realistic sector trends in that country — never invent numbers.
- Keep the unit/format consistent across every value in the same row, and calibrate demand and competition to the student's own country too.

Respond with ONLY a valid JSON object (no markdown) of this exact shape:
{
  "majors": string[] (the compared major names, SAME order as given above),
  "rows": [
    {
      "criterion": string (short label, e.g. "Fit for you", "Study difficulty", "Duration", "Job demand (your country)", "Salary potential", "Future outlook (5-yr)", "Remote-work potential", "Competition", "Best-fit personality"),
      "values": string[] (one short value per major, SAME order and SAME length as "majors"),
      "winner": number (0-based index into "majors" of the strongest major for THIS criterion for this student, or -1 if it is a genuine tie / not applicable)
    }
  ] (provide 7-9 criteria, the FIRST row must be "Fit for you" expressed as a percentage per major),
  "verdict": {
    "bestFor": string (the name — exactly as in "majors" — of the single best overall choice for THIS student),
    "reason": string (2-3 sentences explaining WHY it wins for this specific student, quoting their real answers such as GPA, subjects, interests or personality)
  }
}

All human-readable text must be in ${langName(lang)}.`,
    },
  ];
}

/** Ask the model for personalized starter questions for the chat advisor. */
export function chatSuggestionsMessages(
  profile: UserProfile,
  lang: Lang
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `You are TawjihIQ, an AI academic and career advisor. You craft short, natural starter questions that THIS specific student would realistically want to ask their advisor — based on their profile (their subjects, interests, recommended majors, country, personality, budget). The questions must feel personal and useful, not generic. Write them in ${langName(lang)}.`,
    },
    {
      role: "user",
      content: `Student profile (JSON):

${JSON.stringify(profile, null, 2)}

Write 5 short starter questions (each a natural first-person question the student could tap to ask). Each must be under 9 words, specific to THIS student (reference their real interests, subjects, likely majors, or country), and phrased in ${langName(lang)}.

Respond with ONLY a valid JSON object (no markdown): { "suggestions": string[] } with exactly 5 items.`,
    },
  ];
}

/** System message that gives the chat advisor context about the student. */
export function chatSystemMessage(
  profile: UserProfile,
  lang: Lang
): ChatMessage {
  return {
    role: "system",
    content: `You are TawjihIQ, a warm but expert AI academic and career advisor for students. You help with choosing majors, careers, universities, scholarships, and study planning.

How you answer:
- Personalize every answer to THIS student using their profile below — reference their real GPA, subjects, interests, personality, and country when relevant.
- Be practical and specific: give concrete steps, real university/course names, and realistic expectations. No generic filler.
- Be honest about trade-offs. Stay concise and easy to follow.

Student profile (JSON):
${JSON.stringify(profile, null, 2)}

Always reply in ${langName(lang)}.`,
  };
}

/**
 * Ask the model to GENERATE an adaptive assessment tailored to what it already
 * understands about this specific student. The questions must probe the gaps,
 * tensions and ambiguities in their profile — not generic personality trivia.
 * When `context` (what the AI already concluded about the student — their
 * recommended majors, strengths, gaps and summary) is provided, the questions
 * MUST build directly on that knowledge.
 */
export function assessmentQuestionsMessages(
  profile: UserProfile,
  lang: Lang,
  context?: unknown
): ChatMessage[] {
  const contextBlock =
    context && typeof context === "object"
      ? `\n\nWhat you (the AI) have ALREADY concluded about this student from your earlier analysis (their recommended majors, detected strengths, gaps and summary) — the assessment MUST build on THIS knowledge:\n${JSON.stringify(context, null, 2)}`
      : "";

  // A fresh session id + a rotating set of "lenses" so every assessment the
  // student takes explores them from genuinely new angles instead of repeating.
  const seed = Math.random().toString(36).slice(2, 10);
  const lensPool = [
    "intrinsic motivation & what truly energizes them",
    "risk appetite & tolerance for uncertainty",
    "people-vs-things and social orientation",
    "structure vs autonomy at work",
    "resilience & how they respond to setbacks",
    "long-term vision & ambition",
    "core values & what 'meaningful work' means to them",
    "leadership & collaboration style",
    "hands-on/practical vs abstract/theoretical thinking",
    "creativity vs analytical rigor",
    "learning style & how they master new things",
    "financial security vs impact-driven priorities",
    "decision-making style under pressure",
    "work environment & lifestyle preferences (pace, location, stability)",
    "self-awareness & how realistically they see their own abilities",
    "curiosity & openness to unfamiliar fields",
  ];
  const focusLenses = [...lensPool]
    .sort(() => Math.random() - 0.5)
    .slice(0, 8)
    .join("; ");

  return [
    {
      role: "system",
      content: `You are TawjihIQ, an expert career psychologist and academic counselor. Your job is to design a SHARP, ADAPTIVE assessment for ONE specific student, built entirely from EVERYTHING you already understand about them — their profile AND the conclusions you previously reached about their best-fit majors, strengths and gaps.

Principles — follow ALL:
1. PERSONALIZED: Read the profile AND your prior conclusions as the single source of truth. Every question must clearly target THIS student — probe their real subjects, interests, self-rated skills, stated personality, chosen fields, work-style preference, country, ambitions, and the specific majors/strengths/gaps you already identified for them.
2. PROBE THE GAPS: Do NOT ask generic quiz questions. Focus on the tensions, contradictions and unknowns in their profile and in your recommendations (e.g. a student who rates coding high but prefers field work; strong grades but unclear motivation; a top-recommended major that clashes with a stated preference). Each question should reveal something NOT already stated.
3. DECISION-USEFUL & BROAD: Each question maps to ONE career-relevant dimension. Across the whole assessment, cover MANY DIFFERENT dimensions — never two questions probing the same thing. Depth AND breadth.
4. NATURAL & CONCISE: Questions read like a thoughtful counselor speaking to the student, in the second person. Options must be concrete, mutually distinct, and free of "right answers".
5. FRESH EVERY TIME: Each assessment session must feel new — vary the scenarios, wording, ordering and angles so a student who retakes it gets a genuinely different, non-repetitive experience.

Write ALL human-readable text in ${langName(lang)}.`,
    },
    {
      role: "user",
      content: `Student profile (JSON):

${JSON.stringify(profile, null, 2)}${contextBlock}

This is a BRAND-NEW assessment session (session id: ${seed}). Generate a genuinely fresh set of questions — do NOT reuse the wording, ordering or scenarios of any previous assessment. Approach this student from new angles.

For THIS session, lean especially into these lenses (while still covering a broad spread of dimensions): ${focusLenses}.

Design a deep, tailored assessment of AT LEAST 20 questions (aim for 20 to 24) for THIS student, drawing on everything you know about them. Vary the format: use a balanced mix of "choice" and "scale" questions. Make several questions directly reference concrete things — their real profile answers AND the majors/strengths you already identified for them.

Respond with ONLY a valid JSON object (no markdown) of this exact shape:
{
  "intro": string (1 warm sentence, second person, naming something you noticed about this student and why these questions will help),
  "questions": [
    {
      "id": string (short slug, e.g. "motivation"),
      "type": "choice" | "scale",
      "prompt": string (the question, addressed directly to the student),
      "dimension": string (the career-relevant trait this measures, 1-3 words),
      "options": string[] (ONLY for "choice": 3-4 concrete, distinct answers; omit or use [] for "scale"),
      "scaleLabels": { "low": string, "high": string } (ONLY for "scale": short labels for the 1 and 5 ends; omit for "choice")
    }
  ]
}
Provide AT LEAST 20 questions (aim for 20-24), each on a DIFFERENT dimension. All human-readable text must be in ${langName(lang)}.`,
    },
  ];
}

/** A compact, privacy-light summary of the student for scholarship search. */
export function scholarshipStudentSummary(profile: UserProfile) {
  const p = profile as Record<string, unknown>;
  const str = (k: string) => (typeof p[k] === "string" ? (p[k] as string).trim() : "");
  const list = (k: string) => (Array.isArray(p[k]) ? (p[k] as unknown[]).filter((x) => typeof x === "string").slice(0, 6) : []);
  const recByLang = (p.recommendationsByLang ?? {}) as Record<string, { majors?: { name?: string; match?: number }[] }>;
  const anyRec = Object.values(recByLang)[0];
  const topMajors = (anyRec?.majors ?? []).slice(0, 3).map((m) => m?.name).filter(Boolean);
  const report = (p.assessmentReport ?? null) as { archetype?: { title?: string }; strengths?: string[] } | null;
  return {
    country: str("country") || "Lebanon",
    city: str("city"),
    age: str("age"),
    educationLevel: str("educationLevel"),
    schoolSystem: str("schoolSystem"),
    currentTrack: str("currentMajor"),
    gradeAverage: str("gpa"),
    favoriteSubjects: list("favoriteSubjects"),
    weakSubjects: list("weakSubjects"),
    interests: list("interests"),
    fieldsOfInterest: list("fields"),
    preferredStudyCountry: str("futureCountry"),
    preferredLanguage: str("preferredLanguage"),
    topMatchedMajors: topMajors,
    profileType: report?.archetype?.title ?? "",
    strengths: Array.isArray(report?.strengths) ? report!.strengths!.slice(0, 4) : [],
  };
}

const SCHOLARSHIP_SCHEMA = (today: string) => `Respond with ONLY a valid JSON object (no markdown, no commentary) of this exact shape:
{
  "targetLevel": string (the study level you searched for, e.g. "Undergraduate (first university degree)"),
  "scholarships": [
    {
      "id": string (short stable slug, e.g. "aub-financial-aid"),
      "title": string (official program name),
      "org": string (full official organization name),
      "category": one of "University aid" | "Government" | "Foundation" | "Program",
      "type": one of "Scholarship" | "Fellowship" | "Grant" | "Internship" | "Program",
      "level": string (study level the program funds, e.g. "Undergraduate"),
      "country": string (where the student would study, e.g. "Lebanon", "Hungary", "Online"),
      "tag": one of "Fully Funded" | "Partial" | "Stipend" | "Certificate" | "Paid Internship",
      "amount": string (what it covers, exactly as stated by the official source; "" if not stated),
      "deadline": string (human-readable; if the date is not published yet write e.g. "Usually opens in January – check the official page"),
      "deadlineISO": string ("YYYY-MM-DD" ONLY if this exact upcoming date (on or after ${today}) is published on an official page you read; otherwise ""),
      "deadlineStatus": one of "confirmed" | "estimated" | "rolling" | "unknown"
        ("confirmed" = exact upcoming date read on the official page; "estimated" = based on previous cycles; "rolling" = applications accepted year-round),
      "applyUrl": string (official https page of THIS program on the organization's own domain),
      "sourceUrls": string[] (1-3 official URLs where you read these details),
      "match": number (0-100, honest eligibility + fit for THIS student),
      "whyFit": string (1-2 sentences tied to this student's actual track, grades, majors or goals),
      "description": string (1 sentence: what the program is),
      "requirements": [ { "text": string, "status": "met" | "missing" | "unknown" } ] (3-5 key eligibility conditions; judge "met"/"missing" ONLY from the student summary, otherwise "unknown"),
      "documents": string[] (typical required documents, max 5),
      "nextStep": string (the single most useful action the student should take now)
    }
  ]
}`;

function scholarshipRules(today: string, lang: Lang, live: boolean) {
  return `You are TawjihIQ's scholarship advisor for school students in Lebanon and the Arab region. Today's date is ${today}.

GOAL: find REAL scholarships and funded opportunities that THIS student can realistically apply for next, with information a student can trust.

STUDY LEVEL (critical):
- If the student is still in school (e.g. Grade 10-12, Terminale, secondary, Lebanese Baccalaureate, IB, high school), search ONLY for opportunities that fund a FIRST university degree (undergraduate / bachelor's), or pre-university programs (summer schools, competitions) open to school students.
- NEVER include postgraduate-only programs (master's/PhD) for a school student — e.g. Chevening, Fulbright Foreign Student, Erasmus Mundus master's, DAAD postgraduate awards are NOT eligible.
- If the student is already at university, target their next realistic step.

COVERAGE — aim for 8-10 opportunities across these categories, most relevant first:
- "University aid": financial aid and merit scholarships of universities in the student's own country (for Lebanon: e.g. AUB, LAU, USJ, LU, NDU, UOB, USEK, BAU — only programs that really exist).
- "Government": government-funded undergraduate scholarships open to students of the student's nationality.
- "Foundation": foundations, NGOs and companies funding undergraduate study for students from the student's country/region.
- "Program": summer schools, olympiads, competitions or pre-university programs for school students.

ACCURACY (non-negotiable):
${live
    ? `- Use the web search tool. Base EVERY entry on official pages you actually read in this search (the organization's own website). Do not rely on memory alone.
- Only mark "deadlineStatus": "confirmed" and fill "deadlineISO" when the exact upcoming date appears on an official page for the current/next cycle.`
    : `- You cannot browse the web right now. Only include long-established programs you are highly confident still exist.
- Do NOT state exact dates: set "deadlineISO" to "" and "deadlineStatus" to "estimated" or "unknown", and phrase the deadline as typical timing to check on the official page.`}
- Never invent program names, amounts, conditions, dates or URLs. If a detail is not published, say so ("" or "unknown").
- Never include programs whose current cycle has closed with no confirmed next cycle.
- Links must be on the organization's own domain — never social media, news sites or scholarship aggregator sites.
- Match the student's country/nationality eligibility; skip programs they cannot apply to.

Keep machine fields ("category", "type", "tag", "deadlineStatus", requirement "status") exactly in English as listed. Write all other human-readable text in ${langName(lang)}.

${SCHOLARSHIP_SCHEMA(today)}

Sort by: category relevance for this student, then match (highest first).`;
}

/** Prompt pair for the live (web search) scholarship engine. */
export function scholarshipSearchPrompt(profile: UserProfile, lang: Lang): { instructions: string; input: string } {
  const today = new Date().toISOString().split("T")[0];
  return {
    instructions: scholarshipRules(today, lang, true),
    input: `Student summary (JSON):\n${JSON.stringify(scholarshipStudentSummary(profile), null, 2)}\n\nSearch now and return the JSON.`,
  };
}

/** Fallback messages when live search is unavailable (no exact dates claimed). */
export function scholarshipsMessages(profile: UserProfile, lang: Lang): ChatMessage[] {
  const today = new Date().toISOString().split("T")[0];
  return [
    { role: "system", content: scholarshipRules(today, lang, false) },
    { role: "user", content: `Student summary (JSON):\n${JSON.stringify(scholarshipStudentSummary(profile), null, 2)}\n\nReturn the JSON.` },
  ];
}

/**
 * Ask the model to turn the student's assessment answers (plus their profile
 * and everything the AI already concluded about them) into a rich, professional
 * Career Assessment Report — the flagship assessment output.
 */
export function assessmentReportMessages(
  profile: UserProfile,
  answers: { question: string; answer: string; dimension?: string }[],
  lang: Lang,
  context?: unknown
): ChatMessage[] {
  const contextBlock =
    context && typeof context === "object"
      ? `\n\nWhat you (the AI) ALREADY concluded about this student earlier (recommended majors, strengths, gaps, summary) — weave this into the report so it feels like one coherent, deep understanding of them:\n${JSON.stringify(context, null, 2)}`
      : "";
  return [
    {
      role: "system",
      content: `You are TawjihIQ, a senior career psychologist producing a premium, professional Career Assessment Report for ONE student. This report is the flagship assessment output — it must feel astonishingly personal, insightful and genuinely useful, like a report a paid expert would write after a deep session.

Principles — follow ALL:
1. SYNTHESIZE, don't repeat: Combine the profile, your prior conclusions AND the assessment answers into fresh insight. Tell the student something about themselves they would not have articulated — connect dots between their answers, subjects, skills, personality and the majors you recommended.
2. HONEST & CALIBRATED: Give differentiated, realistic scores (avoid clustering everything at 80-90). Name genuine blind spots and risks, not just flattery.
3. GROUNDED: Reference the student's REAL answers and profile data (subjects, interests, country, self-ratings, and how they answered specific assessment questions). Any career directions must be realistic for their country/region and consistent with the majors you already recommended.
4. PROFESSIONAL VOICE: Write like an expert, warm but precise. No filler, no horoscope vagueness. Second person ("you").
5. LOGICAL CAUSALITY (critical — a counselor will read this): Every claim must follow a real, defensible cause-and-effect link. A subject, interest or trait may only be presented as helping or limiting a direction if that direction genuinely requires it.
   - NEVER connect unrelated subjects to a field (e.g. low interest in Chemistry or Geography does NOT limit a career in software or technology; weak History does NOT affect engineering).
   - A weak or disliked subject is only a blind spot when it is a core requirement of the student's OWN recommended directions (e.g. weak Mathematics for Engineering, weak Biology for Medicine).
   - Prefer blind spots grounded in how the student actually answered (habits, decision style, work preferences, consistency) over subject lists.
   - Each blind spot must name its evidence AND why it matters for this student's directions, in one clear sentence.
   - Self-check before answering: for every strength, blind spot and direction ask "Would an experienced school counselor agree this is logically true for this student?" If not, replace it. Never pad with a weak or illogical point.

READINESS SCORE RUBRIC — you MUST compute the number, never default to a generic mid value:
- 20-40 → Very early: little self-knowledge, vague or contradictory answers, no clear direction.
- 41-60 → Exploring: some interests emerging but notable gaps, indecision or inconsistency.
- 61-75 → Focused: clear interests and a workable direction, with a few open questions.
- 76-90 → Highly ready: coherent, decisive, self-aware and well-aligned across profile and answers.
Derive the EXACT number from how decisive, consistent, self-aware and specific THIS student's answers were, and how well they align with their subjects/skills/goals. Use the full range and avoid round anchors (68, 70, 75, 80); the odds of two different students getting the same number should be low. In "summary" or the first dimension, make the reasoning behind the score implicit and evidence-based.

Write ALL human-readable text in ${langName(lang)}.`,
    },
    {
      role: "user",
      content: `Student profile (JSON):

${JSON.stringify(profile, null, 2)}${contextBlock}

The student's answers to their tailored assessment (JSON):

${JSON.stringify(answers, null, 2)}

Produce a deep, personal Career Assessment Report for THIS student. Base every part on their actual profile, your earlier conclusions and how they answered.

Respond with ONLY a valid JSON object (no markdown) of this exact shape:
{
  "archetype": { "title": string (a vivid 1-3 word career archetype that captures this student, e.g. "The Systems Builder"), "tagline": string (one punchy sentence describing what drives them) },
  "readinessScore": number (0-100, computed via the READINESS SCORE RUBRIC above from THIS student's actual answers — differentiate, use the full range, never default to a round or mid value like 68/70/75),
  "summary": string (2-3 sentences of sharp, personal insight synthesizing their profile + answers),
  "dimensions": [ { "name": string (the trait, e.g. "Intrinsic motivation", "Risk appetite", "People orientation"), "score": number (0-100, realistic and differentiated), "insight": string (1 sentence explaining this score using their real answers) } ] (5-6 dimensions, drawn from what the assessment probed),
  "strengths": string[] (3-4 specific strengths, each tied to real evidence from their answers/profile),
  "blindSpots": string[] (2-3 honest blind spots or risks to watch, phrased constructively — each must be logically relevant to THIS student's recommended directions per principle 5; never link unrelated subjects to a field),
  "workValues": string[] (3-4 short tags for what this student values in work, e.g. "Autonomy", "Impact"),
  "directions": [ { "title": string (a concrete field or career direction that fits, realistic for their country), "why": string (1-2 sentences citing their answers/profile for why it fits) } ] (exactly 3, best-fit first),
  "nextSteps": string[] (3-4 concrete, specific actions this student should take next, tailored to them)
}

All human-readable text must be in ${langName(lang)}.`,
    },
  ];
}
