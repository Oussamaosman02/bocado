import type { APIRoute } from 'astro';
import { guard, json } from '../../lib/server/guard';
import { runAgent, type AgentEvent, type ChatTurn } from '../../lib/server/agent';
import { profileFromBody } from '../../lib/dishes';

/** Streams agent events as NDJSON so the UI can show progress (search → specialists → answer). */
export const POST: APIRoute = async ({ request }) => {
  const blocked = guard(request, 'chat', 12);
  if (blocked) return blocked;
  if (Number(request.headers.get('content-length') || 0) > 30_000_000) return json({ error: 'Files too large (max ~8 MB each)' }, 413);
  const b = await request.json().catch(() => ({}));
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

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let open = true;
      const emit = (e: AgentEvent) => {
        if (!open) return;
        try {
          controller.enqueue(enc.encode(JSON.stringify(e) + '\n'));
        } catch {
          open = false; // the phone went away (screen off, network switch): finish quietly
        }
      };
      try {
        await runAgent(
          {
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
        );
      } catch (e: any) {
        console.error('agent failed', e);
        emit({ t: 'error', text: String(e?.message ?? e).slice(0, 300) });
      }
      if (open) controller.close();
    },
    cancel() {},
  });
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
};
