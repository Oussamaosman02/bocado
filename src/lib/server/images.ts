import { hash, putFile } from './store';

/**
 * AI images via Replicate — only the two models that won our 2026-11-23 benchmark
 * (same prompts on 11 models; text checked by eye for exact "฿250 / €6.70"):
 *   infographic → google/nano-banana-2   $0.067, ~11 s, perfect ฿/€ text (Replicate's "best overall")
 *   photo       → xai/grok-imagine-image $0.02,  ~8 s, realistic, also renders text correctly
 * Each is the other's fallback. Rejected: ideogram-v3-turbo (wrote €250, +177.%), flux-2-pro (฿→φ),
 * seedream-4 (garbled ฿), recraft-v4.1 (wrong price), nano-banana (B for ฿), nano-banana-pro (2.2× price, 3× slower).
 */
export type ImageKind = 'photo' | 'infographic';

const MODELS: Record<ImageKind, string[]> = {
  infographic: ['google/nano-banana-2', 'xai/grok-imagine-image'],
  photo: ['xai/grok-imagine-image', 'google/nano-banana-2'],
};
const PRICE: Record<string, number> = { 'google/nano-banana-2': 0.067, 'xai/grok-imagine-image': 0.02 };

function input(model: string, prompt: string, aspect: string) {
  return model === 'google/nano-banana-2' ? { prompt, aspect_ratio: aspect, output_format: 'png' } : { prompt, aspect_ratio: aspect };
}

async function runReplicate(model: string, body: Record<string, unknown>): Promise<string> {
  const key = process.env.REPLICATE_API_KEY;
  if (!key) throw new Error('REPLICATE_API_KEY is not set');
  const headers = { Authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const res = await fetch(`https://api.replicate.com/v1/models/${model}/predictions`, {
    method: 'POST',
    headers: { ...headers, Prefer: 'wait=60' },
    body: JSON.stringify({ input: body }),
    signal: AbortSignal.timeout(70_000),
  });
  let p: any = await res.json();
  if (!p.urls) throw new Error(`replicate ${model} ${res.status}: ${p.detail ?? p.title ?? 'error'}`);
  const started = Date.now();
  while (!['succeeded', 'failed', 'canceled'].includes(p.status)) {
    if (Date.now() - started > 90_000) throw new Error(`replicate ${model}: timed out`);
    await new Promise((r) => setTimeout(r, 1500));
    p = await (await fetch(p.urls.get, { headers })).json();
  }
  if (p.status !== 'succeeded') throw new Error(`replicate ${model}: ${p.error ?? p.status}`);
  const url = Array.isArray(p.output) ? p.output[0] : p.output;
  if (typeof url !== 'string') throw new Error(`replicate ${model}: no output`);
  return url;
}

/** Generate, store locally (Replicate URLs expire) and return a same-origin URL. */
export async function generateImage(prompt: string, kind: ImageKind = 'photo', aspect?: string): Promise<{ url: string; cost: number; model: string }> {
  const ar = aspect ?? (kind === 'infographic' ? '9:16' : '16:9');
  const full = kind === 'photo' ? `${prompt}. Realistic editorial photography, no text, no logos, no watermarks.` : `${prompt}. Every text string must be spelled exactly as given, perfectly legible.`;
  let lastErr: unknown;
  for (const model of MODELS[kind]) {
    try {
      const t0 = Date.now();
      const out = await runReplicate(model, input(model, full, ar));
      const r = await fetch(out);
      const buf = Buffer.from(await r.arrayBuffer());
      const ext = (r.headers.get('content-type') ?? '').includes('png') ? 'png' : (r.headers.get('content-type') ?? '').includes('webp') ? 'webp' : 'jpg';
      const id = hash(prompt + Date.now());
      await putFile('img', id, buf, ext);
      console.log(JSON.stringify({ image: kind, model, ms: Date.now() - t0, cost: PRICE[model] }));
      return { url: `/api/img/${id}.${ext}`, cost: PRICE[model] ?? 0, model };
    } catch (e) {
      lastErr = e;
      console.warn('image model failed, trying fallback', model, e);
    }
  }
  throw lastErr;
}
