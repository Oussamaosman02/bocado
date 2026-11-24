// Read config at call time so the standalone server picks up runtime env (Docker / Dokploy).
function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
}

export const env = {
  monidKey: () => need('MONID_API_KEY'),
  tregKey: () => need('TREG_TO_API_KEY'),
  // Claude is reached through OpenRouter's Anthropic-compatible endpoint unless ANTHROPIC_API_KEY is set.
  anthropicKey: () => process.env.ANTHROPIC_API_KEY,
  openrouterKey: () => process.env.OPENROUTER_API_KEY,
  appPassword: () => process.env.APP_PASSWORD ?? '',
  dataDir: () => process.env.DATA_DIR ?? './.data',
  publicUrl: () => process.env.PUBLIC_URL ?? '',
};
