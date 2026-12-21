export type Country = {
  code: string;
  name: string;
  currency: string;
  lang: string; // Google hl for local-language searches
  bbox: [number, number, number, number]; // minLat, maxLat, minLon, maxLon (coarse)
  pricingNotes: string; // specialist knowledge injected into the analyst
};

// Small countries first: bounding boxes overlap.
export const COUNTRIES: Country[] = [
  { code: 'SG', name: 'Singapore', currency: 'SGD', lang: 'zh-CN', bbox: [1.15, 1.48, 103.6, 104.1], pricingNotes: '"++" means +10% service +9% GST. Hawker centres have no service charge.' },
  { code: 'HK', name: 'Hong Kong', currency: 'HKD', lang: 'zh-HK', bbox: [22.15, 22.57, 113.83, 114.45], pricingNotes: 'Sit-down restaurants usually add a 10% service charge; cha chaan teng usually do not.' },
  { code: 'TW', name: 'Taiwan', currency: 'TWD', lang: 'zh-TW', bbox: [21.8, 25.4, 119.9, 122.1], pricingNotes: 'Mid/high-end restaurants often add 10% service. Night markets are cash only.' },
  { code: 'KH', name: 'Cambodia', currency: 'KHR', lang: 'km', bbox: [10.4, 14.7, 102.3, 107.7], pricingNotes: 'Tourist menus are often in USD; change may come in riel (4,000 KHR ≈ 1 USD).' },
  { code: 'LA', name: 'Laos', currency: 'LAK', lang: 'lo', bbox: [13.9, 22.5, 100.1, 107.7], pricingNotes: 'Cash economy; some places add 10% VAT.' },
  { code: 'VN', name: 'Vietnam', currency: 'VND', lang: 'vi', bbox: [8.4, 23.4, 102.1, 109.5], pricingNotes: 'Prices often shown in thousands ("50k" = 50,000 VND). Upscale/tourist places may add 5-10% service + 8-10% VAT ("++"); card terminals sometimes "suggest" 10-18% tips — tipping is not expected at local spots. Street food 30-60k, local restaurant 60-150k per dish.' },
  { code: 'TH', name: 'Thailand', currency: 'THB', lang: 'th', bbox: [5.6, 20.5, 97.3, 105.7], pricingNotes: '"++" or "prices exclude" means +10% service charge +7% VAT (≈ +17.7%). Street food 50-100 THB per dish; mall/tourist cafés 150-400. Tipping is optional.' },
  { code: 'MY', name: 'Malaysia', currency: 'MYR', lang: 'ms', bbox: [0.85, 7.4, 99.6, 119.3], pricingNotes: '"++" means +10% service +6-8% SST. Mamak/hawker stalls have no extras.' },
  { code: 'PH', name: 'Philippines', currency: 'PHP', lang: 'fil', bbox: [4.6, 21.1, 116.9, 126.6], pricingNotes: 'Restaurants commonly add 10% service charge; VAT 12% usually included.' },
  { code: 'ID', name: 'Indonesia', currency: 'IDR', lang: 'id', bbox: [-11, 6, 95, 141], pricingNotes: '"++" in Bali means +10% tax +5-11% service (~21%). Warungs have no extras.' },
  { code: 'KR', name: 'South Korea', currency: 'KRW', lang: 'ko', bbox: [33, 38.7, 124.5, 131], pricingNotes: 'Prices include tax; no tipping. Many BBQ places require min. 2 portions.' },
  { code: 'JP', name: 'Japan', currency: 'JPY', lang: 'ja', bbox: [24, 45.6, 122.9, 146], pricingNotes: 'Prices may be shown before 10% tax (税抜). Izakaya may charge an otoshi/table charge (300-800 JPY). No tipping.' },
  { code: 'CN', name: 'China', currency: 'CNY', lang: 'zh-CN', bbox: [18, 53.6, 73.5, 135], pricingNotes: 'No tipping; card payments mostly via Alipay/WeChat Pay.' },
  // Outside Asia: enough for the right currency, search language and tipping notes. Portugal before Spain (boxes overlap).
  { code: 'PT', name: 'Portugal', currency: 'EUR', lang: 'pt', bbox: [36.9, 42.2, -9.6, -6.2], pricingNotes: 'VAT included. Bread, olives and butter put on the table (couvert) are charged if you eat them. Tipping is optional.' },
  { code: 'ES', name: 'Spain', currency: 'EUR', lang: 'es', bbox: [35.9, 43.8, -9.4, 4.4], pricingNotes: 'VAT included; "menú del día" lunch deals are the best value.' },
  { code: 'FR', name: 'France', currency: 'EUR', lang: 'fr', bbox: [41.3, 51.1, -5.2, 9.6], pricingNotes: 'Service and VAT are included by law ("service compris"); tipping is optional. The "formule" or "menu" is the best-value set meal.' },
  { code: 'IT', name: 'Italy', currency: 'EUR', lang: 'it', bbox: [36.6, 47.1, 6.6, 18.6], pricingNotes: 'A "coperto" (cover charge, often €1-4 per person) may be added; a "servizio" of 10-15% must be stated on the menu. Tipping is optional.' },
  { code: 'GB', name: 'United Kingdom', currency: 'GBP', lang: 'en', bbox: [49.9, 60.9, -8.2, 1.8], pricingNotes: 'VAT included. A 12.5% "discretionary" service charge is often added to the bill; you may ask to remove it.' },
  { code: 'MX', name: 'Mexico', currency: 'MXN', lang: 'es', bbox: [14.5, 32.7, -118.4, -86.7], pricingNotes: 'Prices include IVA (16% VAT). Tip 10-15% at sit-down restaurants; street stalls do not expect it. "$" on menus means pesos.' },
  { code: 'US', name: 'United States', currency: 'USD', lang: 'en', bbox: [24.5, 49.4, -125, -66.9], pricingNotes: 'Menu prices exclude sales tax (about 4-10%) and tip; add 18-22% tip at sit-down restaurants.' },
];

const FALLBACK: Country = { code: 'XX', name: 'Unknown', currency: 'USD', lang: 'en', bbox: [0, 0, 0, 0], pricingNotes: '' };

export function countryAt(lat: number, lon: number): Country {
  return (
    COUNTRIES.find(({ bbox: [a, b, c, d] }) => lat >= a && lat <= b && lon >= c && lon <= d) ?? FALLBACK
  );
}

export function countryByCode(cc?: string | null): Country | undefined {
  if (!cc) return undefined;
  const c = cc.toUpperCase();
  return COUNTRIES.find((x) => x.code === c);
}

/** Bounding boxes overlap (Hanoi sits inside Laos' box), so the server prefers real reverse geocoding. */
export function countryByName(name?: string): Country | undefined {
  if (!name) return undefined;
  const n = name.toLowerCase().trim();
  return COUNTRIES.find((c) => c.name.toLowerCase() === n);
}
