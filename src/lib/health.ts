/**
 * Static food-safety guide + "I got sick" helper (TH, VN). Shared by the client (works offline: no
 * network needed to render tips, phrases and numbers) and the agent. General traveller advice, not
 * medical advice. Phrases are pre-translated here; never translated at runtime.
 */

export type HealthTip = { icon: string; title: string; text: string };
export type HealthPhrase = { en: string; local: string; say: string };
export type HealthNumber = { label: string; num: string };
export type HealthGuide = {
  code: string;
  name: string;
  tips: HealthTip[];
  ors: string; // what oral rehydration salts are called / where to buy
  phrases: HealthPhrase[];
  numbers: HealthNumber[];
};

/** Same for every country. */
export const SICK_NOW: string[] = [
  'Drink small sips often: oral rehydration salts (ORS) mixed with bottled water, not just plain water.',
  'Rest, and eat plain food when you feel like it (rice, toast, bananas, plain soup).',
  'Skip alcohol, coffee, milk, very spicy and fatty food for a day or two.',
  'Wash hands with soap after the toilet and before eating; keep your own glass and towel.',
  'Anti-diarrhoea pills only ease symptoms: avoid them if you have a fever or blood in your stool, and ask a pharmacist first.',
];

export const SEE_DOCTOR: string[] = [
  'Blood or black stool, or vomiting blood',
  'High fever (38.5 °C / 101 °F or more), or a stiff neck or rash',
  'Signs of dehydration: very little or dark urine, dizziness, dry mouth, fast heartbeat',
  'Cannot keep any fluids down for 6–8 hours, or symptoms last more than 24–48 hours',
  'Severe belly pain that does not ease',
  'Children, pregnant people, older travellers or anyone with a chronic illness: see a doctor early',
];

const COMMON_TIPS = (country: string): HealthTip[] => [
  { icon: '🧊', title: 'Ice', text: `Factory ice — tubes with a hole in the middle, or uniform cubes — is made from purified water and generally fine in ${country}. Be more careful with crushed ice from big blocks at small stalls.` },
  { icon: '🔥', title: 'Busy stalls', text: 'Pick stalls with a queue and high turnover, where food is cooked hot in front of you. Avoid food that has sat out lukewarm.' },
  { icon: '🍍', title: 'Fruit', text: 'Fruit you peel yourself is safest. Pre-cut fruit is usually fine from busy vendors who keep it on ice; skip it if it has sat in the sun.' },
  { icon: '💧', title: 'Water', text: 'Do not drink tap water. Use sealed bottled water or refill stations (cheap coin machines); brushing teeth with tap water is usually fine.' },
  { icon: '🦐', title: 'Raw seafood & meat', text: 'Raw or lightly cured seafood, raw shellfish and raw-meat dishes carry the highest risk. Order them only at busy, reputable places, or skip them.' },
  { icon: '🧴', title: 'Hands', text: 'Carry hand gel and use it before eating. Wipe chopsticks and spoons if you like; locals often do.' },
];

export const HEALTH: Record<string, HealthGuide> = {
  TH: {
    code: 'TH',
    name: 'Thailand',
    tips: [
      ...COMMON_TIPS('Thailand'),
      { icon: '🌶️', title: 'Larb dib & raw dishes', text: '"Larb dib" / "larb leuat" (raw meat or blood larb) and raw pickled crab (som tam poo pla ra) cause many tourist stomach bugs. Ask for the cooked version ("larb suk").' },
    ],
    ors: 'In Thailand ORS is called "เกลือแร่" (glua-rae): sachets cost a few baht at any pharmacy (ร้านขายยา) or 7-Eleven. Sports drinks are not the same: too much sugar.',
    phrases: [
      { en: 'I have diarrhea', local: 'ท้องเสีย', say: 'tóng sǐa' },
      { en: 'I think I have food poisoning', local: 'คิดว่าอาหารเป็นพิษ', say: 'kít wâa aa-hǎan bpen pít' },
      { en: 'I need oral rehydration salts', local: 'ขอเกลือแร่สำหรับท้องเสีย', say: 'kǒr glua-rae sǎm-ràp tóng sǐa' },
      { en: 'I have a fever', local: 'มีไข้', say: 'mee kâi' },
      { en: 'I keep vomiting', local: 'อาเจียนบ่อย', say: 'aa-jian bòi' },
      { en: 'Where is the nearest hospital?', local: 'โรงพยาบาลที่ใกล้ที่สุดอยู่ที่ไหน', say: 'rohng pá-yaa-baan têe glâi têe-sùt yòo têe-nǎi' },
      { en: 'Please call an ambulance', local: 'ช่วยเรียกรถพยาบาลด้วย', say: 'chûay rîak rót pá-yaa-baan dûay' },
    ],
    numbers: [
      { label: 'Ambulance / medical emergency', num: '1669' },
      { label: 'Tourist police (English)', num: '1155' },
      { label: 'Police', num: '191' },
    ],
  },
  VN: {
    code: 'VN',
    name: 'Vietnam',
    tips: [
      ...COMMON_TIPS('Vietnam'),
      { icon: '🥬', title: 'Raw herbs & blood dishes', text: 'Raw herb plates are part of most meals and usually fine at busy places. Raw blood soup (tiết canh) and raw oysters are best skipped.' },
    ],
    ors: 'In Vietnam ORS is sold as "Oresol" in every pharmacy (nhà thuốc) for a few thousand dong a sachet. Mix it with the exact amount of bottled water on the pack.',
    phrases: [
      { en: 'I have diarrhea', local: 'Tôi bị tiêu chảy', say: 'toy bee tyew chai' },
      { en: 'I think I have food poisoning', local: 'Tôi nghĩ tôi bị ngộ độc thực phẩm', say: 'toy ngee toy bee ngoh dohk tuc fum' },
      { en: 'I need oral rehydration salts', local: 'Tôi cần Oresol (muối bù nước)', say: 'toy kun oh-reh-sol (mwoy boo nuoc)' },
      { en: 'I have a fever', local: 'Tôi bị sốt', say: 'toy bee soht' },
      { en: 'I keep vomiting', local: 'Tôi bị nôn nhiều', say: 'toy bee nohn nyew' },
      { en: 'Where is the nearest hospital?', local: 'Bệnh viện gần nhất ở đâu?', say: 'ben vyen gun nyut uh dow' },
      { en: 'Please call an ambulance', local: 'Làm ơn gọi xe cấp cứu', say: 'lahm un goy seh kup koo' },
    ],
    numbers: [
      { label: 'Ambulance', num: '115' },
      { label: 'Police', num: '113' },
      { label: 'Fire', num: '114' },
    ],
  },
};

export const healthFor = (cc?: string | null): HealthGuide | null => (cc ? (HEALTH[cc.toUpperCase()] ?? null) : null);

/* ------------------------------------------------------- air quality (client) */

export const AQI_TIPS: string[] = [
  'Above 100 (orange), sensitive people — asthma, heart or lung conditions, kids, pregnancy — should limit time outdoors.',
  'Above 150 (red), everyone should cut outdoor activity: eat indoors in air-conditioned places with the doors closed.',
  'A well-fitted N95 / KN95 / KF94 mask helps a lot; surgical and cloth masks barely filter PM2.5. Pharmacies and 7-Eleven sell them.',
  'Burning season in northern Thailand (roughly Feb–Apr) can push Chiang Mai to very unhealthy levels, usually worst in the morning.',
  'Rooftops, night markets, street stalls and garden seating mean breathing outdoor air the whole meal.',
];

/** Indoor / AC heuristic from Google type + name. Returns true (likely indoor), false (likely outdoor) or null (unknown). */
export function indoorGuess(p: { type?: string | null; name?: string | null; cuisine?: string | null }): boolean | null {
  const s = `${p.type ?? ''} ${p.name ?? ''}`.toLowerCase();
  if (/street food|food stall|\bstall\b|market|night bazaar|rooftop|roof top|beer garden|garden|outdoor|open[- ]air|riverside|terrace|food court outdoor|food truck|hawker|ตลาด|chợ|vỉa hè|beach/.test(s)) return false;
  if (/\bmall\b|shopping|plaza|central|maya|one nimman|department store|hotel|café|cafe|coffee|bakery|restaurant|bistro|dessert|ice cream|tea house|brunch|sushi|ramen|steak|pizza/.test(s)) return true;
  return null;
}
