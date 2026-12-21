import { sendNotification, setVapidDetails } from 'web-push';
import { env } from './env';

/** Web Push ("your answer is ready"). Keys: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY (npx web-push generate-vapid-keys). */
export type PushSub = { endpoint: string; keys: { p256dh: string; auth: string } };

let ready: boolean | null = null;
function setup() {
  if (ready !== null) return ready;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  ready = !!(pub && priv);
  if (!ready) return ready;
  // The VAPID "subject" tells push services who to contact about this sender: it must be an https:// URL or a
  // mailto: address. VAPID_SUBJECT wins; otherwise PUBLIC_URL (a bare host such as "food.example.com" gets https://).
  const site = env.publicUrl();
  const subject = process.env.VAPID_SUBJECT || (site ? (/^https?:\/\//.test(site) ? site : `https://${site}`) : 'mailto:admin@localhost');
  try {
    setVapidDetails(subject, pub!, priv!);
  } catch (e) {
    console.warn('web push disabled: bad VAPID settings', e); // never take the chat down because of push
    ready = false;
  }
  return ready;
}

export const pushKey = () => process.env.VAPID_PUBLIC_KEY ?? '';

/** Only real browser push services: the server POSTs to this URL, so it must never point anywhere else. */
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/i;
export function validSub(x: any): x is PushSub {
  if (!x || typeof x.endpoint !== 'string' || typeof x.keys?.p256dh !== 'string' || typeof x.keys?.auth !== 'string') return false;
  if (x.endpoint.length > 1000 || x.keys.p256dh.length > 200 || x.keys.auth.length > 100) return false;
  try {
    const u = new URL(x.endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

export async function sendPush(sub: PushSub, payload: { title: string; body: string; url: string; conv?: string }) {
  if (!setup()) return;
  try {
    await sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
  } catch (e: any) {
    console.warn('push failed', e?.statusCode ?? e?.message);
  }
}
