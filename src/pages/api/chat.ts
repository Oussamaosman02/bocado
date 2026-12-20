import type { APIRoute } from 'astro';
import { guard, json } from '../../lib/server/guard';
import { runAgent, type ChatTurn } from '../../lib/server/agent';
import { profileFromBody } from '../../lib/dishes';
import { attachPush, cancelJob, getJob, startJob, streamJob, validJobId } from '../../lib/server/jobs';
import { validSub } from '../../lib/server/push';
import { isRepeat } from '../../lib/server/chatlog';

const NDJSON = (job: string) => ({ 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-job-id': job });

/**
 * POST: start an answer as a server-side job and stream its events (NDJSON). The job keeps running if the phone
 * goes away; GET ?job=&from=N reconnects and replays from event N. PUT attaches a push subscription, DELETE = Stop.
 */
export const POST: APIRoute = async ({ request }) => {
  const blocked = guard(request, 'chat', 12);
  if (blocked) return blocked;
  if (Number(request.headers.get('content-length') || 0) > 30_000_000) return json({ error: 'Files too large (max ~8 MB each)' }, 413);
  const b = await request.json().catch(() => ({}));
  const id = validJobId(b.job) ? b.job : crypto.randomUUID();
  const already = await getJob(id);
  if (already) return new Response(streamJob(already, 0), { headers: NDJSON(id) }); // retried POST
  const attachments = (Array.isArray(b.attachments) ? b.attachments : [])
    .filter((f: any) => typeof f?.data === 'string' && f.data.length < 11_500_000 && /^data:(image\/(jpeg|png|webp|gif|heic)|application\/pdf);base64,/.test(f.data))
    .slice(0, 4)
    .map((f: any) => ({ kind: f.data.startsWith('data:application/pdf') ? 'pdf' : 'image', name: String(f.name ?? 'file').slice(0, 80), data: f.data }));
  const history: ChatTurn[] = (Array.isArray(b.history) ? b.history : [])
    .filter((h: any) => (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
    .slice(-12)
    .map((h: any) => ({ role: h.role, content: h.content.slice(0, 6000), ctx: typeof h.ctx === 'string' ? h.ctx.slice(0, 5000) : undefined }));
  if (!history.length || history.at(-1)!.role !== 'user') return json({ error: 'history must end with a user message' }, 400);
  const lat = Number(b.lat);
  const lon = Number(b.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return json({ error: 'location required' }, 400);
  const p = b.prefs ?? {};
  const conv = typeof b.conv === 'string' ? b.conv.slice(0, 40) : undefined;
  const q = history.at(-1)!.content;
  const repeat = isRepeat(conv, q); // same question again within 10 min: the last answer failed or missed

  const job = startJob(id, { push: validSub(b.push) ? b.push : undefined, conv, q }, (emit) =>
    runAgent(
      {
        meta: { conv, job: id, repeat },
        history,
        attachments,
        lat,
        lon,
        city: String(b.city ?? '').slice(0, 80),
        cc: /^[a-z]{2}$/i.test(b.cc ?? '') ? b.cc : undefined,
        prefs: {
          notes: String(p.notes ?? '').slice(0, 500),
          homeCurrency: String(p.homeCurrency ?? 'EUR').slice(0, 3),
          partySize: Math.max(1, Math.min(20, Number(p.partySize) || 2)),
          chinese: p.chinese !== false,
          travel: p.travel === 'drive' || p.travel === 'both' ? p.travel : 'walk',
          ...profileFromBody(p), // diet (legacy strings migrated), allergies + severity, spice
        },
      },
      emit,
    ),
  );
  return new Response(streamJob(job, 0), { headers: NDJSON(id) });
};

/** Reconnect: events from N on, then live until the answer ends. 404 = unknown or expired (e.g. lost in a restart). */
export const GET: APIRoute = async ({ request, url }) => {
  const blocked = guard(request, 'chat-resume', 120);
  if (blocked) return blocked;
  const id = url.searchParams.get('job');
  if (!validJobId(id)) return json({ error: 'bad job id' }, 400);
  const job = await getJob(id);
  if (!job) return json({ error: 'This answer is no longer on the server' }, 404);
  return new Response(streamJob(job, Number(url.searchParams.get('from')) || 0), { headers: NDJSON(id) });
};

/** Push subscription that arrived after the question was sent (the permission prompt was still open). */
export const PUT: APIRoute = async ({ request, url }) => {
  const blocked = guard(request, 'chat-resume', 120);
  if (blocked) return blocked;
  const job = await getJob(url.searchParams.get('job') ?? '');
  const b = await request.json().catch(() => ({}));
  if (!job || !validSub(b.push)) return json({ ok: false }, 400);
  if (!job.done) attachPush(job, b.push, typeof b.conv === 'string' ? b.conv.slice(0, 40) : undefined);
  return json({ ok: true });
};

/** Stop: no push for this answer. */
export const DELETE: APIRoute = async ({ request, url }) => {
  const blocked = guard(request, 'chat-resume', 120);
  if (blocked) return blocked;
  const job = await getJob(url.searchParams.get('job') ?? '');
  if (job) cancelJob(job);
  return json({ ok: true });
};
