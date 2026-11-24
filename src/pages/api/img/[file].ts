import type { APIRoute } from 'astro';
import { getFile } from '../../../lib/server/store';

const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

export const GET: APIRoute = async ({ params }) => {
  const m = /^([a-f0-9]{20})\.(png|jpg|webp)$/.exec(params.file ?? '');
  if (!m) return new Response('not found', { status: 404 });
  const buf = await getFile('img', m[1], m[2]);
  if (!buf) return new Response('not found', { status: 404 });
  return new Response(new Uint8Array(buf), { headers: { 'content-type': TYPES[m[2]], 'cache-control': 'public, max-age=31536000, immutable' } });
};
