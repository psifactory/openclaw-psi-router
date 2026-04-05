/**
 * psi-router Core — Request classification and model selection.
 */

import { classifyPrompt } from "./classifier.js";
import { TIER_CONFIG, MODEL_COSTS, type Tier } from "./tiers.js";

export type RoutingDecision = {
  model: string;
  tier: Tier;
  method: "rules" | "llm" | "cached";
  hasTools: boolean;
  reasoning: string;
};

/** Extract the last meaningful user text from Anthropic messages. */
export function extractPrompt(messages: Array<{ role: string; content: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "user") continue;

    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      text = (msg.content as Array<{ type: string; text?: string }>)
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join(" ");
    }

    if (!text.trim()) continue;

    // Strip OpenClaw metadata wrappers
    const metaMatch = text.match(/^Conversation info \(untrusted metadata\):.*?\n\n(.+)/s);
    if (metaMatch) text = metaMatch[1];
    const senderMatch = text.match(/^Sender \(untrusted metadata\):.*?\n\n(.+)/s);
    if (senderMatch) text = senderMatch[1];

    if (text.trim()) return text.trim();
  }
  return "";
}

/** Quick rule-based check for obvious cases — returns null if ambiguous. */
function rulesClassify(prompt: string): Tier | null {
  const lower = prompt.toLowerCase();

  // Research keywords
  if (/\b(recherchiere|recherchier|search for|google nach|such(e)? (mal )?im web|was gibt es neues)\b/i.test(lower)) {
    return "RESEARCH";
  }

  return null;
}

/**
 * Route a request to the optimal model based on classification.
 */
export async function routeRequest(
  messages: Array<{ role: string; content: unknown }>,
  options: {
    apiKey: string;
    classifierModel: string;
    hasTools: boolean;
    enableResearch: boolean;
    profile: "eco" | "auto" | "premium";
  },
): Promise<RoutingDecision> {
  const prompt = extractPrompt(messages);

  // Rules: high-confidence cases only
  const rulesTier = rulesClassify(prompt);
  let tier: Tier;
  let method: RoutingDecision["method"];

  if (rulesTier && (rulesTier !== "RESEARCH" || options.enableResearch)) {
    tier = rulesTier;
    method = "rules";
  } else {
    // LLM classification for everything else
    const result = await classifyPrompt(prompt, options.apiKey, options.classifierModel);
    tier = result.tier;
    method = result.cached ? "cached" : "llm";
  }

  // Tool safety: RESEARCH / SIMPLE with tools → fall back to MEDIUM
  if (options.hasTools && (tier === "RESEARCH" || tier === "SIMPLE")) {
    tier = "MEDIUM";
  }

  // Profile adjustments
  if (options.profile === "eco") {
    // Downgrade: COMPLEX → MEDIUM, REASONING → COMPLEX
    if (tier === "COMPLEX") tier = "MEDIUM";
    if (tier === "REASONING") tier = "COMPLEX";
  } else if (options.profile === "premium") {
    // Upgrade: SIMPLE → MEDIUM, MEDIUM → COMPLEX
    if (tier === "SIMPLE") tier = "MEDIUM";
    if (tier === "MEDIUM") tier = "COMPLEX";
  }

  const model = TIER_CONFIG[tier].primary;

  return {
    model,
    tier,
    method,
    hasTools: options.hasTools,
    reasoning: `${tier} (${method})${options.hasTools ? " +tools" : ""}`,
  };
}

/** Calculate estimated savings vs. Opus baseline (per 1M tokens). */
export function estimateSavings(model: string): number {
  const opus = MODEL_COSTS["anthropic/claude-opus-4-6"];
  const chosen = MODEL_COSTS[model];
  if (!chosen || !opus) return 0;
  const opusCost = opus.input + opus.output;
  const chosenCost = chosen.input + chosen.output;
  return Math.max(0, (opusCost - chosenCost) / opusCost);
}
