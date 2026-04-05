/**
 * psi-router LLM Classifier
 *
 * Uses a cheap, fast LLM (Gemini Flash) to classify requests into tiers.
 * Cost: ~$0.00003/call with 1h cache.
 */

import type { Tier } from "./tiers.js";

const CLASSIFIER_PROMPT = `You are a query complexity classifier for an AI assistant that manages servers, writes code, and does system administration.

Classify the user's query into exactly one category:

- SIMPLE: Greetings, thanks, yes/no, acknowledgments, simple factual Q&A, definitions ("hi", "danke", "ok", "was ist X?")
- MEDIUM: Explanations, summaries, status checks, simple lookups ("wie geht es dir?", "was hast du gemacht?")
- COMPLEX: Analysis, debugging, code writing, system changes, multi-step tasks, installing/configuring software, creative work ("analysiere", "installiere", "erstelle", "fix", "baue")
- REASONING: Math proofs, formal logic, deep step-by-step analysis, architectural decisions
- RESEARCH: Web research, current events, comparisons, market analysis ("recherchiere", "suche nach", "was gibt es neues")

IMPORTANT: When the user asks the AI to DO something (install, analyze, check, fix, create, build), classify as COMPLEX even if the message is short.
When the user just ASKS something or REACTS, classify as SIMPLE or MEDIUM.

Respond with ONLY one word: SIMPLE, MEDIUM, COMPLEX, REASONING, or RESEARCH.`;

/** In-memory cache: prompt hash → tier + expiry */
const cache = new Map<string, { tier: Tier; expires: number }>();
const CACHE_TTL_MS = 3_600_000; // 1 hour
const MAX_CACHE_SIZE = 1000;

/** Classify a prompt via OpenRouter. Returns MEDIUM on any failure. */
export async function classifyPrompt(
  prompt: string,
  apiKey: string,
  model = "google/gemini-2.5-flash",
): Promise<{ tier: Tier; cached: boolean }> {
  const truncated = prompt.slice(0, 500);
  const cacheKey = simpleHash(truncated);
  const cached = cache.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    return { tier: cached.tier, cached: true };
  }

  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
        "HTTP-Referer": "https://github.com/psifactory/openclaw-psi-router",
        "X-Title": "psi-router",
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: CLASSIFIER_PROMPT },
          { role: "user", content: truncated },
        ],
        max_tokens: 10,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) return { tier: "MEDIUM", cached: false };

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content?.trim().toUpperCase() ?? "";
    const tier = parseTier(content);

    // Cache + prune
    cache.set(cacheKey, { tier, expires: Date.now() + CACHE_TTL_MS });
    if (cache.size > MAX_CACHE_SIZE) pruneCache();

    return { tier, cached: false };
  } catch {
    return { tier: "MEDIUM", cached: false };
  }
}

function parseTier(text: string): Tier {
  if (/\bRESEARCH\b/.test(text)) return "RESEARCH";
  if (/\bREASONING\b/.test(text)) return "REASONING";
  if (/\bCOMPLEX\b/.test(text)) return "COMPLEX";
  if (/\bMEDIUM\b/.test(text)) return "MEDIUM";
  if (/\bSIMPLE\b/.test(text)) return "SIMPLE";
  return "MEDIUM";
}

function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return hash.toString(36);
}

function pruneCache(): void {
  const now = Date.now();
  for (const [key, value] of cache) {
    if (value.expires <= now) cache.delete(key);
  }
}
