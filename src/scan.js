'use strict';

/**
 * Filesystem scanner: walks library folders, pairs sidecar subtitle files with
 * videos, reads embedded subtitle tracks with ffprobe, and reports coverage
 * against the required languages for each item.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveLangList, resolveKnownLang, displayName } = require('./languages');
const { probeVideos, hasFfprobe } = require('./probe');

const DEFAULTS = {
  requiredLanguages: ['eng'],
  optionalLanguages: [],
  mediaExtensions: ['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.webm', '.ts', '.wmv', '.flv', '.ogv', '.mpg', '.mpeg'],
  subtitleExtensions: ['.srt', '.vtt', '.ass', '.ssa', '.sub'],
  ignoreDirs: ['.git', '@eaDir', '#recycle', '.streams', '.thumbnails', '.translate', 'Extras', 'extras', 'samples', 'node_modules', 'data', 'reports'],
  ignoreFileNames: [],
  maxDepth: 12,
  probeEmbedded: true,
  ffprobeBin: 'ffprobe',
  probeConcurrency: 8,
  probeTimeoutMs: 30000,
  probeCache: 'data/probe-cache.json',
  database: 'data/subtitles.db',
  keepScans: 30,
  reportsDir: 'reports',
  server: { host: '127.0.0.1', port: 4311 },
  schedule: { enabled: false, intervalHours: 12 },
};

const DOUBLE_EPISODE_PATTERNS = [
  // Double-episode files. The second episode number MUST be preceded by an "E",
  // so an episode title like "3:10 to Crazytown" (a bare number after a dash)
  // does not match. Covers "S06E01-E02", "S07E12-E13" (dash), "S01E01 to E02",
  // and "S06E21E22" (adjacent, no separator).
  /\bs[\s._-]*(\d{1,2})[\s._-]*e[\s._-]*(\d{1,3})\s*(?:-|\u2013)\s*e[\s._-]*(\d{1,3})\b/i,
  /\bs[\s._-]*(\d{1,2})[\s._-]*e[\s._-]*(\d{1,3})\s+to\s+e?[\s._-]*(\d{1,3})\b/i,
  /\bs[\s._-]*(\d{1,2})e[\s._-]*(\d{1,3})e[\s._-]*(\d{1,3})\b/i,
];
const EPISODE_PATTERNS = [
  ...DOUBLE_EPISODE_PATTERNS,
  /(?:s|season|temporada|staffel|serie)[\s._-]*(\d{1,2})[\s._-]*(?:e|ep|episodio|episode|epi|capitulo|cap|chapter)[\s._-]*(\d{1,3})/i,
  /\bs[\s._-]*(\d{1,2})[\s._-]+e[\s._-]*(\d{1,3})/i,
  /\b(\d{1,2})[\s._-]?x[\s._-]?(\d{2,3})\b/i,
];

// Bare-number pattern for files inside Season folders: "Show.Name.032" -> episode 32
const BARE_NUMBER_RE = /(?:^|[\s._-])(\d{2,3})(?:[\s._-]|$)/;

const SEASON_DIR_RE = /^(season|temporada|staffel)[\s._-]*\d+/i;
// Season dir with trailing noise: "S01.BluRay", "S05 AMZN", "Season 2 DVDRip"
const SEASON_DIR_NOISE_RE = /^(?:.*[\s._-])?(?:season|temporada|staffel)[\s._-]*\d+(?:[\s._-].*)?$|(?:.*[\s._-])?s[\s._-]*\d{1,2}(?:[\s._-].*)?$/i;

const TITLE_NOISE = new Set([
  '1080p', '720p', '480p', '2160p', '4k', 'uhd', 'hd', 'sd', 'x264', 'x265', 'h264', 'h265', 'hevc', 'avc',
  'bluray', 'blu-ray', 'bdrip', 'brrip', 'webdl', 'web-dl', 'webrip', 'web', 'hdtv', 'dvdrip', 'dvdscr',
  'remux', 'proper', 'repack', 'repackaged', 're-encode', 'extended', 'imax', 'theatrical', 'unrated',
  'atmos', 'truehd', 'dolby', 'ddp5', 'dd5', 'dts', 'dtshd', 'ac3', 'aac', 'aac5', 'flac', 'multi', 'dual',
  'subs', 'subtitles', 'subtitle', 'sub', 'subs-eng', 'forced', 'internal', 'hardcoded', 'burned',
  '50fps', '60fps', '23.976fps', 'hdr', 'hdr10', 'hdr10plus', '10bit', '8bit', '10-bit', 'complete',
]);

const QUALITY_TOKEN_RE = /(1080p|720p|480p|2160p|\b4k\b|uhd|bluray|blu-?ray|bd-?rip|br-?rip|web-?dl|webrip|hdtv|dvd-?rip|x26[45]|h26[45]|hevc|remux|proper|repack|hdr10\+?|\batmos\b|truehd|dtshd|\bac3\b|\baac\d?\b|\bflac\b|multi-?subs|dual-?subs|disc\d+)/;

const SUB_JUNK = new Set([
  'forced', 'internal', 'external', 'default', 'sdh', 'cc', 'closed', 'captions', 'burned', 'burnedsubs',
  'hardcoded', 'embed', 'embedded', 'original', 'full', 'complete', 'subs', 'subtitles', 'subtitle', 'dub',
  'dubbed', 'clean', 'normal', 'proper', 'repack', 'repackproper', 'real', 'remux', 'remastered',
]);

function loadConfig(configPath) {
  const abs = path.resolve(configPath || process.env.SUBTITLES_CONFIG || 'config.json');
  if (!fs.existsSync(abs)) throw new Error(`Config file not found: ${abs}`);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const root = path.dirname(abs);
  const cfg = { ...DEFAULTS, ...raw, root, configPath: abs };

  cfg.mediaExtensions = cfg.mediaExtensions.map((e) => e.toLowerCase());
  cfg.subtitleExtensions = cfg.subtitleExtensions.map((e) => e.toLowerCase());
  cfg.ignoreDirs = cfg.ignoreDirs.map((d) => d.toLowerCase());
  cfg.probeCache = (typeof cfg.probeCache === 'string' && cfg.probeCache)
    ? path.resolve(root, cfg.probeCache)
    : null;
  cfg.database = cfg.database ? path.resolve(root, cfg.database) : null;
  cfg.reportsDir = path.resolve(root, cfg.reportsDir);
  cfg.server = { ...DEFAULTS.server, ...(raw.server || {}) };
  const sched = { ...DEFAULTS.schedule, ...(raw.schedule || {}) };
  const h = Number(sched.intervalHours);
  sched.intervalHours = Number.isFinite(h) && h >= 1 && h <= 720 ? h : DEFAULTS.schedule.intervalHours;
  sched.enabled = sched.enabled === true;
  cfg.schedule = sched;

  const defaultRequired = resolveLangList(raw.requiredLanguages || DEFAULTS.requiredLanguages);
  const defaultOptional = resolveLangList(raw.optionalLanguages);

  cfg.libraries = (raw.libraries || []).map((lib) => normalizeLibrary(lib, root, defaultRequired, defaultOptional));

  return cfg;
}

function normalizeLibrary(lib, root, defaultRequired, defaultOptional) {
  const required = resolveLangList(lib.requiredLanguages ?? defaultRequired);
  const optional = resolveLangList(lib.optionalLanguages ?? defaultOptional);
  const overrides = (lib.overrides || []).map((o) => ({
    match: String(o.match || ''),
    requiredLanguages: resolveLangList(o.requiredLanguages ?? required),
    optionalLanguages: resolveLangList(o.optionalLanguages ?? optional),
  }));
  return {
    name: lib.name || path.basename(String(lib.path || 'library')),
    type: lib.type === 'show' || lib.type === 'tv' ? 'show' : lib.type === 'music' ? 'music' : 'movie',
    path: path.resolve(root, String(lib.path || '.')),
    requiredLanguages: required,
    optionalLanguages: optional,
    overrides,
    probeEmbedded: lib.probeEmbedded === false ? false : (lib.probeEmbedded === true ? true : undefined),
  };
}

/**
 * Attach a folder to a loaded config without editing config.json.
 * @param {object} cfg  from loadConfig
 * @param {object} spec { path, name, type, languages, optional, overrides }
 */
function addLibrary(cfg, spec) {
  if (!spec || !spec.path) throw new Error('A folder path is required');
  const abs = path.resolve(cfg.root, String(spec.path));
  if (!fs.existsSync(abs)) throw new Error(`Folder does not exist: ${abs}`);
  if (!fs.statSync(abs).isDirectory()) throw new Error(`Not a folder: ${abs}`);
  const lib = normalizeLibrary(
    {
      path: abs,
      name: spec.name,
      type: spec.type,
      requiredLanguages: spec.languages ?? spec.requiredLanguages,
      optionalLanguages: spec.optional ?? spec.optionalLanguages,
      overrides: spec.overrides,
      probeEmbedded: spec.probeEmbedded,
    },
    cfg.root,
    resolveLangList(cfg.requiredLanguages),
    resolveLangList(cfg.optionalLanguages),
  );
  const existing = cfg.libraries.findIndex((l) => l.path === lib.path);
  if (existing >= 0) cfg.libraries[existing] = lib;
  else cfg.libraries.push(lib);
  return lib;
}

/** Write the current config (including libraries) back to disk.
 *  Unknown keys present in the on-disk file (arr, bazarr URLs, mediaExtensions, …) are
 *  preserved: we merge the managed keys over the current file instead of rebuilding
 *  from a whitelist, which used to silently delete the whole arr block. */
function saveConfig(cfg) {
  // Keep paths inside the project relative (portable), leave outside paths absolute.
  const smartRel = (abs) => {
    const rel = path.relative(cfg.root, abs);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : abs;
  };
  let base = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(cfg.configPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed;
  } catch {
    /* missing or corrupt config on disk: fall back to managed keys only */
  }
  const managed = {
    requiredLanguages: resolveLangList(cfg.requiredLanguages),
    optionalLanguages: resolveLangList(cfg.optionalLanguages),
    libraries: cfg.libraries.map((l) => ({
      name: l.name,
      type: l.type,
      path: smartRel(l.path),
      requiredLanguages: l.requiredLanguages,
      optionalLanguages: l.optionalLanguages,
      ...(l.probeEmbedded === false ? { probeEmbedded: false } : {}),
      ...(l.overrides.length ? { overrides: l.overrides } : {}),
    })),
    ignoreDirs: cfg.ignoreDirs,
    maxDepth: cfg.maxDepth,
    probeEmbedded: cfg.probeEmbedded,
    ffprobeBin: cfg.ffprobeBin,
    probeConcurrency: cfg.probeConcurrency,
    probeCache: cfg.probeCache === null ? null : smartRel(cfg.probeCache),
    database: cfg.database ? smartRel(cfg.database) : null,
    keepScans: cfg.keepScans,
    reportsDir: smartRel(cfg.reportsDir),
    server: cfg.server,
    schedule: cfg.schedule,
  };
  const raw = { ...base, ...managed };
  fs.writeFileSync(cfg.configPath, JSON.stringify(raw, null, 2) + '\n');
  return cfg.configPath;
}

function extOf(name) {
  return path.extname(name).toLowerCase();
}

function walkLibrary(lib, cfg, warnings) {
  const files = [];
  const stack = [[lib.path, 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      warnings.push(`Could not read ${dir}: ${err.message}`);
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (cfg.ignoreDirs.includes(entry.name.toLowerCase())) continue;
        if (depth + 1 > cfg.maxDepth) {
          warnings.push(`Max depth reached at ${full}`);
          continue;
        }
        stack.push([full, depth + 1]);
      } else if (entry.isFile()) {
        if (cfg.ignoreFileNames.includes(entry.name.toLowerCase())) continue;
        const ext = extOf(entry.name);
        if (cfg.mediaExtensions.includes(ext) || cfg.subtitleExtensions.includes(ext)) {
          let stat = null;
          try {
            stat = fs.statSync(full);
          } catch { /* ignore unreadable file */ }
          if (stat) files.push({ full, dir, name: entry.name, ext, size: stat.size, mtimeMs: stat.mtimeMs });
        }
      }
    }
  }
  return files;
}

function episodeOf(name, parentDir = '') {
  // First try standard SxxEyy patterns
  for (const re of EPISODE_PATTERNS) {
    const m = name.match(re);
    if (m) return { season: Number(m[1]), episode: Number(m[2]), raw: m[0] };
  }
  
  // If inside a Season directory, try bare-number pattern
  if (parentDir && (SEASON_DIR_RE.test(parentDir) || SEASON_DIR_NOISE_RE.test(parentDir))) {
    const m = name.match(BARE_NUMBER_RE);
    if (m) {
      // Extract season from directory name
      const seasonMatch = parentDir.match(/(\d+)/);
      if (seasonMatch) {
        return { season: Number(seasonMatch[1]), episode: Number(m[1]), raw: m[1] };
      }
    }
  }
  
  return null;
}

/** Like episodeOf but returns every episode a file covers (double episodes -> [ep1, ep2]). */
function episodesOf(name, parentDir = '') {
  for (const re of DOUBLE_EPISODE_PATTERNS) {
    const m = name.match(re);
    if (m) {
      const season = Number(m[1]);
      let a = Number(m[2]), b = Number(m[3]);
      if (a > b) [a, b] = [b, a];
      if (b - a + 1 > 30) return [{ season, episode: a, raw: m[0] }]; // implausible range -> first ep only
      const out = [];
      for (let n = a; n <= b; n++) out.push({ season, episode: n, raw: m[0] });
      return out;
    }
  }
  const ep = episodeOf(name, parentDir);
  return ep ? [ep] : [];
}

function yearOf(name) {
  const matches = name.match(/\b(19\d{2}|20\d{2})\b/g);
  if (!matches) return null;
  for (const m of matches) {
    const n = Number(m);
    if (n >= 1900 && n <= new Date().getFullYear() + 1) return n;
  }
  return null;
}

function cleanTitle(nameNoExt) {
  let s = nameNoExt.replace(/_/g, ' ').replace(/\./g, ' ');
  for (const re of EPISODE_PATTERNS) s = s.replace(new RegExp(re.source, 'gi'), ' ');
  s = s.replace(/\(\s*(\d{4})\s*\)/g, ' $1 ');
  const tokens = s.split(/\s+/).filter(Boolean);
  const kept = [];
  for (const t of tokens) {
    const low = t.toLowerCase();
    if (TITLE_NOISE.has(low)) continue;
    if (/^\d{3,4}p$/i.test(t)) continue;
    if (QUALITY_TOKEN_RE.test(low)) continue;
    if (/^\d+x\d{3,4}$/.test(t)) continue;
    kept.push(t);
  }
  let out = kept.join(' ').replace(/\s+/g, ' ').trim();
  out = out.replace(/[\s\-–—:]+$/, '').trim();
  return out || nameNoExt;
}

/** Directory name that looks like a season folder, optionally prefixed with the show name. */
const SEASON_SUFFIX_DIR_RE = /^(?:.*[\s._-])?(?:season|temporada|staffel)[\s._-]*\d+(?:[\s._-].*)?$|(?:.*[\s._-])?s[\s._-]*\d{1,2}(?:[\s._-].*)?$/i;

/** Extras-style folders nested inside a show folder — never show names on their own. */
const EXTRA_DIR_RE = /^(?:specials?|featurettes?|extras?|bonus(?:[\s._-]?features?)?|behind[\s._-]the[\s._-]scenes|bts|shorts?|clips?|trailers?|making[\s._-]of|interviews?)$/i;

function deriveShow(lib, relPath, ep) {
  const parts = relPath.split(path.sep).slice(0, -1);
  // Walk up from the video's parent. A season-ish directory ("Season 1", "S01.BluRay",
  // "Archer Season 1") means the show name is the directory ABOVE it.
  for (let i = parts.length - 1; i >= 0; i--) {
    if (SEASON_DIR_RE.test(parts[i]) || SEASON_DIR_NOISE_RE.test(parts[i]) || SEASON_SUFFIX_DIR_RE.test(parts[i])) {
      if (i > 0) {
        // Show name is the parent directory, stripped of any trailing season info.
        let cleanShow = parts[i - 1];
        cleanShow = cleanShow.replace(/\s+Season\s+\d+(-\d+)?\s*$/i, '');
        cleanShow = cleanShow.replace(/\s+S\d+(?:-\d+)?\s*$/i, '');
        return cleanTitle(cleanShow);
      }
      // Season-ish dir at the TOP of the library: if it carries a show name
      // ("Parks and Recreation (2009) Season 1-7"), use that instead of the parent.
      const m = parts[0].match(/^(.*?)[\s._-]*(?:season|temporada|staffel)\b/i);
      if (m && m[1].trim()) return cleanTitle(m[1].trim());
      // Otherwise (e.g. bare "Season 1") fall through to parent naming.
    }
  }
  if (parts.length) {
    // Walk past extras/specials folders so they don't become show names
    // ("Mickey Mouse Funhouse/Specials/..." -> "Mickey Mouse Funhouse").
    let j = parts.length - 1;
    while (j > 0 && EXTRA_DIR_RE.test(parts[j])) j--;
    return cleanTitle(parts[j]);
  }
  return ep ? lib.name : null;
}

function compactKey(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function parseSubtitleName(name) {
  const noExt = name.replace(/\.[a-z0-9]+$/i, '');
  const tokens = noExt.split(/[.\s_]+/).filter(Boolean);
  const langs = [];
  let consumed = 0;
  for (let i = tokens.length - 1; i >= 0 && tokens.length - consumed > 1; i--) {
    const raw = tokens[i].toLowerCase();
    const code = resolveKnownLang(raw);
    if (code) { langs.unshift(code); consumed++; continue; }
    if (SUB_JUNK.has(raw) || raw.startsWith('web') || raw === '1080p' || raw === '720p' || raw === '2160p' || /^(x264|x265|h264|h265|bluray|hddvd|webrip|hdr|dv|dolby|atmos|ddp|ddp5|aac|mp3|flac|opus|dts|truehd|10bit|8bit)$/i.test(raw)) { consumed++; continue; }
    break;
  }
  const keptTokens = tokens.slice(0, tokens.length - consumed);
  const ep = episodeOf(noExt);
  
  return {
    langs,
    epKey: ep ? `s${String(ep.season).padStart(2, '0')}e${String(ep.episode).padStart(3, '0')}` : null,
    keys: [compactKey(keptTokens.join('')), compactKey(noExt)].filter((k, i, a) => k && a.indexOf(k) === i),
    compact: compactKey(keptTokens.join('')),
  };
}

function sidecarMatches(video, subEntries, singleVideoInDir) {
  const vCompact = compactKey(video.name.replace(/\.[a-z0-9]+$/i, ''));
  const ep = video.ep;
  const matches = [];
  const seen = new Set();

  const add = (entry) => {
    if (!seen.has(entry.file)) { seen.add(entry.file); matches.push(entry); }
  };

  for (const sub of subEntries) {
    if (sub.keys.some((k) => k === vCompact)) add(sub);
  }
  if (!matches.length) {
    for (const sub of subEntries) {
      for (const k of sub.keys) {
        if (k.length >= 6 && vCompact.length >= 6 && (k.startsWith(vCompact) || vCompact.startsWith(k))) {
          add(sub);
          break;
        }
      }
    }
  }
  if (!matches.length && ep) {
    const key = `s${String(ep.season).padStart(2, '0')}e${String(ep.episode).padStart(3, '0')}`;
    for (const sub of subEntries) if (sub.epKey === key) add(sub);
  }
  if (!matches.length && ep && ep.episodes) {
    // Double/multi-episode video: accept a sidecar tagged with ANY of its episodes.
    for (const e of ep.episodes) {
      const key = `s${String(e.season).padStart(2, '0')}e${String(e.episode).padStart(3, '0')}`;
      for (const sub of subEntries) if (sub.epKey === key) add(sub);
    }
  }
  // One video in the folder: Plex-style folder sidecars, regardless of file name.
  if (!matches.length && singleVideoInDir) {
    for (const sub of subEntries) add(sub);
  }
  return matches;
}

function resolveRules(lib, title, show, relPath) {
  let required = lib.requiredLanguages;
  let optional = lib.optionalLanguages;
  for (const o of lib.overrides) {
    const needle = o.match.toLowerCase();
    if (!needle) continue;
    if ((title && title.toLowerCase().includes(needle))
      || (show && show.toLowerCase().includes(needle))
      || relPath.toLowerCase().includes(needle)) {
      required = o.requiredLanguages;
      optional = o.optionalLanguages;
      break;
    }
  }
  return { required, optional };
}


function itemId(fullPath) {
  return crypto.createHash('sha1').update(fullPath).digest('hex').slice(0, 16);
}

async function scanAll(cfg, opts = {}) {
  const warnings = [];
  const items = [];
  const libraries = [];
  const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  
  // Use provided libraries or all from config
  const libsToScan = opts.libraries || cfg.libraries;

  if (cfg.probeEmbedded && !hasFfprobe(cfg.ffprobeBin)) {
    warnings.push('ffprobe not found: embedded subtitle tracks are not detected. Install ffmpeg or set probeEmbedded:false.');
  }

  for (const lib of libsToScan) {
    if (lib.type === 'music') continue; // music is Lidarr-driven; no subtitle scan
    if (!fs.existsSync(lib.path)) {
      warnings.push(`Library path does not exist: ${lib.name} -> ${lib.path}`);
      continue;
    }
    progress({ phase: 'walk', library: lib.name, message: `Walking ${lib.path} …` });
    const files = walkLibrary(lib, cfg, warnings);
    const byDir = new Map();
    for (const f of files) {
      if (!byDir.has(f.dir)) byDir.set(f.dir, { videos: [], subs: [] });
      const bucket = byDir.get(f.dir);
      if (cfg.mediaExtensions.includes(f.ext)) bucket.videos.push(f);
      else bucket.subs.push(f);
    }

    const videoFiles = [...byDir.values()].flatMap((b) => b.videos);
    const subFiles = [...byDir.values()].flatMap((b) => b.subs);
    progress({
      phase: 'walk', library: lib.name,
      message: `${lib.name}: ${videoFiles.length} video(s), ${subFiles.length} subtitle file(s) found`,
    });
    const statLookup = new Map(videoFiles.map((v) => [v.full, v]));
    const matchedSubs = new Set();

    // Pass 1: pair sidecar subtitles with videos and work out each item's rules.
    const plan = [];
    for (const [dir, bucket] of byDir) {
      if (!bucket.videos.length) continue;
      const subEntries = bucket.subs.map((s) => ({
        file: s.full,
        name: s.name,
        ...parseSubtitleName(s.name),
      }));
      for (const video of bucket.videos) {
        const relPath = path.relative(lib.path, video.full);
        const nameNoExt = video.name.replace(/\.[a-z0-9]+$/i, '');
        const parentDir = path.basename(path.dirname(video.full));
        const epList = episodesOf(nameNoExt, parentDir);
        const ep = epList[0] || null;
        if (ep) ep.episodes = epList;
        const year = yearOf(nameNoExt);
        const show = lib.type === 'show' ? deriveShow(lib, relPath, ep) : null;
        const title = cleanTitle(nameNoExt);
        const sidecars = sidecarMatches(video, subEntries, bucket.videos.length === 1);
        for (const sc of sidecars) matchedSubs.add(sc.file);
        const { required, optional } = resolveRules(lib, title, show, relPath);
        plan.push({ video, relPath, ep, year, show, title, sidecars, required, optional });
      }
    }

    // Pass 2: run ffprobe only on files whose sidecars do not already cover every required language.
    const probeThisLib = lib.probeEmbedded === undefined ? cfg.probeEmbedded : lib.probeEmbedded;
    const needProbe = probeThisLib
      ? plan.filter((p) => {
          const have = new Set(p.sidecars.flatMap((s) => s.langs));
          return p.required.some((c) => !have.has(c));
        }).map((p) => p.video.full)
      : [];
    progress({
      phase: 'probe', library: lib.name,
      message: probeThisLib
        ? `${lib.name}: ffprobe needed for ${needProbe.length}/${videoFiles.length} video(s) (the rest are already covered by subtitle files)`
        : `${lib.name}: ffprobe disabled for this library (subtitle files only)`,
    });
    let probed = 0;
    const probe = await probeVideos(needProbe, cfg, (f) => statLookup.get(f), () => {
      probed++;
      if (probed % 250 === 0) {
        progress({ phase: 'probe', library: lib.name, message: `${lib.name}: ffprobe read ${probed}/${needProbe.length} video(s)`, done: probed, total: needProbe.length });
      }
    });
    progress({ phase: 'probe', library: lib.name, message: `${lib.name}: ffprobe read ${probed} new video(s)`, done: needProbe.length, total: needProbe.length });

    let total = 0, ok = 0, partial = 0, missing = 0;
    const langTally = new Map();

    // Pass 3: build the item records. One item per episode a file covers
    // (double-episode files like S07E12-E13 produce two records).
    for (const entry of plan) {
      const { video, relPath, ep, year, show, title, sidecars, required, optional } = entry;
      const epList = ep && ep.episodes && ep.episodes.length ? ep.episodes : [ep];
      for (const [epIdx, epOrNull] of epList.entries()) {

      const subtitles = [];
      for (const sc of sidecars) {
        if (!sc.langs.length) {
          subtitles.push({ code: null, rawLang: null, source: 'sidecar', file: path.basename(sc.file), untagged: true });
        } else {
          for (const code of sc.langs) {
            subtitles.push({ code, rawLang: code, source: 'sidecar', file: path.basename(sc.file), untagged: false });
          }
        }
      }
      const probedInfo = probe.results.get(video.full) || { tracks: [], error: null };
      if (probedInfo.error) warnings.push(`ffprobe: ${video.full} -> ${probedInfo.error}`);
      for (const track of probedInfo.tracks) {
        subtitles.push({
          code: track.code, rawLang: track.rawLang, source: 'embedded',
          codec: track.codec, default: track.default, forced: track.forced,
          title: track.title, untagged: !track.code,
        });
      }

      const presentCodes = new Set(subtitles.map((s) => s.code).filter(Boolean));
      const missingLangs = required.filter((c) => !presentCodes.has(c));
      const optionalMissing = optional.filter((c) => !presentCodes.has(c));
      const optionalPresent = optional.filter((c) => presentCodes.has(c));
      const status = missingLangs.length === 0 ? 'ok' : (subtitles.length ? 'partial' : 'missing');

      total++;
      if (status === 'ok') ok++;
      else if (status === 'partial') partial++;
      else missing++;
      for (const code of required) {
        const t = langTally.get(code) || { present: 0, missing: 0 };
        if (presentCodes.has(code)) t.present++; else t.missing++;
        langTally.set(code, t);
      }

      const itemIdBase = itemId(video.full);
      const id = epOrNull && epList.length > 1 ? `${itemIdBase}-${epOrNull.episode}` : itemIdBase;
      const epTitle = show && epOrNull ? `${show} S${String(epOrNull.season).padStart(2, '0')}E${String(epOrNull.episode).padStart(2, '0')}` : title;
      items.push({
          id,
          library: lib.name,
          libraryType: lib.type,
          type: epOrNull ? 'episode' : 'movie',
          show,
          title: epTitle,
          displayTitle: epTitle,
          year,
          season: epOrNull ? epOrNull.season : null,
          episode: epOrNull ? epOrNull.episode : null,
          path: video.full,
          relPath,
          filename: video.name,
          size: video.size,
          modified: new Date(video.mtimeMs).toISOString(),
          requiredLanguages: required,
          optionalLanguages: optional,
          presentLanguages: [...presentCodes].sort(),
          missingLanguages: missingLangs,
          optionalMissingLanguages: optionalMissing,
          optionalPresentLanguages: optionalPresent,
          subtitles,
          hasSubtitles: subtitles.length > 0,
          hasUntaggedSubtitles: subtitles.some((s) => s.untagged),
          status,
        });
      }
    }

    const orphanSubs = [...byDir.values()].flatMap((b) => b.subs)
      .filter((s) => !matchedSubs.has(s.full))
      .map((s) => path.relative(lib.path, s.full));
    if (orphanSubs.length) {
      warnings.push(`${lib.name}: ${orphanSubs.length} subtitle file(s) did not match any video in their folder (first 5): ${orphanSubs.slice(0, 5).join(', ')}`);
    }

    libraries.push({
      name: lib.name,
      type: lib.type,
      path: lib.path,
      requiredLanguages: lib.requiredLanguages,
      total, ok, partial, missing,
      coveragePct: total ? Math.round((ok / total) * 1000) / 10 : 0,
      byLanguage: Object.fromEntries([...langTally.entries()].map(([code, t]) => [code, { ...t, name: displayName(code) }])),
    });
    
    // Report live coverage after each library
    const runningTotal = items.length;
    const runningOk = items.filter(i => i.status === 'ok').length;
    const runningPartial = items.filter(i => i.status === 'partial').length;
    const runningMissing = items.filter(i => i.status === 'missing').length;
    progress({
      phase: 'coverage',
      library: lib.name,
      message: `${lib.name} complete: ${runningOk}/${runningTotal} covered (${Math.round((runningOk / runningTotal) * 1000) / 10}%)`,
      coveragePct: runningTotal ? Math.round((runningOk / runningTotal) * 1000) / 10 : 0,
      ok: runningOk,
      partial: runningPartial,
      missing: runningMissing,
      total: runningTotal,
    });
  }

  const statusWeight = { missing: 0, partial: 1, ok: 2 };
  items.sort((a, b) =>
    (statusWeight[a.status] - statusWeight[b.status])
    || a.library.localeCompare(b.library)
    || String(a.show || '').localeCompare(String(b.show || ''))
    || (a.season || 0) - (b.season || 0)
    || (a.episode || 0) - (b.episode || 0)
    || a.title.localeCompare(b.title));

  const result = {
    generatedAt: new Date().toISOString(),
    configPath: cfg.configPath,
    libraries,
    items,
    warnings,
    summary: summarize({ libraries, items }),
  };
  return result;
}

function summarize({ libraries, items }) {
  const langTotals = new Map();
  let ok = 0, partial = 0, missing = 0;
  for (const item of items) {
    if (item.status === 'ok') ok++;
    else if (item.status === 'partial') partial++;
    else missing++;
    for (const code of item.requiredLanguages) {
      const t = langTotals.get(code) || { name: displayName(code), present: 0, missing: 0 };
      if (item.presentLanguages.includes(code)) t.present++; else t.missing++;
      langTotals.set(code, t);
    }
  }
  const total = items.length;
  return {
    total, ok, partial, missing,
    coveragePct: total ? Math.round((ok / total) * 1000) / 10 : 0,
    languages: Object.fromEntries([...langTotals.entries()].sort((a, b) => b[1].missing - a[1].missing)),
    libraries,
  };
}

module.exports = { loadConfig, scanAll, summarize, displayName, addLibrary, saveConfig, DEFAULTS };
