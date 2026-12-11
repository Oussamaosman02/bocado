import type { APIRoute } from 'astro';
import { json } from '../../lib/server/guard';
import { pushKey } from '../../lib/server/push';

/** Public VAPID key for pushManager.subscribe (empty = push not configured). */
export const GET: APIRoute = () => json({ key: pushKey() }, 200, { 'cache-control': 'public, max-age=3600' });
