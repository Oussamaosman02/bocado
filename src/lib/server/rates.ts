import { cached, HOUR } from './store';

/** EUR-based FX rates (open.er-api.com: free, no key, includes THB/VND/KHR/LAK). */
export async function rates(): Promise<{ base: string; rates: Record<string, number>; updated: string }> {
  return cached('fx', 'EUR', 12 * HOUR, async () => {
    const r = await fetch('https://open.er-api.com/v6/latest/EUR', { signal: AbortSignal.timeout(10_000) });
    const j: any = await r.json();
    if (j.result !== 'success') throw new Error('fx fetch failed');
    return { base: 'EUR', rates: j.rates, updated: j.time_last_update_utc };
  });
}

export async function convert(amount: number, from: string, to: string) {
  const { rates: r } = await rates();
  const f = r[from.toUpperCase()];
  const t = r[to.toUpperCase()];
  if (!f || !t) throw new Error(`unknown currency ${!f ? from : to}`);
  return +((amount / f) * t).toFixed(2);
}
