import { env } from './env';

const BASE = 'https://api.monid.ai/v1';

type RunInput = { queryParams?: Record<string, unknown>; body?: Record<string, unknown> };

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'BLOCKED', 'TIMED_OUT', 'STOPPED']);

class TransientError extends Error {}

/** Run a Monid data endpoint; retries transient provider failures (5xx/429/timeouts) up to twice. */
export async function monidRun<T = any>(
  provider: string,
  endpoint: string,
  input: RunInput,
  opts: { maxCost?: number; timeoutMs?: number; attempts?: number } = {},
): Promise<T> {
  let last: unknown;
  const attempts = opts.attempts ?? 2;
  // One quick retry only: when the provider is having a bad minute, waiting longer just hangs the chat.
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const t0 = Date.now();
      const out = await monidRunOnce<T>(provider, endpoint, input, opts);
      console.log(JSON.stringify({ monid: endpoint, ms: Date.now() - t0 }));
      return out;
    } catch (e) {
      last = e;
      const transient = e instanceof TransientError || (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'TypeError';
      if (!transient || attempt === attempts - 1) throw e;
      console.warn(JSON.stringify({ monid: endpoint, retry: attempt + 1, error: String((e as Error).message).slice(0, 120) }));
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  throw last;
}

async function monidRunOnce<T = any>(
  provider: string,
  endpoint: string,
  input: RunInput,
  { maxCost = 0.02, timeoutMs = 40_000 } = {},
): Promise<T> {
  const headers = { Authorization: `Bearer ${env.monidKey()}`, 'content-type': 'application/json' };
  const started = Date.now();
  let res = await fetch(`${BASE}/run`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ provider, endpoint, input, maxCost }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let run: any = await res.json();
  if (!res.ok && !run?.status) throw new Error(`monid ${endpoint}: ${run?.message ?? res.status}`);

  while (run.status && !TERMINAL.has(run.status)) {
    if (Date.now() - started > timeoutMs) throw new Error(`monid ${endpoint}: timed out`);
    await new Promise((r) => setTimeout(r, 1500));
    res = await fetch(`${BASE}/runs/${run.runId}`, { headers, signal: AbortSignal.timeout(20_000) });
    run = await res.json();
  }
  if (run.status !== 'COMPLETED') {
    const msg = `monid ${endpoint}: ${run.status} ${run.reason ?? run.output?.error ?? ''}`.trim();
    throw run.status === 'BLOCKED' ? new Error(msg) : new TransientError(msg);
  }
  const http = run.providerResponse?.httpStatus;
  if (http && http >= 400) {
    const msg = `monid ${endpoint}: provider ${http} ${JSON.stringify(run.output ?? {}).slice(0, 200)}`;
    throw http >= 500 || http === 429 ? new TransientError(msg) : new Error(msg);
  }
  return (run.output?.data ?? run.output) as T;
}
