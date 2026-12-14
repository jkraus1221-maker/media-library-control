'use strict';

/**
 * Language alias table. Canonical keys are ISO 639-3 codes (what Plex/ffmpeg
 * usually report in the "language" tag). Aliases cover the ISO 639-1 codes and
 * plain English names people type in filenames (.en.srt) and config files.
 */
const LANGUAGES = {
  eng: ['en', 'eng', 'english', 'en-us', 'en-gb', 'eng-us', 'eng-gb', 'us english'],
  spa: ['es', 'spa', 'spanish', 'castilian', 'castellano', 'es-419', 'es-mx', 'spa-mx', 'latin spanish'],
  fre: ['fr', 'fre', 'fra', 'french'],
  ger: ['de', 'ger', 'deu', 'german'],
  ita: ['it', 'ita', 'italian'],
  por: ['pt', 'por', 'portuguese', 'pt-br', 'por-br', 'brazilian portuguese'],
  dut: ['nl', 'dut', 'nld', 'dutch'],
  pol: ['pl', 'pol', 'polish'],
  rus: ['ru', 'rus', 'russian'],
  ukr: ['uk', 'ukr', 'ukrainian'],
  tur: ['tr', 'tur', 'turkish'],
  ara: ['ar', 'ara', 'arabic'],
  heb: ['he', 'heb', 'hebrew'],
  hin: ['hi', 'hin', 'hindi'],
  tam: ['ta', 'tam', 'tamil'],
  tel: ['te', 'tel', 'telugu'],
  kan: ['kn', 'kan', 'kannada'],
  mal: ['ml', 'mal', 'malayalam'],
  ben: ['bn', 'ben', 'bengali'],
  urd: ['ur', 'urd', 'urdu'],
  jpn: ['ja', 'jpn', 'japanese'],
  kor: ['ko', 'kor', 'korean'],
  chi: ['zh', 'chi', 'zho', 'chinese', 'zh-cn', 'zh-tw', 'zh-hk', 'yue', 'cantonese'],
  vie: ['vi', 'vie', 'vietnamese'],
  tha: ['th', 'tha', 'thai'],
  ind: ['id', 'ind', 'indonesian'],
  may: ['ms', 'may', 'msa', 'malay'],
  gre: ['el', 'gre', 'ell', 'greek'],
  rum: ['ro', 'rum', 'ron', 'romanian'],
  hun: ['hu', 'hun', 'hungarian'],
  cze: ['cs', 'cze', 'ces', 'czech'],
  slk: ['sk', 'slk', 'slovak'],
  slo: ['sl', 'slv', 'slovenian'],
  hrv: ['hr', 'hrv', 'croatian'],
  srp: ['sr', 'srp', 'serbian'],
  bul: ['bg', 'bul', 'bulgarian'],
  dan: ['dk', 'dan', 'dansk', 'danish'],
  nor: ['no', 'nor', 'norsk', 'norwegian'],
  swe: ['sv', 'swe', 'swedish'],
  fin: ['fi', 'fin', 'finnish'],
  ice: ['is', 'ice', 'isl', 'icelandish', 'icelandic'],
  est: ['et', 'est', 'estonian'],
  lav: ['lv', 'lav', 'latvian'],
  lit: ['lt', 'lit', 'lithuanian'],
  cat: ['ca', 'cat', 'catalan'],
  bas: ['eu', 'baq', 'eus', 'basque'],
  glg: ['gl', 'glg', 'galician'],
  wel: ['cy', 'wel', 'cym', 'welsh'],
  per: ['fa', 'per', 'fas', 'persian', 'farsi'],
  fil: ['fil', 'tl', 'tgl', 'tagalog', 'filipino'],
  swa: ['sw', 'swa', 'swahili'],
  afr: ['af', 'afr', 'afrikaans'],
};

const DISPLAY_NAMES = {
  eng: 'English', spa: 'Spanish', fre: 'French', ger: 'German', ita: 'Italian',
  por: 'Portuguese', dut: 'Dutch', pol: 'Polish', rus: 'Russian', ukr: 'Ukrainian',
  tur: 'Turkish', ara: 'Arabic', heb: 'Hebrew', hin: 'Hindi', tam: 'Tamil',
  tel: 'Telugu', kan: 'Kannada', mal: 'Malayalam', ben: 'Bengali', urd: 'Urdu',
  jpn: 'Japanese', kor: 'Korean', chi: 'Chinese', vie: 'Vietnamese', tha: 'Thai',
  ind: 'Indonesian', may: 'Malay', gre: 'Greek', rum: 'Romanian', hun: 'Hungarian',
  cze: 'Czech', slk: 'Slovak', slo: 'Slovenian', hrv: 'Croatian', srp: 'Serbian',
  bul: 'Bulgarian', dan: 'Danish', nor: 'Norwegian', swe: 'Swedish', fin: 'Finnish',
  ice: 'Icelandic', est: 'Estonian', lav: 'Latvian', lit: 'Lithuanian', cat: 'Catalan',
  bas: 'Basque', glg: 'Galician', wel: 'Welsh', per: 'Persian', fil: 'Filipino',
  swa: 'Swahili', afr: 'Afrikaans', und: 'Unknown',
};

// alias -> canonical code
const ALIAS_TO_CODE = new Map();
for (const [code, aliases] of Object.entries(LANGUAGES)) {
  ALIAS_TO_CODE.set(code, code);
  for (const a of aliases) ALIAS_TO_CODE.set(a, code);
}

/** 'en-US', 'English', 'eng(eng)' -> canonical ISO 639-3 code, or null if unknown. */
function resolveLang(raw) {
  if (!raw) return null;
  let value = String(raw).trim().toLowerCase().replace(/[‘’']/g, "'");
  if (!value) return null;
  // Strip trailing descriptive junk: "eng (forced)" -> "eng"
  value = value.replace(/\s*\(.*?\)\s*$/, '').trim();
  if (ALIAS_TO_CODE.has(value)) return ALIAS_TO_CODE.get(value);
  // Multi-tag strings: "eng / spa" -> first resolvable one
  const parts = value.split(/[/,;+]+/).map((p) => p.trim()).filter(Boolean);
  for (const p of parts) {
    if (ALIAS_TO_CODE.has(p)) return ALIAS_TO_CODE.get(p);
    const base = p.split('-')[0];
    if (ALIAS_TO_CODE.has(base)) return ALIAS_TO_CODE.get(base);
  }
  // Regional tags like "spa-MX" already handled above; fall back to primary subtag
  const base = value.split('-')[0];
  if (ALIAS_TO_CODE.has(base)) return ALIAS_TO_CODE.get(base);
  if (/^[a-z]{2,3}$/.test(value)) return value; // unknown but plausible code, kept verbatim
  return null;
}

/**
 * Strict variant used for filename tokens: only accepts codes/names we actually
 * know. This stops a title word like "Art" or "Up" from being read as a language.
 */
function resolveKnownLang(raw) {
  if (!raw) return null;
  const value = String(raw).trim().toLowerCase();
  if (!value) return null;
  if (ALIAS_TO_CODE.has(value)) return ALIAS_TO_CODE.get(value);
  const base = value.split('-')[0];
  if (ALIAS_TO_CODE.has(base)) return ALIAS_TO_CODE.get(base);
  return null;
}

function displayName(code) {
  if (!code) return 'Unknown';
  return DISPLAY_NAMES[code] || code;
}

/** Resolve a config list of languages into canonical codes. */
function resolveLangList(list) {
  const out = [];
  for (const raw of list || []) {
    const code = resolveLang(raw);
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

module.exports = {
  LANGUAGES, ALIAS_TO_CODE, DISPLAY_NAMES,
  resolveLang, resolveKnownLang, displayName, resolveLangList,
};
