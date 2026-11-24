import type { APIRoute } from 'astro';
import { authorized, json } from '../../lib/server/guard';

export const GET: APIRoute = ({ request }) => (authorized(request) ? json({ ok: true }) : json({ ok: false }, 401));
