/**
 * Model per specialist, chosen by the 2026-11-23 benchmark (menu vision, tool calling, translation):
 *   gpt-6-luna        100% menu prices, 4/4 hidden pork, 0 false positives, ~$0.001/menu
 *   gemini-3.5-flash-lite  fastest (6s menu, 1s translate), 1 pork false positive
 *   gpt-6.1-terra     best tool-call arguments, still cheap ($1/$5 per M)
 * Live test on real places (same day): one menu photo per parallel call; flash-lite read 5 photos in 6 s
 * (luna: 37 s) with identical prices, and as analyst took 4 s (luna: 18 s) with equal-or-better judgement.
 * So the latency-critical "AI check" path runs on flash-lite with luna as fallback.
 * Every role can be overridden with an env var (e.g. MODEL_ORCHESTRATOR=openai/gpt-6.2-sol).
 * Images are not here: they use Replicate (see images.ts).
 * Fallback is from a different provider so an outage on one does not take the role down.
 */
const pick = (envName: string, primary: string) => () => process.env[envName] || primary;

export const MODELS = {
  orchestrator: { model: pick('MODEL_ORCHESTRATOR', 'openai/gpt-6.1-terra'), fallbacks: ['google/gemini-3.8-flash'] },
  menuReader: { model: pick('MODEL_MENU', 'google/gemini-3.5-flash-lite'), fallbacks: ['openai/gpt-6-luna'] },
  analyst: { model: pick('MODEL_ANALYST', 'google/gemini-3.5-flash-lite'), fallbacks: ['openai/gpt-6-luna'] },
  translator: { model: pick('MODEL_TRANSLATE', 'google/gemini-3.5-flash-lite'), fallbacks: ['openai/gpt-6-luna'] },
  blogDigester: { model: pick('MODEL_BLOG', 'openai/gpt-6-luna'), fallbacks: ['google/gemini-3.5-flash-lite'] },
  writer: { model: pick('MODEL_WRITER', 'openai/gpt-6.1-terra'), fallbacks: ['google/gemini-3.8-flash'] },
} as const;

export type Role = keyof typeof MODELS;
export const modelFor = (r: Role) => ({ model: MODELS[r].model(), fallbacks: [...MODELS[r].fallbacks] });
