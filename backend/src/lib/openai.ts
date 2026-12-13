// AI chat-completions client (OpenAI only).
import { recordAiTokens } from "./ai-usage";

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

type ChatOptions = {
  temperature?: number;
  /** Ask the model to return a strict JSON object. */
  json?: boolean;
};

type OpenAIProvider = {
  apiKey: string;
  model: string;
};

function getOpenAIProvider(): OpenAIProvider {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is required in backend/.env.");
  }

  // The model is configured only through backend/.env, never in code.
  const model = process.env.OPENAI_MODEL?.trim();
  if (!model) {
    throw new Error("OPENAI_MODEL is required in backend/.env.");
  }
  return { apiKey, model };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function callModel(
  provider: OpenAIProvider,
  messages: ChatMessage[],
  options: ChatOptions
): Promise<{ ok: true; content: string } | { ok: false; status: number; detail: string }> {
  const body: Record<string, unknown> = {
    model: provider.model,
    messages,
    temperature: options.temperature ?? 0.7,
  };
  if (options.json) {
    body.response_format = { type: "json_object" };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${provider.apiKey}`,
    "Content-Type": "application/json",
  };

  const res = await fetch(OPENAI_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    return { ok: false, status: res.status, detail: await res.text() };
  }

  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  recordAiTokens("chat", data.usage?.prompt_tokens ?? 0, data.usage?.completion_tokens ?? 0);
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    return { ok: false, status: 502, detail: "OpenAI returned an empty response." };
  }
  return { ok: true, content };
}

/** Call OpenAI and return the raw assistant text, with one retry for transient failures. */
export async function chat(
  messages: ChatMessage[],
  options: ChatOptions = {}
): Promise<string> {
  const provider = getOpenAIProvider();
  let lastError = "";

  // Make up to 2 attempts in case of transient provider errors.
  for (let pass = 0; pass < 2; pass++) {
    const result = await callModel(provider, messages, options);
    if (result.ok) {
      return result.content;
    }
    lastError = `openai request failed (${result.status}) [${provider.model}]: ${result.detail}`;
    console.warn(`[AI] ${lastError}`);
    if (pass === 0) await sleep(2000);
  }

  throw new Error(lastError || "AI request failed.");
}

/**
 * Call the model expecting JSON output, then parse it.
 * Strips markdown code fences if the model wraps the JSON.
 */
export async function chatJSON<T>(
  messages: ChatMessage[],
  temperature = 0.7
): Promise<T> {
  const raw = await chat(messages, { json: true, temperature });
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Fallback: extract the first {...} or [...] block.
    const match = cleaned.match(/[[{][\s\S]*[\]}]/);
    if (match) {
      return JSON.parse(match[0]) as T;
    }
    throw new Error("Failed to parse JSON from AI response.");
  }
}
// ---- Live web search (Responses API) ------------------------------------------

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
// Web search needs a model that supports the hosted `web_search` tool. It is
// configured only through backend/.env (OPENAI_SEARCH_MODEL), separate from
// OPENAI_MODEL so chat features keep their own model.

export type SearchResult<T> = {
  data: T;
  /** Every URL the model cited or consulted during the search. */
  sources: string[];
  model: string;
};

type ResponsesOutputItem = {
  type?: string;
  content?: { type?: string; text?: string; annotations?: { type?: string; url?: string }[] }[];
  action?: { sources?: { url?: string }[] };
};

function parseJSONLoose<T>(raw: string): T {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const match = cleaned.match(/[[{][\s\S]*[\]}]/);
    if (match) return JSON.parse(match[0]) as T;
    throw new Error("Failed to parse JSON from AI response.");
  }
}

/**
 * Run a prompt with OpenAI's hosted web search and parse a JSON answer.
 * Throws on any failure so callers can fall back to a non-search path.
 */
export async function searchJSON<T>(params: {
  instructions: string;
  input: string;
  country?: string;
  timeoutMs?: number;
}): Promise<SearchResult<T>> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new Error("OPENAI_API_KEY is required in backend/.env.");
  const model = process.env.OPENAI_SEARCH_MODEL?.trim();
  if (!model) throw new Error("OPENAI_SEARCH_MODEL is required in backend/.env for live web search.");
  // Optional: reasoning effort for reasoning models (e.g. "low", "medium", "high").
  const effort = process.env.OPENAI_SEARCH_REASONING?.trim();

  const body: Record<string, unknown> = {
    model,
    instructions: params.instructions,
    input: params.input,
    tools: [
      {
        type: "web_search",
        search_context_size: "medium",
        ...(params.country ? { user_location: { type: "approximate", country: params.country } } : {}),
      },
    ],
    tool_choice: "required",
    include: ["web_search_call.action.sources"],
  };
  if (effort) body.reasoning = { effort };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 150_000);
  try {
    const res = await fetch(OPENAI_RESPONSES_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`openai web search failed (${res.status}) [${model}]: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      output?: ResponsesOutputItem[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const output = Array.isArray(data.output) ? data.output : [];
    recordAiTokens(
      "search",
      data.usage?.input_tokens ?? 0,
      data.usage?.output_tokens ?? 0,
      output.filter((item) => item.type === "web_search_call").length,
    );
    const texts: string[] = [];
    const sources = new Set<string>();
    for (const item of output) {
      if (item.type === "message") {
        for (const c of item.content ?? []) {
          if (c.type === "output_text" && typeof c.text === "string") texts.push(c.text);
          for (const a of c.annotations ?? []) if (a.type === "url_citation" && a.url) sources.add(a.url);
        }
      } else if (item.type === "web_search_call") {
        for (const s of item.action?.sources ?? []) if (s.url) sources.add(s.url);
      }
    }
    const text = texts.join("\n").trim();
    if (!text) throw new Error(`openai web search returned no text [${model}].`);
    return { data: parseJSONLoose<T>(text), sources: [...sources], model };
  } finally {
    clearTimeout(timer);
  }
}
