/**
 * Allergy & diet profile + hidden-allergen knowledge for SE Asian dishes. Shared by server and browser.
 *  - Profile: allergens with a severity, diet styles (strings in prefs.diet), spice level.
 *  - Menu tags: what the menu reader writes per dish ("listed") and what this table adds ("likely").
 *  - conflictsFor(): which of a dish's tags clash with the profile (no AI, deterministic).
 */

export type Severity = 'avoid' | 'allergy' | 'severe';
export type Spice = 'none' | 'mild' | 'medium' | 'hot';
export type AllergenKey = 'peanut' | 'treenut' | 'shellfish' | 'fish' | 'egg' | 'milk' | 'gluten' | 'soy' | 'sesame' | 'msg';
export type Allergies = Partial<Record<AllergenKey, Severity>>;
export type Profile = { diet: string[]; allergies?: Allergies; spice?: Spice };

/** tags = menu tags that mean the dish contains it; maybe = tags that only suggest it. */
export const ALLERGENS: { key: AllergenKey; label: string; icon: string; tags: string[]; maybe: string[] }[] = [
  { key: 'peanut', label: 'Peanut', icon: '🥜', tags: ['peanut', 'nuts'], maybe: [] },
  { key: 'treenut', label: 'Tree nuts', icon: '🌰', tags: ['tree-nut', 'nuts'], maybe: [] },
  { key: 'shellfish', label: 'Shellfish / shrimp', icon: '🦐', tags: ['shellfish', 'shrimp-paste', 'oyster-sauce'], maybe: ['seafood'] },
  { key: 'fish', label: 'Fish', icon: '🐟', tags: ['fish', 'fish-sauce'], maybe: ['seafood'] },
  { key: 'egg', label: 'Egg', icon: '🥚', tags: ['egg'], maybe: [] },
  { key: 'milk', label: 'Milk', icon: '🥛', tags: ['dairy'], maybe: [] },
  { key: 'gluten', label: 'Gluten / wheat', icon: '🌾', tags: ['gluten'], maybe: ['oyster-sauce'] },
  { key: 'soy', label: 'Soy', icon: '🫘', tags: ['soy'], maybe: ['oyster-sauce'] },
  { key: 'sesame', label: 'Sesame', icon: '', tags: ['sesame'], maybe: [] },
  { key: 'msg', label: 'MSG', icon: '🧂', tags: ['msg'], maybe: [] },
];

/** Diet styles (values of prefs.diet). Legacy values still accepted, see normalizeProfile. */
export const DIET_STYLES: { key: string; label: string; icon: string; tags: string[] }[] = [
  { key: 'no-pork', label: 'No pork', icon: '🐷', tags: ['pork', 'lard'] },
  { key: 'halal', label: 'Halal', icon: '☪️', tags: ['pork', 'lard', 'alcohol'] },
  { key: 'vegetarian', label: 'Vegetarian', icon: '🥬', tags: ['pork', 'lard', 'beef', 'chicken', 'seafood', 'fish', 'shellfish', 'fish-sauce', 'shrimp-paste', 'oyster-sauce'] },
  { key: 'vegan', label: 'Vegan', icon: '🌱', tags: ['pork', 'lard', 'beef', 'chicken', 'seafood', 'fish', 'shellfish', 'fish-sauce', 'shrimp-paste', 'oyster-sauce', 'egg', 'dairy'] },
  { key: 'jay', label: 'Jay (เจ)', icon: 'เจ', tags: ['pork', 'lard', 'beef', 'chicken', 'seafood', 'fish', 'shellfish', 'fish-sauce', 'shrimp-paste', 'oyster-sauce', 'egg', 'dairy'] },
  { key: 'no-alcohol', label: 'No alcohol', icon: '🍺', tags: ['alcohol'] },
  { key: 'no-beef', label: 'No beef', icon: '🐄', tags: ['beef'] },
  { key: 'no-seafood', label: 'No seafood', icon: '🦑', tags: ['seafood', 'fish', 'shellfish', 'shrimp-paste', 'oyster-sauce', 'fish-sauce'] },
];

export const SPICES: { key: Spice; label: string }[] = [
  { key: 'none', label: 'None' }, { key: 'mild', label: 'Mild' }, { key: 'medium', label: 'Medium' }, { key: 'hot', label: 'Hot' },
];

export const TAG_LABEL: Record<string, string> = {
  peanut: 'peanut', nuts: 'nuts', 'tree-nut': 'tree nuts', shellfish: 'shellfish', 'shrimp-paste': 'shrimp paste', fish: 'fish', 'fish-sauce': 'fish sauce',
  'oyster-sauce': 'oyster sauce', egg: 'egg', dairy: 'dairy', gluten: 'gluten', soy: 'soy', sesame: 'sesame', lard: 'lard', msg: 'MSG',
  pork: 'pork', beef: 'beef', chicken: 'chicken', seafood: 'seafood', alcohol: 'alcohol', spicy: 'spicy',
};

const SEVS: Severity[] = ['avoid', 'allergy', 'severe'];
const sevRank = (s?: Severity) => (s ? SEVS.indexOf(s) + 1 : 0);

/**
 * Old prefs.diet strings keep their meaning: nut-allergy → peanut + tree nuts (allergy),
 * gluten-free → gluten (allergy), not-spicy → spice none. Unknown input is dropped. Safe on untrusted JSON.
 */
export function normalizeProfile(p: any): Required<Profile> {
  const rawDiet: string[] = Array.isArray(p?.diet) ? p.diet.map(String).slice(0, 16) : [];
  const allergies: Allergies = {};
  const a = p?.allergies && typeof p.allergies === 'object' ? p.allergies : {};
  for (const x of ALLERGENS) if (SEVS.includes(a[x.key])) allergies[x.key] = a[x.key];
  const bump = (k: AllergenKey, s: Severity) => { if (sevRank(allergies[k]) < sevRank(s)) allergies[k] = s; };
  if (rawDiet.includes('nut-allergy')) { bump('peanut', 'allergy'); bump('treenut', 'allergy'); }
  if (rawDiet.includes('gluten-free')) bump('gluten', 'allergy');
  let spice: Spice = ['none', 'mild', 'medium', 'hot'].includes(p?.spice) ? p.spice : 'hot';
  if (!p?.spice && rawDiet.includes('not-spicy')) spice = 'none';
  const diet = [...new Set(rawDiet.filter((d) => DIET_STYLES.some((s) => s.key === d)))];
  return { diet, allergies, spice };
}

export const hasProfile = (p: Profile) => !!(p.diet.length || Object.keys(p.allergies ?? {}).length || (p.spice && p.spice !== 'hot'));
export const severeOnes = (p: Profile) => ALLERGENS.filter((a) => p.allergies?.[a.key] === 'severe');

/** One line for AI prompts. */
export function profileText(p: Profile): string {
  const al = ALLERGENS.filter((a) => p.allergies?.[a.key]).map((a) => {
    const s = p.allergies![a.key]!;
    return `${a.label.toLowerCase()} (${s === 'severe' ? 'SEVERE allergy: even a trace, a shared wok/oil can hurt' : s === 'allergy' ? 'allergy' : 'avoids it'})`;
  });
  const parts = [
    `diet styles: ${p.diet.join(', ') || 'none'}${p.diet.includes('jay') ? ' (jay = Thai Buddhist vegan: no meat/fish/egg/dairy AND no garlic, onion, spring onion, chives)' : ''}`,
    `allergies/avoid: ${al.join('; ') || 'none'}`,
    `spice: ${p.spice === 'none' ? 'not spicy at all' : p.spice === 'mild' ? 'mild only' : p.spice === 'medium' ? 'medium' : 'any'}`,
  ];
  return parts.join('. ');
}

/* ------------------------------------------------------- hidden allergens */

type DishRule = { re: RegExp; tags: string[]; note: string };
/** Usual recipe in Thailand / Vietnam. Matched on the dish name (Latin with or without accents, Thai script). */
export const DISHES: DishRule[] = [
  { re: /pad ?thai|phat thai|ผัดไทย/, tags: ['peanut', 'fish-sauce', 'egg', 'shellfish', 'soy'], note: 'crushed peanuts on top, dried shrimp, egg, fish sauce, tofu' },
  { re: /som ?tam|som ?tum|papaya salad|ส้มตำ|ตำ(ไทย|ปู|ลาว|ป่า)/, tags: ['peanut', 'fish-sauce', 'shellfish'], note: 'peanuts, dried shrimp, fish sauce; often salted crab or fermented fish (pla ra)' },
  { re: /khao ?soi|khao ?soy|ข้าวซอย/, tags: ['shrimp-paste', 'fish-sauce', 'gluten', 'egg'], note: 'curry paste usually has shrimp paste; egg-wheat noodles; fish sauce' },
  { re: /satay|sate\b|สะเต๊ะ/, tags: ['peanut'], note: 'peanut sauce' },
  { re: /larb|laab|laap|ลาบ/, tags: ['fish-sauce'], note: 'fish sauce, toasted rice; often pork (larb moo) or offal' },
  { re: /\bpho\b(?!\s*mai)|phở/, tags: ['fish-sauce'], note: 'fish sauce in the broth (usually beef broth); hoisin on the table has soy, wheat, sesame' },
  { re: /banh ?mi|bánh mì/, tags: ['gluten', 'egg', 'pork', 'soy'], note: 'pork pâté, egg mayo, wheat bread, Maggi seasoning (soy, wheat)' },
  { re: /tom ?yum|tom ?yam|ต้มยำ/, tags: ['fish-sauce', 'shrimp-paste'], note: 'fish sauce; chilli paste (nam prik pao) has dried shrimp; creamy versions add milk' },
  { re: /tom ?kha|ต้มข่า/, tags: ['fish-sauce'], note: 'fish sauce' },
  { re: /green curry|red curry|yellow curry|gaeng|kaeng|แกงเขียว|แกงแดง|แกงเผ็ด|แกงกะหรี่/, tags: ['shrimp-paste', 'fish-sauce'], note: 'curry paste usually has shrimp paste; fish sauce' },
  { re: /massaman|mussaman|มัสมั่น/, tags: ['peanut', 'shrimp-paste', 'fish-sauce'], note: 'peanuts, shrimp paste in the curry paste, fish sauce' },
  { re: /panang|phanaeng|พะแนง/, tags: ['shrimp-paste', 'fish-sauce', 'peanut'], note: 'shrimp paste; often ground peanuts' },
  { re: /hang ?lay|hung ?lay|ฮังเล/, tags: ['pork', 'shrimp-paste', 'peanut'], note: 'pork curry with shrimp paste, often peanuts' },
  { re: /kra ?pao|ka ?prao|gaprao|krapow|basil (stir|fried)|กะเพรา|กระเพรา/, tags: ['oyster-sauce', 'fish-sauce', 'soy', 'gluten'], note: 'oyster sauce, fish sauce, soy sauce; often a fried egg' },
  { re: /pad see ?ew|pad si ?ew|ผัดซีอิ๊ว/, tags: ['soy', 'gluten', 'egg', 'oyster-sauce'], note: 'dark soy sauce (wheat), egg, oyster sauce' },
  { re: /rad ?na|lad ?na|ราดหน้า/, tags: ['soy', 'gluten', 'oyster-sauce'], note: 'soy & oyster sauce gravy' },
  { re: /morning glory|pak ?boong|phak ?bung|ผัดผักบุ้ง|ผักบุ้ง/, tags: ['oyster-sauce', 'soy', 'fish-sauce'], note: 'looks vegetarian but uses oyster sauce, soy bean paste, fish sauce' },
  { re: /fried rice|khao ?pad|khao ?phat|ข้าวผัด|cơm chiên/, tags: ['egg', 'fish-sauce', 'soy'], note: 'egg, fish sauce or soy sauce' },
  { re: /khao ?man ?gai|khao ?man ?kai|ข้าวมันไก่|cơm gà/, tags: ['soy', 'gluten'], note: 'sauce of fermented soybean & soy sauce' },
  { re: /khao ?kha ?moo|ข้าวขาหมู/, tags: ['pork', 'soy', 'gluten', 'egg'], note: 'stewed pork leg in soy sauce, often egg' },
  { re: /moo ?ping|หมูปิ้ง/, tags: ['pork', 'soy', 'fish-sauce'], note: 'pork marinated with soy & fish sauce' },
  { re: /moo ?krob|moo ?grob|crispy pork|หมูกรอบ/, tags: ['pork', 'soy'], note: 'pork belly' },
  { re: /nam ?prik|น้ำพริก/, tags: ['shrimp-paste', 'fish-sauce'], note: 'chilli dips usually have shrimp paste or fermented fish' },
  { re: /nam ?ngiao|น้ำเงี้ยว/, tags: ['pork', 'soy'], note: 'pork & pork-blood broth with fermented soybean (tua nao)' },
  { re: /sai ?ua|sai ?oua|ไส้อั่ว/, tags: ['pork'], note: 'pork sausage' },
  { re: /miang|เมี่ยง/, tags: ['peanut', 'shellfish', 'shrimp-paste'], note: 'peanuts, dried shrimp, shrimp-paste sauce' },
  { re: /cashew|เม็ดมะม่วง|hạt điều/, tags: ['tree-nut', 'oyster-sauce', 'soy'], note: 'cashews, oyster & soy sauce' },
  { re: /\byum\b|\byam (woon|wun|nua|talay|pla|moo|kai|gai|mamuang|som|kung|goong)|ยำ/, tags: ['fish-sauce'], note: 'fish sauce dressing; often dried shrimp or peanuts' },
  { re: /boat noodle|kuay ?teow ?reua|ก๋วยเตี๋ยวเรือ/, tags: ['pork', 'beef', 'soy', 'fish-sauce'], note: 'blood-thickened pork/beef broth, soy sauce' },
  { re: /\bsuki\b|สุกี้/, tags: ['egg', 'sesame', 'soy'], note: 'egg, sesame & soy in the sauce' },
  { re: /hoi ?tod|hoy ?tod|oyster omelet|หอยทอด/, tags: ['shellfish', 'egg', 'gluten'], note: 'mussels/oysters in egg-flour batter' },
  { re: /roti|โรตี/, tags: ['gluten', 'egg', 'dairy'], note: 'wheat dough, egg, condensed milk / margarine' },
  { re: /curry puff|กะหรี่ปั๊บ/, tags: ['gluten'], note: 'wheat pastry' },
  { re: /dim ?sum|dumpling|shumai|siu ?mai|har ?gow|ขนมจีบ|ติ่มซำ|há cảo|sủi cảo/, tags: ['gluten', 'shellfish', 'pork', 'soy', 'sesame'], note: 'wheat wrappers, shrimp/pork filling, sesame oil' },
  { re: /\bjok\b|โจ๊ก|congee/, tags: ['pork', 'egg'], note: 'often pork balls and egg' },
  { re: /thai tea|cha ?yen|ชาเย็น|ชาไทย|ชานม/, tags: ['dairy'], note: 'condensed & evaporated milk' },
  { re: /spring roll|po ?pia|ปอเปี๊ยะ/, tags: ['gluten', 'soy'], note: 'wheat wrapper; check the filling' },
  { re: /cha ?gio|chả giò|nem ran|nem rán/, tags: ['gluten', 'pork', 'shellfish', 'fish-sauce'], note: 'pork & shrimp filling, fish-sauce dip' },
  { re: /goi ?cuon|gỏi cuốn|fresh (spring )?roll|summer roll/, tags: ['shellfish', 'pork', 'peanut', 'fish-sauce'], note: 'shrimp & pork; peanut-hoisin or fish-sauce dip' },
  { re: /bun ?cha|bún chả/, tags: ['pork', 'fish-sauce'], note: 'grilled pork, fish-sauce dip' },
  { re: /bun ?bo ?hue|bún bò huế/, tags: ['beef', 'pork', 'shrimp-paste', 'fish-sauce'], note: 'shrimp paste (mắm ruốc), pork knuckle & blood, beef' },
  { re: /bun ?rieu|bún riêu/, tags: ['shellfish', 'shrimp-paste', 'fish-sauce'], note: 'crab broth, shrimp paste' },
  { re: /mi ?quang|mì quảng/, tags: ['peanut', 'shellfish', 'pork', 'fish-sauce'], note: 'peanuts, shrimp & pork, fish sauce' },
  { re: /cao ?lau|cao lầu/, tags: ['pork', 'soy'], note: 'char-siu-style pork, soy' },
  { re: /banh ?xeo|bánh xèo/, tags: ['shellfish', 'pork', 'fish-sauce'], note: 'shrimp & pork, fish-sauce dip' },
  { re: /banh ?cuon|bánh cuốn/, tags: ['pork', 'fish-sauce'], note: 'minced pork, fish-sauce dip' },
  { re: /com ?tam|cơm tấm/, tags: ['pork', 'egg', 'fish-sauce'], note: 'pork chop, egg meatloaf, fish sauce' },
  { re: /nem ?nuong|nem nướng/, tags: ['pork', 'peanut'], note: 'pork; dipping sauce often peanut-based' },
  { re: /hu ?tieu|hủ tiếu/, tags: ['pork', 'shellfish', 'fish-sauce'], note: 'pork broth, shrimp' },
  { re: /egg coffee|ca ?phe ?trung|cà phê trứng/, tags: ['egg', 'dairy'], note: 'egg yolk & condensed milk' },
  { re: /ca ?phe ?sua|cà phê sữa|ca ?phe ?muoi|bac ?xiu|bạc xỉu|cà phê muối/, tags: ['dairy'], note: 'condensed milk / cream' },
  { re: /bami|ba ?mee|บะหมี่/, tags: ['gluten', 'egg'], note: 'egg-wheat noodles' },
];

const latin = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd');

/** Tags the dish usually has even when the menu doesn't say so. */
export function hiddenFor(name: string): { tags: string[]; notes: string[] } {
  const raw = name.toLowerCase();
  const plain = latin(name);
  const tags = new Set<string>();
  const notes: string[] = [];
  for (const d of DISHES) {
    if (d.re.test(raw) || d.re.test(plain)) {
      d.tags.forEach((t) => tags.add(t));
      notes.push(d.note);
    }
  }
  return { tags: [...tags], notes };
}

export type Conflict = { contains: string[]; likely: string[]; severe: boolean; spicy: boolean };

/** Which tags of a dish clash with the profile. listed = tags the menu shows; likely = usual-recipe tags. */
export function conflictsFor(p: Profile, listed: string[], likely: string[] = []): Conflict {
  const contains = new Set<string>();
  const maybe = new Set<string>();
  let severe = false;
  const L = new Set(listed);
  const K = new Set(likely);
  for (const a of ALLERGENS) {
    const s = p.allergies?.[a.key];
    if (!s) continue;
    const hitL = a.tags.find((t) => L.has(t));
    const hitK = a.tags.find((t) => K.has(t)) ?? a.maybe.find((t) => L.has(t) || K.has(t));
    if (hitL) contains.add(a.label.toLowerCase());
    else if (hitK) maybe.add(a.label.toLowerCase());
    if ((hitL || hitK) && s === 'severe') severe = true;
  }
  for (const d of DIET_STYLES) {
    if (!p.diet.includes(d.key)) continue;
    for (const t of d.tags) {
      if (L.has(t)) contains.add(TAG_LABEL[t] ?? t);
      else if (K.has(t)) maybe.add(TAG_LABEL[t] ?? t);
    }
  }
  for (const c of contains) maybe.delete(c);
  const spicy = (p.spice === 'none' || p.spice === 'mild') && (L.has('spicy') || K.has('spicy'));
  return { contains: [...contains], likely: [...maybe], severe, spicy };
}

/** Untrusted-JSON-safe parse of the profile fields a route receives (diet strings stay as sent, normalised). */
export function profileFromBody(p: any): Required<Profile> {
  return normalizeProfile(p ?? {});
}
