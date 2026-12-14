'use strict';

/**
 * Bazarr integration — English-only subtitle fetching.
 *
 * Config shape (lives in config.json under "arr"):
 *   "bazarr": {
 *     "url": "http://10.10.1.165:6767"
 *   }
 *
 * API key is read from the environment (ARR_BAZARR_KEY, the profile .env).
 *
 * Bazarr's own REST surface (no /v1 prefix, X-API-KEY header):
 *   GET  /api/system/status          version + connected *arr apps
 *   GET  /api/episodes/wanted        episodes missing subtitles
 *   GET  /api/movies/wanted          movies missing subtitles
 *   GET  /api/series                 series list (id, title, path)
 *   GET  /api/movies                 movie list (id, title, year, path, imdbId)
 *   PATCH /api/episodes/subtitles    {seriesid, episodeid, language, forced, hi} -> 204
 *   PATCH /api/movies/subtitles      {id, language, forced, hi}                -> 204
 */

const DEFAULT_URL = 'http://10.10.1.165:6767';

function bazarrCfg(cfg) {
  const a = (cfg && cfg.arr) || {};
  const b = a.bazarr || {};
  return {
    enabled: !!(a.enabled && b.enabled !== false),
    url: (b.url || DEFAULT_URL).replace(/\/+$/, ''),
  };
}

function bazarrKey() {
  return process.env.ARR_BAZARR_KEY || '';
}

let bazarrUrl = DEFAULT_URL;

function init(cfg) {
  const c = bazarrCfg(cfg);
  bazarrUrl = c.url;
  return c;
}

async function bazarrFetch(path, opts = {}) {
  const key = bazarrKey();
  const headers = { 'X-API-KEY': key, ...(opts.headers || {}) };
  if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${bazarrUrl}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body,
    signal: opts.signal || AbortSignal.timeout(30000),
  });
  return res;
}

async function systemStatus() {
  try {
    const res = await bazarrFetch('/api/system/status');
    if (!res.ok) return { ok: false, status: res.status };
    const j = await res.json();
    const d = j.data || {};
    return { ok: true, version: d.bazarr_version || null, sonarr: d.sonarr_version || null, radarr: d.radarr_version || null };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------- wanted lists ----------

async function wantedEpisodes() {
  const res = await bazarrFetch('/api/episodes/wanted');
  if (!res.ok) throw new Error(`episodes/wanted returned ${res.status}`);
  const j = await res.json();
  return Array.isArray(j.data) ? j.data : [];
}

async function wantedMovies() {
  const res = await bazarrFetch('/api/movies/wanted');
  if (!res.ok) throw new Error(`movies/wanted returned ${res.status}`);
  const j = await res.json();
  return Array.isArray(j.data) ? j.data : [];
}

// ---------- series / movies (for path-based matching) ----------

async function seriesList() {
  const res = await bazarrFetch('/api/series');
  if (!res.ok) throw new Error(`series returned ${res.status}`);
  const j = await res.json();
  return Array.isArray(j.data) ? j.data : [];
}

async function moviesList() {
  const res = await bazarrFetch('/api/movies');
  if (!res.ok) throw new Error(`movies returned ${res.status}`);
  const j = await res.json();
  return Array.isArray(j.data) ? j.data : [];
}

// ---------- matching library items -> Bazarr records ----------

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function yearOf(v) {
  const m = String(v || '').match(/(19|20)\d{2}/);
  return m ? m[0] : null;
}

/**
 * Clean a title for matching: remove year, separators, season/episode markers.
 * "Show (2020)" -> "show", "Show: Title" -> "show title", "S01E01" -> removed
 */
function cleanTitle(title) {
  let cleaned = String(title || '');
  // Remove year in parentheses at the end: "Show (2020)" -> "Show"
  cleaned = cleaned.replace(/\s*\(\d{4}\)\s*$/, '');
  // Replace colons and dots with spaces
  cleaned = cleaned.replace(/[.:]/g, ' ');
  // Remove season/episode markers at the end: "S01", "S01E01", "S01-S05", etc.
  cleaned = cleaned.replace(/\s*S\d+(E\d+)?(-S?\d+(E\d+)?)?\s*$/i, '');
  // Replace remaining dots with spaces
  cleaned = cleaned.replace(/\./g, ' ');
  return norm(cleaned);
}

/**
 * Levenshtein distance between two strings (for fuzzy matching).
 */
function levenshtein(a, b) {
  const matrix = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      if (b.charAt(i - 1) === a.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1
        );
      }
    }
  }
  return matrix[b.length][a.length];
}

/**
 * Fuzzy match two cleaned titles. Returns true if they're close enough.
 * Allows up to 20% character difference for longer titles, 1 char for shorter.
 */
function fuzzyMatch(clean1, clean2) {
  if (clean1 === clean2) return true;
  if (clean1.startsWith(clean2) || clean2.startsWith(clean1)) return true;
  const maxDist = Math.max(1, Math.floor(Math.min(clean1.length, clean2.length) * 0.2));
  const distance = levenshtein(clean1, clean2);
  return distance <= maxDist;
}

/**
 * Build a match index from Bazarr's wanted lists + full series/movie lists.
 * Keys:
 *   episodes: "normalized show title|Sxx|yy"  -> sonarrEpisodeId
 *   movies:   "normalized title"              -> radarrId
 */
async function buildIndex() {
  const [epWanted, mvWanted, series, movies] = await Promise.all([
    wantedEpisodes(), wantedMovies(), seriesList().catch(() => []), moviesList().catch(() => []),
  ]);

  const episodes = new Map(); // "show|Sxx|yy" -> { sonarrSeriesId, sonarrEpisodeId, seriesTitle, missing }
  for (const e of epWanted) {
    const m = String(e.episode_number || '').match(/^(\d+)x(\d+)$/i);
    if (!m) continue;
    const key = `${cleanTitle(e.seriesTitle)}|S${String(m[1]).padStart(2, '0')}|${String(m[2]).padStart(2, '0')}`;
    episodes.set(key, {
      sonarrSeriesId: e.sonarrSeriesId,
      sonarrEpisodeId: e.sonarrEpisodeId,
      seriesTitle: e.seriesTitle,
      missing: (e.missing_subtitles || []).map((s) => s.code3).filter(Boolean),
    });
  }

  const moviesById = new Map(); // normalized title -> first record
  for (const mv of movies) {
    const key = cleanTitle(mv.title);
    if (moviesById.has(key)) continue;
    moviesById.set(key, {
      radarrId: mv.radarrId,
      title: mv.title,
      year: mv.year || yearOf(mv.title) || null,
      imdbId: mv.imdbId || null,
      missing: (mv.missing_subtitles || []).map((s) => s.code3).filter(Boolean),
    });
  }

  const wantedMoviesRec = mvWanted.map((m) => ({ radarrId: m.radarrId, title: m.title, missing: (m.missing_subtitles || []).map((s) => s.code3).filter(Boolean) }));

  return { episodes, moviesById, wantedMoviesRec, epWantedCount: epWanted.length, mvWantedCount: mvWanted.length };
}

/**
 * Match one library item against a pre-built Bazarr index.
 * Returns { matched, kind?, episodeId?, seriesId?, movieId?, reason? }.
 */
function matchItem(index, item) {
  if (item.type === 'episode') {
    const key = `${cleanTitle(item.show)}|S${String(item.season).padStart(2, '0')}|${String(item.episode).padStart(2, '0')}`;
    const hit = index.episodes.get(key);
    if (hit) return { matched: true, kind: 'episode', episodeId: hit.sonarrEpisodeId, seriesId: hit.sonarrSeriesId, seriesTitle: hit.seriesTitle, reason: null };
    return { matched: false, reason: `No Bazarr wanted entry for "${item.show}" S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}` };
  }
  const t = cleanTitle(item.show || item.title);
  const y = String(item.year || yearOf(item.title) || '');
  let rec = index.moviesById.get(t);
  if (rec && y && rec.year && String(rec.year) !== y) rec = null;
  if (!rec) {
    for (const [key, r] of index.moviesById) {
      if (key === t) { rec = r; break; }
      if (fuzzyMatch(t, key)) { rec = r; break; }
    }
  }
  if (rec) return { matched: true, kind: 'movie', movieId: rec.radarrId, title: rec.title, reason: null };
  return { matched: false, reason: `No Bazarr movie record for "${item.show || item.title}"${y ? ` (${y})` : ''}` };
}

// ---------- download actions ----------

/**
 * Trigger a subtitle download. English only (code3 'eng'), non-forced, non-HI.
 * @param {object} target { kind: 'episode'|'movie', episodeId?, seriesId?, movieId? }
 */
async function download(target) {
  if (target.kind === 'episode') {
    const body = JSON.stringify({
      seriesid: target.seriesId,
      episodeid: target.episodeId,
      language: 'eng',
      forced: 'False',
      hi: 'False',
    });
    const res = await bazarrFetch('/api/episodes/subtitles', { method: 'PATCH', body });
    return { ok: res.status === 204 || res.ok, status: res.status };
  }
  const body = JSON.stringify({ radarrid: target.movieId, language: 'eng', forced: 'False', hi: 'False' });
  const res = await bazarrFetch('/api/movies/subtitles', { method: 'PATCH', body });
  return { ok: res.status === 204 || res.ok, status: res.status };
}

module.exports = { init, systemStatus, wantedEpisodes, wantedMovies, seriesList, moviesList, buildIndex, matchItem, download, norm, yearOf, bazarrFetch, bazarrKey, bazarrCfg };