import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from './env';
import type { AgentEvent } from './agent';
import { sendPush, type PushSub } from './push';
import { logTurn } from './chatlog';

/**
 * Chat answers run as server-side jobs that outlive the phone's connection: every event is kept, so a client that
 * lost its stream (tab in background, network switch, reload) reconnects and replays from event N.
 * Finished jobs are written to DATA_DIR/jobs so an answer survives a restart; everything is dropped after an hour.
 * When a job ends, the phone gets a Web Push (shown only if the app is not on screen) ("your answer is ready").
 */
type Job = {
  id: string;
  events: AgentEvent[];
  done: boolean;
  cancelled: boolean;
  listeners: Set<() => void>;
  at: number;
  push?: PushSub;
  conv?: string;
  q?: string; // the question, for the log of a cancelled job
};

const jobs = new Map<string, Job>();
const TTL = 60 * 60_000;
export const validJobId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(s);
const dir = () => path.join(env.dataDir(), 'jobs');
const fileFor = (id: string) => path.join(dir(), `${id}.json`);

export function startJob(id: string, meta: { push?: PushSub; conv?: string; q?: string }, run: (emit: (e: AgentEvent) => void) => Promise<void>): Job {
  const existing = jobs.get(id);
  if (existing) return existing; // a retried POST whose first copy did reach us: just stream that one
  const job: Job = { id, events: [], done: false, cancelled: false, listeners: new Set(), at: Date.now(), ...meta };
  jobs.set(id, job);
  const emit = (e: AgentEvent) => {
    if (job.done) return;
    job.events.push(e);
    for (const l of [...job.listeners]) l();
  };
  run(emit)
    .catch((e: any) => {
      console.error('agent failed', e); // runAgent already logged the turn with its error
      emit({ t: 'error', text: String(e?.message ?? e).slice(0, 300) });
    })
    .finally(() => finish(job));
  return job;
}

async function finish(job: Job) {
  job.done = true;
  for (const l of [...job.listeners]) l();
  try {
    await mkdir(dir(), { recursive: true });
    await writeFile(fileFor(job.id), JSON.stringify({ events: job.events, at: job.at }));
  } catch (e) {
    console.warn('job save failed', e);
  }
  // Always sent: a backgrounded phone can keep the socket open with its JavaScript frozen. The service worker skips it when the app is on screen.
  if (job.push && !job.cancelled) {
    const err = job.events.findLast((e) => e.t === 'error') as { text: string } | undefined;
    const text = (job.events.findLast((e) => e.t === 'text') as { text: string } | undefined)?.text ?? '';
    const plain = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_#>`|]/g, '').replace(/\s+/g, ' ').trim();
    await sendPush(job.push, {
      title: err && !text ? 'Bocado could not finish your answer' : 'Your answer is ready',
      body: (err && !text ? err.text : plain).slice(0, 140) || 'Tap to read it.',
      url: `/?view=ask${job.conv ? `&chat=${encodeURIComponent(job.conv)}` : ''}`,
      conv: job.conv,
    });
  }
}

/** Running or recently finished job (memory first, then the finished copy on disk). */
export async function getJob(id: string): Promise<Job | null> {
  if (!validJobId(id)) return null; // also guards the file path below
  const j = jobs.get(id);
  if (j) return j;
  try {
    const o = JSON.parse(await readFile(fileFor(id), 'utf8'));
    if (Date.now() - o.at > TTL) return null;
    return { id, events: o.events, done: true, cancelled: false, listeners: new Set(), at: o.at };
  } catch {
    return null;
  }
}

export function attachPush(job: Job, push: PushSub, conv?: string) {
  job.push = push;
  if (conv) job.conv = conv;
}

export function cancelJob(job: Job) {
  if (job.cancelled) return;
  job.cancelled = true; // the agent keeps running to the end (it has no abort), but nobody gets pinged
  void logTurn({ cancelled: true, conv: job.conv, job: job.id, q: job.q ?? '', done: job.done, events: job.events.length, ms: Date.now() - job.at });
}

/** NDJSON stream of events[from..], then live events until the job ends. */
export function streamJob(job: Job, from: number): ReadableStream {
  const enc = new TextEncoder();
  let sent = Math.max(0, Math.min(from, job.events.length));
  let wake: (() => void) | null = null;
  let closed = false;
  return new ReadableStream({
    start(controller) {
      const flush = () => {
        if (closed) return;
        try {
          while (sent < job.events.length) controller.enqueue(enc.encode(JSON.stringify(job.events[sent++]) + '\n'));
          if (job.done) {
            closed = true;
            job.listeners.delete(wake!);
            controller.close();
          }
        } catch {
          closed = true; // the phone went away: the job keeps going, it can reconnect
          job.listeners.delete(wake!);
        }
      };
      wake = flush;
      job.listeners.add(flush);
      flush();
    },
    cancel() {
      closed = true;
      if (wake) job.listeners.delete(wake);
    },
  });
}

/* forget old jobs (memory every 10 min, disk files older than the TTL) */
setInterval(async () => {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.done && now - j.at > TTL) jobs.delete(id);
  try {
    for (const f of await readdir(dir())) {
      const p = path.join(dir(), f);
      if (now - (await stat(p)).mtimeMs > TTL) await unlink(p).catch(() => {});
    }
  } catch {
    /* no jobs dir yet */
  }
}, 10 * 60_000).unref();
