// Read config at call time so the standalone server picks up runtime env (Docker / Dokploy).
function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
}

export const env = {
  // Google Maps search, menus, reviews, Xiaohongshu and Reddit (https://monid.ai). Required.
  monidKey: () => need('MONID_API_KEY'),
  // Optional fallback data source (https://treg.to) used by backfill.ts when Monid is slow or down.
  tregKey: () => need('TREG_TO_API_KEY'),
  // Every AI model goes through OpenRouter (see models.ts). Required for search ranking, AI checks and the chat.
  openrouterKey: () => process.env.OPENROUTER_API_KEY,
  appPassword: () => process.env.APP_PASSWORD ?? '',
  dataDir: () => process.env.DATA_DIR ?? './.data',
  publicUrl: () => process.env.PUBLIC_URL ?? '',
};
