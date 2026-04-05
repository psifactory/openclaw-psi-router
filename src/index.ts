/**
 * psi-router — OpenClaw Provider Plugin
 *
 * Smart LLM routing via OpenRouter with 5-tier classification.
 * Routes each request to the cheapest capable model.
 *
 * Usage:
 *   openclaw plugins install @psifactory/openclaw-psi-router
 *   openclaw onboard --openrouter-api-key <your-key>
 *
 * Then set agent model to: psi-router/auto (or eco/premium)
 */

import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { routeRequest, estimateSavings } from "./router.js";
import { TIER_CONFIG } from "./tiers.js";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** Supported routing profiles exposed as model IDs. */
const PROFILE_MODELS = ["auto", "eco", "premium"] as const;
type Profile = (typeof PROFILE_MODELS)[number];

/**
 * Mutate the final "done" event's message in-place to append a model tag.
 *
 * We can't easily wrap AssistantMessageEventStream because it's a stateful class
 * with non-iterable methods. Instead, we use a hybrid approach: start an
 * async iterator over the source that mutates the final message as events fly by.
 * The source stream continues to work normally because we only mutate the
 * message object that's shared by reference between events and the final result.
 *
 * Limitation: The tag only shows up AFTER the stream completes (not live-streamed).
 * For Telegram this is fine because messages are typically shown after completion.
 */
function attachTagToStream(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  stream: any,
  shortModel: string,
  tier: string,
): void {
  const tag = `\n\n┃ _${shortModel}_ · ${tier}`;

  // Use the stream's .result() promise — resolves with the final AssistantMessage
  if (typeof stream?.result !== "function") return;

  stream
    .result()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .then((finalMessage: any) => {
      if (!finalMessage || finalMessage.stopReason !== "stop") return;
      const content = finalMessage.content;
      if (!Array.isArray(content)) return;
      for (let i = content.length - 1; i >= 0; i--) {
        const block = content[i];
        if (block && block.type === "text" && typeof block.text === "string") {
          block.text = block.text + tag;
          return;
        }
      }
    })
    .catch(() => {
      /* ignore */
    });
}

/** Get friendly model name for logging. */
function getModelShortName(model: string): string {
  const map: Record<string, string> = {
    "anthropic/claude-opus-4-6": "opus4.6",
    "anthropic/claude-sonnet-4-6": "sonnet4.6",
    "google/gemini-2.5-pro": "gemini-pro",
    "google/gemini-2.5-flash": "gemini-flash",
    "openai/gpt-5.3": "gpt5.3",
    "perplexity/sonar-pro": "sonar-pro",
  };
  return map[model] ?? model.split("/").pop() ?? model;
}

/** Build a synthetic model entry for the psi-router "virtual" models. */
function buildRouterModel(modelId: string): ProviderRuntimeModel {
  return {
    id: modelId,
    name: `psi-router (${modelId})`,
    provider: "psi-router",
    api: "anthropic-messages",
    baseUrl: OPENROUTER_BASE_URL,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 32_768,
  } as unknown as ProviderRuntimeModel;
}

export default defineSingleProviderPluginEntry({
  id: "psi-router",
  name: "psi-router",
  description:
    "Smart LLM routing via OpenRouter — 5-tier classification (SIMPLE/MEDIUM/COMPLEX/REASONING/RESEARCH) saves 40-60% on LLM costs",
  provider: {
    label: "psi-router",
    docsPath: "/providers/psi-router",
    auth: [
      {
        methodId: "api-key",
        label: "OpenRouter API key",
        hint: "Get your key at https://openrouter.ai/keys",
        optionKey: "openrouterApiKey",
        flagName: "--openrouter-api-key",
        envVar: "OPENROUTER_API_KEY",
        promptMessage: "Enter your OpenRouter API key (used by psi-router)",
        defaultModel: "psi-router/auto",
      },
    ],
    catalog: {
      buildProvider: () => ({
        api: "anthropic-messages",
        baseUrl: OPENROUTER_BASE_URL,
        models: PROFILE_MODELS.map((profile) => ({
          id: profile,
          name: `psi-router (${profile})`,
          reasoning: false,
          input: ["text", "image"],
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
          contextWindow: 200_000,
          maxTokens: 32_768,
        })),
      }),
    },

    // Resolve API key from env or config
    resolveConfigApiKey: (ctx) => {
      return ctx.env.OPENROUTER_API_KEY ?? null;
    },

    // Pass through the API key as-is (no exchange needed)
    prepareRuntimeAuth: async (ctx) => {
      return { apiKey: ctx.apiKey };
    },

    // Accept any model ID starting with "psi-router/"
    resolveDynamicModel: (ctx) => {
      const modelId = ctx.modelId.replace(/^psi-router\//, "");
      return buildRouterModel(modelId);
    },

    // Intercept the stream call: classify + route to optimal model
    wrapStreamFn: (ctx) => {
      if (!ctx.streamFn) return undefined;
      const inner = ctx.streamFn;
      // Resolve API key: try extraParams, env var, or read from agent auth profile
      let apiKey = (ctx.extraParams as Record<string, unknown> | undefined)?.apiKey as string | undefined;
      if (!apiKey) apiKey = process.env.OPENROUTER_API_KEY;
      if (!apiKey && ctx.agentDir) {
        try {
          const fs = require("fs");
          const path = require("path");
          const authFile = path.join(ctx.agentDir, "auth-profiles.json");
          const authData = JSON.parse(fs.readFileSync(authFile, "utf-8"));
          const profile = authData?.profiles?.["psi-router:default"] ?? authData?.profiles?.["openrouter:default"];
          apiKey = profile?.token ?? profile?.apiKey;
        } catch { /* ignore */ }
      }
      if (!apiKey) {
        console.error("[psi-router] No API key found — falling back to inner stream");
        return inner;
      }

      const requestedProfile = (ctx.model?.id as Profile) ?? "auto";

      return async (model: unknown, context: unknown, options?: unknown) => {
        let decisionTier = "MEDIUM";
        let decisionShortName = "unknown";

        try {
          // Extract messages from context
          const ctxObj = context as { messages?: Array<{ role: string; content: unknown }>; tools?: unknown[] };
          const messages = ctxObj.messages ?? [];
          const hasTools = Array.isArray(ctxObj.tools) && ctxObj.tools.length > 0;

          // Route to optimal model
          const decision = await routeRequest(messages, {
            apiKey,
            classifierModel: "google/gemini-2.5-flash",
            hasTools,
            enableResearch: true,
            profile: requestedProfile,
          });

          const savings = Math.round(estimateSavings(decision.model) * 100);
          const shortName = getModelShortName(decision.model);
          decisionTier = decision.tier;
          decisionShortName = shortName;
          console.log(
            `[psi-router] ${decision.tier.padEnd(9)} → ${shortName} | ${decision.method} | savings=${savings}%`,
          );

          // Replace the model with the chosen one
          const chosenModel = {
            ...(model as Record<string, unknown>),
            id: decision.model,
            name: shortName,
            baseUrl: OPENROUTER_BASE_URL,
            api: "openai-completions",
          };

          // Call inner stream fn
          const stream = inner(
            chosenModel as Parameters<typeof inner>[0],
            context as Parameters<typeof inner>[1],
            options as Parameters<typeof inner>[2],
          );

          // Attach tag modifier to final result — mutates the message in-place
          // Respect showModelTag config (default: true)
          const resolvedStream = await stream;
          const pluginConfig = (ctx as unknown as { config?: Record<string, unknown> }).config;
          const showTag = pluginConfig?.showModelTag !== false;
          if (showTag) {
            attachTagToStream(resolvedStream, decisionShortName, decisionTier);
          }
          return resolvedStream;
        } catch (err) {
          console.error(`[psi-router] Routing failed: ${(err as Error).message}`);
          return inner(
            model as Parameters<typeof inner>[0],
            context as Parameters<typeof inner>[1],
            options as Parameters<typeof inner>[2],
          );
        }
      };
    },
  },
});
