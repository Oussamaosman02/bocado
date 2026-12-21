// node scripts/rules-check.mjs — checks the chat agent's hard rules (src/lib/server/rules.ts): opening hours at the
// user's local time, walking limits read from the question, and places the user ruled out.
// Cases are realistic examples in Spanish (the app answers in the user's language); opening hours are fixtures in
// Google's text format, and the dates only set the local clock.
import assert from 'node:assert/strict';
import { localClock, openCheck, parseAsks, mergeAsks, asksLine, asksFromLine, parseHours, ruledOutBy, pickOf } from '../src/lib/server/rules.ts';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('✓', name); };

ok('parseHours: split day, past midnight, 24 h, closed', () => {
  assert.deepEqual(parseHours('11 AM–2 PM, 5–10 PM'), [[660, 840], [1020, 1320]]);
  assert.deepEqual(parseHours('4\u202fPM–2\u202fAM'), [[960, 1560]]);
  assert.deepEqual(parseHours('Open 24 hours'), [[0, 1440]]);
  assert.deepEqual(parseHours('Closed'), []);
  assert.deepEqual(parseHours('07:00–22:30'), [[420, 1350]]);
});

// Example: a sushi place in Hue with a lunch break. Google still says "open, closes 10 PM", but at 14:34 it is closed.
ok('Hue: Shino Sushi with a lunch break is closed at 14:34 local', () => {
  const clock = localClock('VN', 107.59, new Date('2026-12-11T07:34:00Z'));
  assert.equal(clock.label, 'Friday 14:34');
  const asks = parseAsks('Estoy en hue y necesito un sushi que esté bueno, que esté abierto y que sea barato', clock);
  assert.equal(asks.open, true);
  const shino = { monday: '10 AM–2 PM, 5–10 PM', friday: '10 AM–2 PM, 5–10 PM' };
  const c = openCheck(shino, clock, asks.until, 'Open ⋅ Closes 10 PM'); // Google's stale "open" flag is ignored
  assert.equal(c.status, 'closed');
  assert.match(c.why, /opens 17:00/);
});

// Example: Ho Chi Minh City at 22:27 local, "q esté cerca ... y q siga abierto" (near and still open later).
ok('HCMC 22:27: "siga abierto" needs the place open for 45 more minutes', () => {
  const clock = localClock('VN', 106.68, new Date('2026-12-15T15:27:00Z'));
  assert.equal(clock.label, 'Tuesday 22:27');
  const asks = parseAsks('Queremos cenar algo, q esté cerca y q esté bueno y q sea abundante y q siga abierto ', clock);
  assert.equal(asks.open, true);
  assert.equal(asks.until, 22 * 60 + 27 + 45);
  assert.equal(asks.walkMax, 10); // "cerca" = ~10 min walking
  assert.equal(openCheck({ tuesday: '6 AM–10:30 PM' }, clock, asks.until).status, 'closes_early');
  assert.equal(openCheck({ tuesday: '4 PM–2 AM' }, clock, asks.until).status, 'open');
  assert.equal(openCheck({ monday: '5 PM–1 AM', tuesday: 'Closed' }, clock, asks.until).status, 'closed');
  assert.equal(openCheck(null, clock, asks.until, 'Open ⋅ Closes 11 PM').status, 'unknown'); // no hours = not confirmed
  // Follow-ups keep the rules: "Seguro q puedes encontrar alguno con al menos 1k reseñas", then "Cerrado".
  const prev = asksFromLine(asksLine(asks), clock);
  const f1 = mergeAsks(parseAsks('Seguro q puedes encontrar alguno con al menos 1k reseñas ', clock), prev, 'Seguro q puedes encontrar alguno con al menos 1k reseñas ');
  assert.equal(f1.open, true);
  assert.equal(f1.walkMax, 10);
  const pick = pickOf('Sí. **Probaría [Cơm Tấm Sà Bì Chưởng](https://www.google.com/maps/dir/?api=1&origin=10.755500%2C106.681300&destination=x&destination_place_id=ChIJ2eSxOIQvdTERaL5Ume1Fz1w&travelmode=walking)**');
  assert.deepEqual(ruledOutBy('Cerrado', [], pick), { id: 'ChIJ2eSxOIQvdTERaL5Ume1Fz1w', name: 'Cơm Tấm Sà Bì Chưởng', why: 'closed' });
});

ok('Chiang Mai 21:12: "abierto ... al menos hasta las 23h"', () => {
  const clock = localClock('TH', 98.98, new Date('2026-11-25T14:12:00Z'));
  const asks = parseAsks('Necesito q esté abierto y q siga abierto al menos hasta las 23h y q sea un restaurante con estrellas', clock);
  assert.equal(asks.until, 23 * 60);
  assert.equal(clock.label, 'Wednesday 21:12');
  assert.equal(openCheck({ wednesday: '11 AM–10 PM' }, clock, asks.until).status, 'closes_early');
  assert.equal(openCheck({ wednesday: '5 PM–12 AM' }, clock, asks.until).status, 'open');
});

ok('walking limits from typical questions', () => {
  const clock = { min: 600 };
  assert.equal(parseAsks('Menos d 5 min andando ', clock).walkMax, 5); // a 9-min pick broke this
  assert.equal(parseAsks('necesitamos algo cerca, menos d 10 min andando y q sea western food', clock).walkMax, 10);
  assert.equal(parseAsks('Queremos ir a desayunar, q no esté muy lejos', clock).walkMax, 10);
  assert.equal(parseAsks('algún sitio muy muy cerca donde podamos comprar paraguas?', clock).walkMax, 5);
  assert.equal(parseAsks('Demo caffee está lejos, 16 min andando ', clock).walkMax, 10); // 16 min is the complaint, not the limit
  assert.equal(parseAsks('busca kebabs y listame los q tengan más reseñas d la ciudad, no me importa la distancia', clock).walkMax, null);
  // the pick DEMO Caffee (16 min) vs "cerca": over the limit
  const lim = parseAsks('Queremos desayunar, q sea barata y q esté cerca', clock).walkMax;
  assert.ok(16 > lim);
});

ok('ruled-out places: named, or the previous pick', () => {
  const known = [{ id: 'ChIJu5p0Z6APQjERYXv3VZRYFqE', name: 'DEMO Caffee - Coffee & Brunch' }, { id: 'ChIJ4a5KiZgPQjERJJLlGnTWy3c', name: 'Confetti Coffee and Brunch' }];
  assert.equal(ruledOutBy('Demo caffee está lejos, 16 min andando ', known, null)?.id, 'ChIJu5p0Z6APQjERYXv3VZRYFqE');
  const thoms = { id: 'ChIJthomsXXXXXXXXXXXX', name: 'Thom’s Sourdough Bakery – Old Town' };
  assert.deepEqual(ruledOutBy('Al toms ya fuimos ayer', known, thoms), { ...thoms, why: 'already been there' });
  assert.equal(ruledOutBy('Queremos algo más local diría, no una cadena', known, thoms)?.why, 'user wants no chains');
  assert.equal(ruledOutBy('Hemos ido al Hoang Al final, dame recomendaciones', known, thoms), null);
});

console.log(`\n${n} checks passed`);
