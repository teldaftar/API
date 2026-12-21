/**
 * Phone-name normalization for the "top sold phones" ranking.
 *
 * Sellers type the same model many ways: "iphone 11", "Iphone11",
 * "iPhone 11 128", "iPhone 11 64gb qora", "Айфон 11 8/128". We fold them to one
 * key by dropping memory sizes, colours, condition/region noise and brand
 * prefixes, and by splitting letter↔digit boundaries ("iphone11" → "iphone 11",
 * "a54" → "a 54") so spacing never matters. The display label is rebuilt from
 * the same tokens with proper casing ("iPhone 11", "Samsung A54").
 *
 * Model qualifiers (pro, max, plus, mini, ultra, note, fold, …) are kept, so
 * "iPhone 11" and "iPhone 11 Pro Max" stay separate models.
 */

/** Numbers that only ever mean storage (GB) when they stand alone. */
const STORAGE_SIZES = new Set([32, 64, 128, 256, 512, 1024, 2048]);
/** Small numbers that are RAM/storage once a model number was already seen. */
const SMALL_MEMORY_SIZES = new Set([1, 2, 3, 4, 6, 8, 12, 16, 18, 24]);

/** Whole-word spelling fixes, applied before tokenizing. */
const SYNONYMS: [RegExp, string][] = [
  [/(^|\s)(айфон|aifon|ayfon|ayfon|iphon|ifon)(?=\s|\d|$)/g, '$1iphone'],
  [/(^|\s)(самсунг|samsug|samsng)(?=\s|\d|$)/g, '$1samsung'],
  [/(^|\s)(редми)(?=\s|\d|$)/g, '$1redmi'],
  [/(^|\s)(сяоми|ксиоми|xiomi|xaomi)(?=\s|\d|$)/g, '$1xiaomi'],
  [/(^|\s)(галакси)(?=\s|\d|$)/g, '$1galaxy'],
  [/promax/g, 'pro max'],
  [/про\s*макс/g, 'pro max'],
  [/(^|\s)про(?=\s|$)/g, '$1pro'],
  [/(^|\s)макс(?=\s|$)/g, '$1max'],
  [/(^|\s)плюс(?=\s|$)/g, '$1plus'],
];

/** Words that never distinguish one model from another. */
const NOISE = new Set([
  // memory / connectivity
  'gb',
  'tb',
  'гб',
  'тб',
  'ram',
  'rom',
  'xotira',
  'память',
  'lte',
  '5g',
  '4g',
  '3g',
  'dual',
  'sim',
  'duos',
  'esim',
  'nfc',
  // condition / packaging / region
  'yangi',
  'new',
  'новый',
  'used',
  'bu',
  'бу',
  'ishlatilgan',
  'original',
  'orginal',
  'org',
  'ori',
  'kopiya',
  'copy',
  'telefon',
  'phone',
  'tel',
  'karobka',
  'korobka',
  'box',
  'quti',
  'zaryadka',
  'global',
  'version',
  'versiya',
  'eu',
  'ru',
  'us',
  'usa',
  'uz',
  'ch',
  'll',
  'ja',
  'hk',
  'kh',
  'za',
  'zp',
  'ref',
  'refurbished',
  // colours (en / uz / ru)
  'black',
  'white',
  'blue',
  'red',
  'green',
  'gold',
  'silver',
  'gray',
  'grey',
  'purple',
  'pink',
  'yellow',
  'orange',
  'midnight',
  'starlight',
  'graphite',
  'sierra',
  'titanium',
  'natural',
  'desert',
  'space',
  'rose',
  'coral',
  'violet',
  'lavender',
  'mint',
  'cream',
  'qora',
  'oq',
  'kok',
  'qizil',
  'yashil',
  'oltin',
  'tilla',
  'kumush',
  'kulrang',
  'sariq',
  'pushti',
  'binafsha',
  'jigarrang',
  'черный',
  'чёрный',
  'белый',
  'синий',
  'красный',
  'зеленый',
  'золотой',
  'серый',
  'серебристый',
  'розовый',
  'фиолетовый',
  'желтый',
]);

/** Brand words dropped from the key (kept only for the label). */
const KEY_DROP = new Set(['apple', 'samsung', 'galaxy']);

/** Canonical casing for the label. */
const CASING: Record<string, string> = {
  iphone: 'iPhone',
  ipad: 'iPad',
  se: 'SE',
  xr: 'XR',
  xs: 'XS',
  x: 'X',
  poco: 'POCO',
  oneplus: 'OnePlus',
  hmd: 'HMD',
  zte: 'ZTE',
};

export interface PhoneModel {
  /** Grouping key — identical for every spelling of one model. */
  key: string;
  /** Human label, e.g. "iPhone 11 Pro Max", "Samsung A54", "Redmi Note 13". */
  label: string;
}

function tokenize(raw: string): string[] {
  let s = ` ${raw.toLowerCase().replace(/ё/g, 'е')} `;
  // Memory written with a unit: "128gb", "128 гб", "1tb", "256g".
  s = s.replace(/(\d+)\s*(gb|gig|tb|гб|тб|g|г)(?=[^a-zа-я]|$)/g, ' ');
  for (const [re, to] of SYNONYMS) s = s.replace(re, to);
  // "13 Pro+" → "13 pro plus" (a "+" glued to a word, not "8+256").
  s = s.replace(/([a-zа-я])\s*\+/g, '$1 plus');
  // Apostrophes (o'q, ko'k) vanish; everything else but / + becomes a space.
  s = s.replace(/[''`ʻʼ‘’]/g, '');
  s = s.replace(/[^a-z0-9а-я/+]+/g, ' ');
  // Split letter↔digit boundaries so spacing doesn't matter: iphone11, a54, 13c.
  s = s.replace(/([a-zа-я])(\d)/g, '$1 $2').replace(/(\d)([a-zа-я])/g, '$1 $2');
  return s.split(/\s+/).filter(Boolean);
}

/** Model-identifying tokens, in order, with memory/noise removed. */
function modelTokens(raw: string): string[] {
  const out: string[] = [];
  let seenNumber = false;
  for (const tok of tokenize(raw)) {
    // "8/256", "11/128", "8+256": RAM/storage pair — or "model/storage" when
    // no model number came first ("iphone 11/128").
    const pair = /^(\d+)[/+](\d+)$/.exec(tok);
    if (pair) {
      if (!seenNumber) {
        out.push(pair[1]);
        seenNumber = true;
      }
      continue;
    }
    if (/^\d+$/.test(tok)) {
      const n = Number(tok);
      if (STORAGE_SIZES.has(n)) continue;
      if (seenNumber && SMALL_MEMORY_SIZES.has(n)) continue;
      out.push(String(n));
      seenNumber = true;
      continue;
    }
    // Apple region codes: "ll/a", "ch/a", "j/a", "zp/a".
    if (/^[a-z]{1,2}\/a$/.test(tok)) continue;
    for (const word of tok.split(/[/+]+/)) {
      if (!word || NOISE.has(word)) continue;
      if (/^\d+$/.test(word)) {
        // A lone number left after splitting ("128/") — treat like above.
        const n = Number(word);
        if (STORAGE_SIZES.has(n) || (seenNumber && SMALL_MEMORY_SIZES.has(n)))
          continue;
        seenNumber = true;
      }
      out.push(word);
    }
  }
  return out;
}

function labelFrom(tokens: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = parts.length ? parts[parts.length - 1] : '';
    const isNum = /^\d+$/.test(tok);
    // Single-letter series glued to its number: "a 54" → "A54", "s 24" → "S24".
    if (isNum && /^[A-Z]$/.test(prev)) {
      parts[parts.length - 1] = prev + tok;
      continue;
    }
    // Number + single-letter suffix: "13 c" → "13C", "7 a" → "7a".
    if (/^[a-z]$/.test(tok) && /\d$/.test(prev) && tok !== 'x') {
      parts[parts.length - 1] = prev + tok;
      continue;
    }
    if (isNum) parts.push(tok);
    else if (CASING[tok]) parts.push(CASING[tok]);
    else if (tok.length === 1) parts.push(tok.toUpperCase());
    else parts.push(tok.charAt(0).toUpperCase() + tok.slice(1));
  }
  return parts.join(' ');
}

export function normalizePhoneModel(raw: string): PhoneModel {
  const tokens = modelTokens(raw ?? '');
  if (tokens.length === 0) {
    const fallback = (raw ?? '').trim();
    return { key: fallback.toLowerCase(), label: fallback };
  }
  const keyTokens = tokens.filter((tk) => !KEY_DROP.has(tk));
  // "apple"/"galaxy" never add information to the label either.
  const labelTokens = tokens.filter((tk) => tk !== 'apple' && tk !== 'galaxy');
  const key = (keyTokens.length ? keyTokens : tokens).join(' ');
  return { key, label: labelFrom(labelTokens.length ? labelTokens : tokens) };
}
