// PWA glue: service-worker registration + "New version ready" banner, the install prompt
// (Chromium beforeinstallprompt, iOS Add-to-Home-Screen hint) and ?view= deep links used by
// the manifest shortcuts. Self-contained: it only reads the tab bar and owns #pwaBanner.

type BIPEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };

const K = { visits: 'bocado:pwa:visits', acts: 'bocado:pwa:acts', snooze: 'bocado:pwa:snooze', installed: 'bocado:pwa:installed' };
const SNOOZE_MS = 14 * 864e5;
const VIEWS = ['explore', 'map', 'ask', 'saved'];

const lsGet = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
const num = (k: string) => Number(lsGet(k)) || 0;

let deferred: BIPEvent | null = null;
let showing: 'install' | 'update' | null = null;
let waitingWorker: ServiceWorker | null = null;
let installTimer = 0;
/** Set by app.ts: true while a chat answer is streaming or a server job is still pending. */
let isBusy: () => boolean = () => false;

const isStandalone = () =>
  matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: minimal-ui)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function box(): HTMLElement | null {
  return document.getElementById('pwaBanner');
}
function hide() {
  const b = box();
  if (!b) return;
  b.hidden = true;
  b.innerHTML = '';
  showing = null;
}
function render(kind: 'install' | 'update', html: string) {
  const b = box();
  if (!b) return;
  showing = kind;
  b.dataset.kind = kind;
  b.innerHTML = html;
  b.hidden = false;
}

/* ------------------------------------------------------------- install */

function installEligible() {
  if (isStandalone() || lsGet(K.installed)) return false;
  if (Date.now() < num(K.snooze)) return false;
  if (num(K.visits) < 2 && num(K.acts) < 1) return false; // wait for something meaningful
  return !!deferred || isIOS();
}

function showInstall() {
  if (showing || !installEligible()) return;
  const ios = !deferred;
  render(
    'install',
    `<img class="pwa-ic" src="/icon-192.png" alt="" width="36" height="36" />
     <p class="pwa-msg"><b>Add Bocado to your home screen</b><span>${ios ? 'Tap Share <span class="pwa-share" aria-hidden="true">⬆︎</span> then “Add to Home Screen”' : 'Works offline, opens like an app'}</span></p>
     ${ios ? '' : '<button type="button" class="pwa-go" data-pwa="install">Install</button>'}
     <button type="button" class="pwa-x" data-pwa="dismiss" aria-label="Not now">×</button>`,
  );
}

function scheduleInstall(ms: number) {
  clearTimeout(installTimer);
  installTimer = window.setTimeout(showInstall, ms);
}

async function doInstall() {
  const ev = deferred;
  if (!ev) return hide();
  deferred = null;
  hide();
  try {
    await ev.prompt();
    const { outcome } = await ev.userChoice;
    if (outcome === 'accepted') lsSet(K.installed, '1');
    else lsSet(K.snooze, String(Date.now() + SNOOZE_MS));
  } catch { /* prompt can only be used once */ }
}

// Count "meaningful" actions (a search or an AI answer) without touching app.ts: watch our own API calls.
function watchActions() {
  const orig = window.fetch.bind(window);
  window.fetch = async (...args: Parameters<typeof fetch>) => {
    const r = await orig(...args);
    try {
      const u = args[0] instanceof Request ? args[0].url : String(args[0]);
      const p = new URL(u, location.href).pathname;
      if (r.ok && (p === '/api/search' || p === '/api/chat')) {
        lsSet(K.acts, String(num(K.acts) + 1));
        if (!showing) scheduleInstall(p === '/api/chat' ? 8000 : 3000); // after the results/answer had a moment to land
      }
    } catch { /* never break the app's fetch */ }
    return r;
  };
}

function countVisit() {
  try {
    if (sessionStorage.getItem('bocado:pwa:seen')) return;
    sessionStorage.setItem('bocado:pwa:seen', '1');
  } catch { /* ignore */ }
  lsSet(K.visits, String(num(K.visits) + 1));
}

/* -------------------------------------------------------------- update */

function showUpdate(w: ServiceWorker) {
  waitingWorker = w;
  clearTimeout(installTimer);
  render(
    'update',
    `<span class="pwa-dot" aria-hidden="true"></span>
     <p class="pwa-msg"><b>New version ready</b><span>Reload to get the latest Bocado</span></p>
     <button type="button" class="pwa-go" data-pwa="reload">Reload</button>
     <button type="button" class="pwa-x" data-pwa="later" aria-label="Later">×</button>`,
  );
  applyQuietly(); // the update may land while the app is already in the background
}

let userAskedReload = false;
let quietUpdate = false;
/** A waiting update is applied quietly while the page is hidden and nothing is running; it reloads only if the
    page is still hidden when the new worker takes over. The user never sees a reload while looking at the app. */
function applyQuietly() {
  const w = waitingWorker;
  if (document.visibilityState !== 'hidden' || !w || w.state !== 'installed' || userAskedReload || quietUpdate) return;
  try { if (isBusy()) return void setTimeout(applyQuietly, 30_000); } catch { return; } // answer running: try again later
  quietUpdate = true;
  w.postMessage({ type: 'SKIP_WAITING' });
}
function applyUpdate() {
  const w = waitingWorker;
  userAskedReload = true;
  const b = box()?.querySelector<HTMLButtonElement>('[data-pwa="reload"]');
  if (b) { b.disabled = true; b.textContent = 'Reloading…'; }
  if (!w || w.state === 'activated' || w.state === 'redundant') return location.reload();
  w.postMessage({ type: 'SKIP_WAITING' });
  setTimeout(() => location.reload(), 4000); // safety net if controllerchange never fires
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  sw.addEventListener('controllerchange', () => {
    // only when the user tapped Reload, or after a quiet update while still hidden (first install also fires this)
    if (userAskedReload || (quietUpdate && document.visibilityState === 'hidden')) location.reload();
    else if (quietUpdate && waitingWorker && showing !== 'update') showUpdate(waitingWorker); // back on screen: banner as before
  });
  document.addEventListener('visibilitychange', applyQuietly);
  const go = () =>
    sw
      .register('/sw.js')
      .then((reg) => {
        const track = (w: ServiceWorker | null) => {
          if (!w) return;
          const check = () => { if (w.state === 'installed' && sw.controller) showUpdate(w); };
          check();
          w.addEventListener('statechange', check);
        };
        if (reg.waiting && sw.controller) showUpdate(reg.waiting);
        track(reg.installing);
        reg.addEventListener('updatefound', () => track(reg.installing));
        let last = Date.now();
        const poke = () => {
          if (Date.now() - last < 60_000) return;
          last = Date.now();
          reg.update().catch(() => {});
        };
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') poke(); });
        setInterval(poke, 30 * 60_000);
        (window as unknown as { __bocadoSW?: ServiceWorkerRegistration }).__bocadoSW = reg; // handy for debugging
      })
      .catch(() => {});
  if (document.readyState === 'complete') go();
  else addEventListener('load', go, { once: true });
}

/* ---------------------------------------------------------- deep links */

function openViewFromUrl() {
  const u = new URL(location.href);
  const v = u.searchParams.get('view');
  if (!v) return;
  u.searchParams.delete('view');
  history.replaceState(history.state, '', u.pathname + u.search + u.hash);
  if (VIEWS.includes(v)) document.querySelector<HTMLButtonElement>(`.tabbar button[data-view="${v}"]`)?.click();
}

/* ---------------------------------------------------------------- init */

export function initPwa(opts: { busy?: () => boolean } = {}) {
  if (opts.busy) isBusy = opts.busy;
  openViewFromUrl();
  registerSW();
  countVisit();
  watchActions();

  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // we show our own, better-timed banner
    deferred = e as BIPEvent;
    scheduleInstall(1500);
  });
  addEventListener('appinstalled', () => {
    lsSet(K.installed, '1');
    deferred = null;
    if (showing === 'install') hide();
  });
  if (isIOS() && !isStandalone()) scheduleInstall(2500);

  box()?.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-pwa]')?.dataset.pwa;
    if (a === 'install') doInstall();
    else if (a === 'dismiss') { lsSet(K.snooze, String(Date.now() + SNOOZE_MS)); hide(); }
    else if (a === 'reload') applyUpdate();
    else if (a === 'later') hide();
  });
}
