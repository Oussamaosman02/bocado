/**
 * Scam & tourist-trap knowledge. Shared by the server (review scan, agent prompt) and the client
 * ("Before you go" sheet). Curated tips are GENERIC patterns: never name a business here
 * (defamation risk). Named places only get warnings from their own review evidence.
 */

export type ScamTip = { kind: string; title: string; text: string; nightlife?: boolean };
export type AskPhrase = { en: string; local: string; say: string };
export type CountryTips = { code: string; name: string; tips: ScamTip[]; phrases: AskPhrase[] };

export const COUNTRY_TIPS: Record<string, CountryTips> = {
  TH: {
    code: 'TH',
    name: 'Thailand',
    tips: [
      { kind: 'bill', title: 'Bar bills', nightlife: true, text: 'On some nightlife strips, bills get padded with drinks you did not order. Pay per round or check the bill line by line before paying.' },
      { kind: 'lady-drinks', title: '"Lady drinks"', nightlife: true, text: 'In hostess bars, a drink bought for staff ("lady drink") costs far more than yours, often 150–300 THB+. Agree before saying yes.' },
      { kind: 'weight', title: 'Seafood by weight', text: 'Seafood is often priced per kg or per 100 g. Ask the price per kg and the weight of your fish before it is cooked.' },
      { kind: 'no-prices', title: 'Menus without prices', text: 'If the menu shows no prices, ask the price of each dish and drink before you order.' },
      { kind: 'commission', title: 'Tuk-tuk & taxi stops', text: 'A driver who offers a very cheap ride or insists on a "better" restaurant may earn a commission there. Go where you planned.' },
      { kind: 'gem', title: 'Gem & tailor shops', text: '"Today only" gem sales or a stranger saying a temple is closed are a classic lead-in to an overpriced shop. Walk away.' },
      { kind: 'service', title: 'Service charge & VAT', text: '"++" means +10% service and +7% VAT on top of menu prices. Check the menu footer.' },
    ],
    phrases: [
      { en: 'How much is this?', local: 'อันนี้เท่าไหร่ครับ/คะ', say: 'an-nee tao-rai krap/ka' },
      { en: 'How much per kilo?', local: 'กิโลละเท่าไหร่', say: 'kilo la tao-rai' },
      { en: 'Can I see the menu with prices?', local: 'ขอดูเมนูที่มีราคาได้ไหม', say: 'kor doo menu tee mee raa-kaa dai mai' },
      { en: 'The bill, please', local: 'เช็คบิลด้วยครับ/ค่ะ', say: 'check bin duay krap/ka' },
      { en: 'I did not order this', local: 'ไม่ได้สั่งอันนี้', say: 'mai dai sang an-nee' },
    ],
  },
  VN: {
    code: 'VN',
    name: 'Vietnam',
    tips: [
      { kind: 'taxi', title: 'Taxis', text: 'Use Grab, Xanh SM or a well-known taxi brand with a running meter. Look-alike taxis with rigged meters wait at airports and tourist spots.' },
      { kind: 'rental', title: 'Motorbike rentals', text: 'Photograph the bike before you ride and keep your passport: some rentals claim damage that was already there.' },
      { kind: 'no-prices', title: 'Prices not shown', text: 'At street stalls and seafood places with no price list, ask the price first ("bao nhiêu tiền?") and agree before eating.' },
      { kind: 'weight', title: 'Seafood by weight', text: 'Live seafood is sold per kg. Ask the price per kg and watch it being weighed.' },
      { kind: 'tip', title: 'Card tip prompts', text: 'Card terminals may "suggest" a 10–18% tip. Tipping is not expected at local spots; you can choose no tip.' },
      { kind: 'service', title: 'Service charge & VAT', text: '"++" means service (5–10%) and VAT (8–10%) are added on top of menu prices.' },
    ],
    phrases: [
      { en: 'How much is this?', local: 'Cái này bao nhiêu tiền?', say: 'kai nay bow nyew tyen' },
      { en: 'How much per kilo?', local: 'Bao nhiêu một ký?', say: 'bow nyew mot kee' },
      { en: 'Is there a menu with prices?', local: 'Có thực đơn có giá không?', say: 'kaw tuc dun kaw zah khom' },
      { en: 'The bill, please', local: 'Tính tiền', say: 'ting tyen' },
      { en: 'I did not order this', local: 'Tôi không gọi món này', say: 'toy khom goy mon nay' },
    ],
  },
};

export const tipsFor = (cc?: string | null): CountryTips | null => (cc ? (COUNTRY_TIPS[cc.toUpperCase()] ?? null) : null);

/** One-line digest for the chat agent's system prompt (curated, generic, no names). */
export function tipsDigest(cc?: string | null): string {
  const t = tipsFor(cc);
  if (!t) return '';
  return t.tips.map((x) => `${x.nightlife ? '[nightlife] ' : ''}${x.title}: ${x.text}`).join(' | ');
}

/* ------------------------------------------------------- review patterns */

/** What a review complains about. Multilingual (EN / TH / VN). Matched case-insensitively. */
export const SCAM_PATTERNS: { kind: string; label: string; re: RegExp }[] = [
  { kind: 'scam', label: 'being scammed', re: /\bscam(?:med|mers?|my)?\b|\bfraud|\bcheat(?:ed|ing|ers?)?\b|\bcon artists?\b|lừa đảo|bị lừa|โกง|หลอกลวง|ต้มตุ๋น/i },
  { kind: 'overcharged', label: 'overcharging', re: /over-?charg|ripped? ?off|rip-?off|charged (?:us |me )?(?:extra|more|double|twice)|tourist pric|farang pric|inflated (?:bill|price)|price gouging|chặt chém|hét giá|แพงเกิน|โก่งราคา/i },
  { kind: 'bill', label: 'a wrong bill', re: /(?:bill|check|receipt) (?:was |is )?(?:wrong|incorrect|padded|inflated|fake)|wrong (?:bill|change)|added (?:\w+ ){0,2}(?:to|on) (?:the |our |my )?bill|fake (?:bill|receipt)|items? we (?:didn'?t|did not|never) order|hidden (?:charges?|fees?|costs?)|short-?changed/i },
  { kind: 'no-prices', label: 'no prices on the menu', re: /no prices? (?:on|in) (?:the )?menu|menu (?:had|has|with|without) no prices|menu without prices|(?:didn'?t|did not|never|wouldn'?t) (?:show|tell|say|give) (?:us |me )?(?:the |any )?prices?|prices? (?:were |was )?not (?:shown|listed|displayed)/i },
  { kind: 'lady-drinks', label: '"lady drinks"', re: /lady ?drinks?|ladies'? drinks?|buy (?:her|them|the girls?) (?:a )?drinks?/i },
  { kind: 'weight', label: 'pricing by weight', re: /(?:by (?:the )?weight|per (?:kg|kilo|100 ?g)|weighed)[^.!?]{0,80}(?:scam|over-?charg|rip|shock|crazy|insane|ridiculous)|(?:scam|over-?charg|rip|shock)[^.!?]{0,80}(?:by (?:the )?weight|per (?:kg|kilo|100 ?g)|weighed)/i },
  { kind: 'commission', label: 'driver commission stops', re: /\bcommission\b|tuk-?tuk (?:driver )?(?:took|brought|drove|dropped) (?:us|me)|(?:taxi|grab|driver) (?:took|brought|dropped) (?:us|me) here/i },
];

/** "not a scam", "no hidden charges", "never felt ripped off" — a negation just before the match. */
export const NEGATED = /\b(?:no|not|never|nor|without|zero|nothing|isn'?t|wasn'?t|aren'?t|weren'?t|don'?t|didn'?t|doesn'?t|no sign of|free of)\b[^.!?]{0,18}$|ไม่|không\s*$/i;
