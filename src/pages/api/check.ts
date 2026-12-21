import type { APIRoute } from 'astro';
import { authorized, json } from '../../lib/server/guard';

/** GET: is this access code right? The app calls it once when the user enters the code. */
export const GET: APIRoute = ({ request }) => (authorized(request) ? json({ ok: true }) : json({ ok: false }, 401));
