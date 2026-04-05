/**
 * psi-router Tier Definitions
 *
 * 5-tier classification system routing to optimal models via OpenRouter.
 */

export type Tier = "SIMPLE" | "MEDIUM" | "COMPLEX" | "REASONING" | "RESEARCH";

export type TierConfig = {
  primary: string;
  fallback: string[];
  description: string;
};

export const TIER_CONFIG: Record<Tier, TierConfig> = {
  SIMPLE: {
    primary: "anthropic/claude-sonnet-4-6",
    fallback: ["google/gemini-2.5-flash"],
    description: "Greetings, thanks, yes/no, simple Q&A",
  },
  MEDIUM: {
    primary: "anthropic/claude-sonnet-4-6",
    fallback: ["google/gemini-2.5-pro"],
    description: "Explanations, summaries, status checks",
  },
  COMPLEX: {
    primary: "anthropic/claude-opus-4-6",
    fallback: ["anthropic/claude-sonnet-4-6"],
    description: "Analysis, debugging, code, multi-step tasks",
  },
  REASONING: {
    primary: "anthropic/claude-opus-4-6",
    fallback: ["google/gemini-2.5-pro"],
    description: "Math, formal logic, architectural decisions",
  },
  RESEARCH: {
    primary: "perplexity/sonar-pro",
    fallback: ["anthropic/claude-sonnet-4-6"],
    description: "Web research, current events, comparisons",
  },
};

/** Model costs per 1M tokens (input/output) for savings estimation. */
export const MODEL_COSTS: Record<string, { input: number; output: number }> = {
  "anthropic/claude-opus-4-6": { input: 15, output: 75 },
  "anthropic/claude-sonnet-4-6": { input: 3, output: 15 },
  "google/gemini-2.5-pro": { input: 1.25, output: 10 },
  "google/gemini-2.5-flash": { input: 0.075, output: 0.3 },
  "perplexity/sonar-pro": { input: 3, output: 15 },
  "openai/gpt-5.3": { input: 1.75, output: 14 },
};
