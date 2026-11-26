import type { APIRoute } from 'astro';
import { guard, json } from '../../lib/server/guard';
import { checkBill } from '../../lib/server/fairprice';
import { resolveCountry } from '../../lib/server/places';

const MAX_IMAGE_CHARS = Math.ceil((4 * 1024 * 1024 * 4) / 3) + 100; // ~4 MB as a data URL

/** POST {image?: dataURL, text?, lat, lon, cc?, placeName?} → BillCheck (see fairprice.ts). */
export const POST: APIRoute = async ({ request }) => {
  const blocked = guard(request, 'pricecheck', 10);
  if (blocked) return blocked;
  const b = await request.json().catch(() => ({}));
  const image = typeof b.image === 'string' && b.image ? b.image : undefined;
  const text = typeof b.text === 'string' ? b.text.trim().slice(0, 3000) : '';
  if (!image && !text) return json({ error: 'Send a bill photo (image) or a text' }, 400);
  if (image && !/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]/.test(image.slice(0, 40))) {
    return json({ error: 'image must be a JPEG, PNG or WebP data URL' }, 400);
  }
  if (image && image.length > MAX_IMAGE_CHARS) return json({ error: 'Image is over 4 MB' }, 413);
  const lat = Number(b.lat);
  const lon = Number(b.lon);
  let cc = typeof b.cc === 'string' && /^[A-Za-z]{2}$/.test(b.cc) ? b.cc.toUpperCase() : '';
  if (!cc && Number.isFinite(lat) && Number.isFinite(lon)) cc = (await resolveCountry(lat, lon).catch(() => null))?.code ?? '';
  try {
    return json(await checkBill({ imageDataUrl: image, text: text || undefined, cc: cc && cc !== 'XX' ? cc : 'TH', placeName: typeof b.placeName === 'string' ? b.placeName.slice(0, 100) : undefined }));
  } catch (e: any) {
    console.error('pricecheck failed', e);
    return json({ error: `Bill check failed: ${e?.message ?? e}` }, 502);
  }
};
