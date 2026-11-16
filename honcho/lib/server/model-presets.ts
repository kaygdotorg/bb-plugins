// Presets for the models screen (Q68). No node imports: the page bundles this file.
import { KEY_REF_FIELD, MODEL_JOBS } from "./scripts/models.js";

export interface ModelPreset { id: string; label: string; baseUrl: string; keyVariable: string; model: string; embeddingModel: string | null }
/** OpenAI-compatible endpoints. "Apply to all jobs" sets transport openai, the model and the base URL on each text job. */
export const MODEL_PRESETS: readonly ModelPreset[] = [
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", keyVariable: "LLM_OPENAI_API_KEY", model: "gpt-5.4-mini", embeddingModel: "text-embedding-3-small" },
  { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", keyVariable: "OPENROUTER_API_KEY", model: "openai/gpt-5.4-mini", embeddingModel: null },
  { id: "ollama", label: "Ollama on the server", baseUrl: "http://127.0.0.1:11434/v1", keyVariable: "OLLAMA_API_KEY", model: "qwen3:8b", embeddingModel: null },
  { id: "custom", label: "Another OpenAI-compatible endpoint", baseUrl: "", keyVariable: "LLM_OPENAI_API_KEY", model: "", embeddingModel: null },
];

/** The change for "apply to all jobs": every text job gets transport openai, the model, the base URL and the key variable. */
export function presetChanges(input: { baseUrl: string; model: string; keyVariable: string; embeddingModel?: string | null }): Record<string, string> {
  const set: Record<string, string> = {};
  for (const job of MODEL_JOBS) {
    if (!job.prefix || job.kind === "none") continue;
    if (job.kind === "embedding" && !input.embeddingModel) continue;
    set[job.prefix + "TRANSPORT"] = "openai";
    set[job.prefix + "MODEL"] = job.kind === "embedding" ? input.embeddingModel! : input.model;
    if (input.baseUrl) set[job.prefix + "OVERRIDES__BASE_URL"] = input.baseUrl;
    set[job.prefix + KEY_REF_FIELD] = input.keyVariable;
  }
  return set;
}

