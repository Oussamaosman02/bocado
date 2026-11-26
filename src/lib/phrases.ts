/**
 * "Show the cook" card: fixed, hand-written Thai and Vietnamese phrases (no AI at runtime, works offline).
 * Thai drops the pronoun (natural in Thai and gender-neutral); Vietnamese uses "Tôi".
 * {x} is replaced by the item name in that language.
 */
import type { AllergenKey, Severity, Spice } from './dishes';

export type CardLang = 'th' | 'vi';
type L = { th: string; vi: string; en: string };

export const CARD_LANGS: { key: CardLang; label: string; voice: string; cc: string }[] = [
  { key: 'th', label: 'ไทย Thai', voice: 'th-TH', cc: 'TH' },
  { key: 'vi', label: 'Tiếng Việt', voice: 'vi-VN', cc: 'VN' },
];

export const CARD: Record<'title' | 'intro' | 'cantMake' | 'thanks' | 'askHead' | 'clean' | 'yes' | 'no' | 'severeHead', L> = {
  title: { th: 'ถึงพ่อครัวแม่ครัว กรุณาอ่านก่อนทำอาหาร', vi: 'Gửi đầu bếp: Vui lòng đọc trước khi nấu', en: 'To the cook: please read before cooking' },
  intro: { th: 'ขอโทษที่รบกวน เรื่องอาหารสำคัญมากสำหรับสุขภาพ', vi: 'Xin lỗi đã làm phiền. Việc này rất quan trọng cho sức khỏe của tôi.', en: 'Sorry to bother you. This is very important for my health.' },
  severeHead: { th: 'แพ้อาหารรุนแรง', vi: 'Dị ứng thức ăn rất nặng', en: 'Severe food allergy' },
  clean: { th: 'กรุณาใช้กระทะ ตะหลิว และน้ำมันใหม่ที่สะอาด', vi: 'Xin dùng chảo, dụng cụ sạch và dầu mới.', en: 'Please use a clean wok, clean utensils and fresh oil.' },
  cantMake: { th: 'ถ้าทำให้ไม่ได้ ไม่เป็นไร กรุณาบอกตรงๆ', vi: 'Nếu không làm được thì không sao, xin cứ nói thẳng với tôi.', en: "If you can't make it safely, that's OK. Please just tell me." },
  thanks: { th: 'ขอบคุณมาก', vi: 'Xin cảm ơn rất nhiều!', en: 'Thank you very much!' },
  askHead: { th: 'กรุณาชี้คำตอบ', vi: 'Xin chỉ vào câu trả lời', en: 'Please point to the answer' },
  yes: { th: 'มี', vi: 'Có', en: 'Yes' },
  no: { th: 'ไม่มี', vi: 'Không', en: 'No' },
};

/** Question per item: "Does this dish contain {x}?" */
export const ASK: L = { th: 'อาหารจานนี้มี{x}ไหม', vi: 'Món này có {x} không?', en: 'Does this dish contain {x}?' };

/** Short name (used inside sentences) + the hidden forms to rule out. */
export const ALLERGEN_PHRASES: Record<AllergenKey, { name: L; hidden: L }> = {
  peanut: {
    name: { th: 'ถั่วลิสง', vi: 'đậu phộng (lạc)', en: 'peanuts' },
    hidden: { th: 'ห้ามใส่ถั่วลิสง ถั่วป่น และน้ำมันถั่วลิสง', vi: 'Không đậu phộng, không đậu phộng rang giã, không dầu đậu phộng.', en: 'No peanuts, no crushed peanuts, no peanut oil.' },
  },
  treenut: {
    name: { th: 'ถั่วเปลือกแข็ง (เม็ดมะม่วงหิมพานต์ อัลมอนด์ วอลนัท)', vi: 'các loại hạt (hạt điều, hạnh nhân, óc chó)', en: 'tree nuts (cashew, almond, walnut)' },
    hidden: { th: 'ห้ามใส่เม็ดมะม่วงหิมพานต์ อัลมอนด์ และถั่วชนิดอื่น', vi: 'Không hạt điều, hạnh nhân hay các loại hạt khác.', en: 'No cashews, almonds or other nuts.' },
  },
  shellfish: {
    name: { th: 'กุ้ง ปู หอย', vi: 'tôm, cua, sò', en: 'shellfish (shrimp, crab, clams)' },
    hidden: { th: 'ห้ามใส่กุ้ง กุ้งแห้ง กะปิ ปู หอย และน้ำมันหอย', vi: 'Không tôm, tôm khô, mắm tôm, cua, sò, và dầu hào.', en: 'No shrimp, dried shrimp, shrimp paste, crab, clams or oyster sauce.' },
  },
  fish: {
    name: { th: 'ปลา', vi: 'cá', en: 'fish' },
    hidden: { th: 'ห้ามใส่ปลา น้ำปลา ปลาร้า และปลาแห้ง', vi: 'Không cá, nước mắm, mắm nêm và cá khô.', en: 'No fish, fish sauce, fermented fish or dried fish.' },
  },
  egg: {
    name: { th: 'ไข่', vi: 'trứng', en: 'egg' },
    hidden: { th: 'ห้ามใส่ไข่ รวมถึงบะหมี่ไข่และมายองเนส', vi: 'Không trứng, kể cả mì trứng và sốt mayonnaise.', en: 'No egg, also no egg noodles or mayonnaise.' },
  },
  milk: {
    name: { th: 'นม', vi: 'sữa', en: 'milk' },
    hidden: { th: 'ห้ามใส่นม เนย ชีส ครีม และนมข้นหวาน', vi: 'Không sữa, bơ, phô mai, kem và sữa đặc.', en: 'No milk, butter, cheese, cream or condensed milk.' },
  },
  gluten: {
    name: { th: 'แป้งสาลี (กลูเตน)', vi: 'bột mì (gluten)', en: 'wheat (gluten)' },
    hidden: { th: 'ห้ามใส่แป้งสาลี บะหมี่ ซีอิ๊ว ซอสหอยนางรม และแป้งชุบทอด', vi: 'Không bột mì, mì, xì dầu (nước tương), dầu hào và bột chiên.', en: 'No wheat flour, wheat noodles, soy sauce, oyster sauce or batter.' },
  },
  soy: {
    name: { th: 'ถั่วเหลือง', vi: 'đậu nành', en: 'soy' },
    hidden: { th: 'ห้ามใส่ถั่วเหลือง เต้าหู้ ซีอิ๊ว และเต้าเจี้ยว', vi: 'Không đậu nành, đậu phụ, xì dầu (nước tương) và tương.', en: 'No soy, tofu, soy sauce or soybean paste.' },
  },
  sesame: {
    name: { th: 'งา', vi: 'mè (vừng)', en: 'sesame' },
    hidden: { th: 'ห้ามใส่งา และน้ำมันงา', vi: 'Không mè (vừng) và dầu mè.', en: 'No sesame seeds, no sesame oil.' },
  },
  msg: {
    name: { th: 'ผงชูรส', vi: 'bột ngọt (mì chính)', en: 'MSG' },
    hidden: { th: 'ไม่ใส่ผงชูรส และผงปรุงรส', vi: 'Không bột ngọt (mì chính) và hạt nêm.', en: 'No MSG, no seasoning powder.' },
  },
};

/** The main sentence per severity. */
export const SEVERITY_LINE: Record<Severity, L> = {
  severe: {
    th: 'แพ้{x}รุนแรงมาก แม้เพียงนิดเดียว หรือใช้กระทะ ตะหลิว น้ำมันร่วมกัน ก็ทำให้ป่วยหนักได้',
    vi: 'Tôi bị dị ứng {x} rất nặng. Chỉ một chút, hoặc dùng chung chảo, dụng cụ hay dầu, cũng có thể làm tôi bị bệnh nặng.',
    en: 'I am severely allergic to {x}. Even a little, or a shared wok, utensil or oil, can make me very sick.',
  },
  allergy: { th: 'แพ้{x} กินแล้วจะป่วย', vi: 'Tôi bị dị ứng {x}. Ăn vào tôi sẽ bị bệnh.', en: 'I am allergic to {x}. It makes me sick.' },
  avoid: { th: 'ไม่ทาน{x}', vi: 'Tôi không ăn {x}.', en: "I don't eat {x}." },
};

/** Diet styles: one full line each (+ the item name for the yes/no question). */
export const DIET_PHRASES: Record<string, { line: L; name: L }> = {
  'no-pork': {
    line: { th: 'ไม่ทานหมู: ห้ามใส่หมู น้ำมันหมู กากหมู และน้ำซุปกระดูกหมู', vi: 'Tôi không ăn thịt heo (thịt lợn): không mỡ heo, tóp mỡ, nước dùng xương heo, chả hay pa-tê.', en: 'No pork: no lard, no crackling, no pork broth.' },
    name: { th: 'หมู หรือน้ำมันหมู', vi: 'thịt heo hoặc mỡ heo', en: 'pork or lard' },
  },
  halal: {
    line: { th: 'ทานเฉพาะอาหารฮาลาล: ไม่มีหมู น้ำมันหมู แอลกอฮอล์ และใช้เนื้อสัตว์ฮาลาลเท่านั้น', vi: 'Tôi chỉ ăn đồ Halal (Hồi giáo): không thịt heo, không mỡ heo, không rượu bia, thịt phải Halal.', en: 'Halal only: no pork, no lard, no alcohol (also in sauces), halal meat only.' },
    name: { th: 'หมู น้ำมันหมู หรือแอลกอฮอล์', vi: 'thịt heo, mỡ heo hoặc rượu', en: 'pork, lard or alcohol' },
  },
  vegetarian: {
    line: { th: 'ทานมังสวิรัติ: ไม่ทานเนื้อสัตว์ ปลา กุ้ง น้ำปลา กะปิ ซอสหอยนางรม และน้ำซุปเนื้อสัตว์ (ทานไข่และนมได้)', vi: 'Tôi ăn chay: không thịt, cá, tôm, không nước mắm, mắm tôm, dầu hào hay nước dùng từ thịt (ăn được trứng và sữa).', en: 'Vegetarian: no meat, fish, shrimp, fish sauce, shrimp paste, oyster sauce or meat broth (egg and milk are OK).' },
    name: { th: 'เนื้อสัตว์ น้ำปลา หรือซอสหอยนางรม', vi: 'thịt, nước mắm hoặc dầu hào', en: 'meat, fish sauce or oyster sauce' },
  },
  vegan: {
    line: { th: 'ทานวีแกน: ไม่ทานเนื้อสัตว์ ปลา อาหารทะเล ไข่ นม เนย น้ำผึ้ง น้ำปลา กะปิ และซอสหอยนางรม', vi: 'Tôi ăn thuần chay (vegan): không thịt, cá, hải sản, trứng, sữa, bơ, mật ong, nước mắm, mắm tôm hay dầu hào.', en: 'Vegan: no meat, fish, seafood, egg, milk, butter, honey, fish sauce, shrimp paste or oyster sauce.' },
    name: { th: 'เนื้อสัตว์ ไข่ นม หรือน้ำปลา', vi: 'thịt, trứng, sữa hoặc nước mắm', en: 'meat, egg, milk or fish sauce' },
  },
  jay: {
    line: { th: 'ทานเจ: ไม่มีเนื้อสัตว์ ไข่ นม และงดกระเทียม หัวหอม ต้นหอม กุยช่าย', vi: 'Tôi ăn chay kiểu Phật giáo: không thịt, cá, trứng, sữa, và không hành, tỏi, hẹ, kiệu.', en: 'Jay (Buddhist vegan): no meat, fish, egg or milk, and no garlic, onion, spring onion or chives.' },
    name: { th: 'เนื้อสัตว์ กระเทียม หรือหัวหอม', vi: 'thịt, tỏi hoặc hành', en: 'meat, garlic or onion' },
  },
  'no-alcohol': {
    line: { th: 'ไม่ทานแอลกอฮอล์ รวมถึงเหล้าหรือไวน์ที่ใช้ปรุงอาหาร', vi: 'Tôi không dùng rượu bia, kể cả rượu nấu ăn.', en: 'No alcohol, also none used in cooking.' },
    name: { th: 'แอลกอฮอล์', vi: 'rượu', en: 'alcohol' },
  },
  'no-beef': {
    line: { th: 'ไม่ทานเนื้อวัว รวมถึงน้ำซุปเนื้อ', vi: 'Tôi không ăn thịt bò, kể cả nước dùng bò.', en: 'No beef, no beef broth.' },
    name: { th: 'เนื้อวัว', vi: 'thịt bò', en: 'beef' },
  },
  'no-seafood': {
    line: { th: 'ไม่ทานอาหารทะเล: ไม่มีปลา กุ้ง ปู หอย ปลาหมึก', vi: 'Tôi không ăn hải sản: không cá, tôm, cua, sò, mực.', en: 'No seafood: no fish, shrimp, crab, clams or squid.' },
    name: { th: 'อาหารทะเล', vi: 'hải sản', en: 'seafood' },
  },
};

export const SPICE_PHRASES: Record<Spice, L> = {
  none: { th: 'ไม่เผ็ดเลย ไม่ใส่พริกเลย', vi: 'Không cay chút nào, xin đừng cho ớt.', en: 'Not spicy at all, please. No chilli at all.' },
  mild: { th: 'เผ็ดนิดหน่อยเท่านั้น', vi: 'Chỉ hơi cay một chút thôi.', en: 'Only a little spicy, please.' },
  medium: { th: 'เผ็ดกลางๆ', vi: 'Cay vừa thôi.', en: 'Medium spicy, please.' },
  hot: { th: 'เผ็ดได้', vi: 'Tôi ăn cay được.', en: 'Spicy is fine.' },
};

export const fill = (s: string, x: string) => s.replace('{x}', x);
