'use strict';

const fs = require('fs');

/**
 * *arr stack integration (Sonarr / Radarr / Lidarr + SABnzbd).
 *
 * Config shape (lives in config.json under "arr"):
 *   "arr": {
 *     "enabled": true,
 *     "sonarr": { "url": "http://10.10.1.165:8083" },
 *     "radarr": { "url": "http://10.10.1.165:8082" },
 *     "sabnzbd": { "url": "http://10.10.1.165:8084" },
 *     "lidarr": { "url": "http://10.10.1.165:8686" }
 *   }
 *
 * API keys are NEVER stored here — they are read from the environment
 * (ARR_SONARR_KEY, ARR_RADARR_KEY, ARR_SABNZBD_KEY, ARR_LIDARR_KEY, the profile .env).
 */

const DEFAULTS = { sonarr: 'http://10.10.1.165:8083', radarr: 'http://10.10.1.165:8082', sabnzbd: 'http://10.10.1.165:8084', lidarr: 'http://10.10.1.165:8686' };

// *arr root path -> which app owns it. Order matters: most specific first.
const DEFAULT_MAPPINGS = [
  { root: '/mnt/movies', app: 'radarr' },
  { root: '/mnt/tv', app: 'sonarr' },
];

function arrCfg(cfg) {
  const a = (cfg && cfg.arr) || {};
  const enabled = a.enabled !== false;
  const urls = {
    sonarr: (a.sonarr && a.sonarr.url) || DEFAULTS.sonarr,
    radarr: (a.radarr && a.radarr.url) || DEFAULTS.radarr,
    sabnzbd: (a.sabnzbd && a.sabnzbd.url) || DEFAULTS.sabnzbd,
    lidarr: (a.lidarr && a.lidarr.url) || DEFAULTS.lidarr,
  };
  const rootMappings = Array.isArray(a.rootMappings) && a.rootMappings.length ? a.rootMappings : DEFAULT_MAPPINGS;
  const downloadRemap = (a.downloadRemap && a.downloadRemap.from && a.downloadRemap.to) ? a.downloadRemap : null;
  const musicRemap = (a.musicRemap && a.musicRemap.from && a.musicRemap.to) ? a.musicRemap : null;
  return { enabled, urls, rootMappings, downloadRemap, musicRemap };
}

function keyFor(app) {
  const name = { sonarr: 'ARR_SONARR_KEY', radarr: 'ARR_RADARR_KEY', sabnzbd: 'ARR_SABNZBD_KEY', lidarr: 'ARR_LIDARR_KEY' }[app];
  return process.env[name] || '';
}

let arrUrls = { ...DEFAULTS };
let rootMappings = DEFAULT_MAPPINGS;

function init(cfg) {
  const c = arrCfg(cfg);
  arrUrls = c.urls;
  rootMappings = c.rootMappings;
  return c;
}

async function arrFetch(app, path, opts = {}) {
  const key = keyFor(app);
  const url = `${arrUrls[app]}${path}`;
  const headers = { ...(opts.headers || {}) };
  const method = opts.method || 'GET';
  if (app === 'sabnzbd') {
    const sep = path.includes('?') ? '&' : '?';
    const full = url + sep + 'output=json&apikey=' + encodeURIComponent(key);
    return fetch(full, { method, headers, body: opts.body });
  }
  headers['X-Api-Key'] = key;
  if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  return fetch(url, { method, headers, body: opts.body });
}

/** Map a library item's on-disk path to the *arr app that owns it. */
function ownerApp(cfg, item) {
  let best = null;
  for (const m of rootMappings) {
    if (!m || !m.root) continue;
    if (item.path && item.path.startsWith(m.root)) {
      if (!best || m.root.length > best.root.length) best = m;
    }
  }
  return best ? best.app : null;
}

async function systemStatus(app) {
  try {
    const ep = app === 'sabnzbd' ? '/api?mode=version' : app === 'lidarr' ? '/api/v1/system/status' : '/api/v3/system/status';
    const res = await arrFetch(app, ep);
    return { app, ok: res.ok, status: res.status };
  } catch (err) {
    return { app, ok: false, error: err.message };
  }
}

async function queue(app) {
  const p = app === 'sabnzbd' ? '/api?mode=queue' : app === 'lidarr' ? '/api/v1/queue?pageSize=50' : '/api/v3/queue?pageSize=50';
  const res = await arrFetch(app, p);
  if (!res.ok) throw new Error(`${app} queue returned ${res.status}`);
  return res.json();
}

async function lookup(app, term) {
  const ep = app === 'sonarr' ? '/api/v3/series/lookup' : app === 'lidarr' ? '/api/v1/artist/lookup' : '/api/v3/movie/lookup';
  const res = await arrFetch(app, `${ep}?term=${encodeURIComponent(term)}`);
  if (!res.ok) throw new Error(`${app} lookup returned ${res.status}`);
  return res.json();
}

/**
 * Match a library item against Sonarr/Radarr via title/year lookup.
 * Returns { matched, app?, record?, reason? }.
 */
async function findArrRecord(cfg, item) {
  const app = ownerApp(cfg, item);
  if (!app) return { matched: false, reason: `No *arr root mapping covers ${item.path}` };
  const title = item.show || item.title || '';
  const year = item.year || null;
  try {
    const results = await lookup(app, title);
    const list = Array.isArray(results) ? results : (results && results.records) || [];
    if (!list.length) return { matched: false, reason: `No ${app} record found for "${title}"` };
    let pick = list[0];
    if (year) {
      const exact = list.find((r) => String(r.year) === String(year));
      if (exact) pick = exact;
    }
    return { matched: true, app, record: { id: pick.id, title: pick.title, year: pick.year || null, tmdbId: pick.tmdbId || null, path: pick.path || null } };
  } catch (err) {
    return { matched: false, reason: `${app} lookup failed: ${err.message}` };
  }
}

/** All series in Sonarr, including per-series episodeFile counts. */
async function sonarrSeries() {
  const res = await arrFetch('sonarr', '/api/v3/series');
  if (!res.ok) throw new Error(`sonarr series returned ${res.status}`);
  const list = await res.json();
  return Array.isArray(list) ? list : [];
}



/** All artists in Lidarr, with per-artist file/album stats. */
async function lidarrArtists() {
  const res = await arrFetch('lidarr', '/api/v1/artist?pageSize=500');
  if (!res.ok) throw new Error(`lidarr artist returned ${res.status}`);
  const list = await res.json();
  return Array.isArray(list) ? list : [];
}

/** All albums for one Lidarr artist, with per-album stats. */
async function lidarrAlbums(artistId) {
  const res = await arrFetch('lidarr', '/api/v1/album?artistId=' + encodeURIComponent(artistId));
  if (!res.ok) throw new Error(`lidarr album returned ${res.status}`);
  const list = await res.json();
  return Array.isArray(list) ? list : [];
}

/**
 * Lidarr sync: find albums with missing tracks (monitored artists only) and
 * fire an AlbumSearch for each. Lidarr's search only grabs releases better
 * than what already meets cutoff, so this is a safe no-op for everything
 * already good. Optional `artistId` narrows to one artist.
 */
async function lidarrSyncMissing(artistId) {
  const res = await arrFetch('lidarr', '/api/v1/album');
  if (!res.ok) throw new Error(`lidarr album list returned ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error('lidarr album list was not an array');
  const targets = list.filter((al) => {
    const st = al.statistics || {};
    if ((st.totalTrackCount ?? 0) <= (st.trackFileCount ?? 0)) return false; // complete
    const artistMonitored = al.artist ? al.artist.monitored !== false : true;
    if (!artistMonitored) return false;
    if (artistId && String(al.artistId) !== String(artistId)) return false;
    return true;
  });
  let searched = 0;
  const errors = [];
  for (const al of targets) {
    try {
      const r = await arrFetch('lidarr', '/api/v1/command', {
        method: 'POST',
        body: JSON.stringify({ name: 'AlbumSearch', albumIds: [al.id] }),
      });
      if (r.ok) searched++;
      else errors.push(`${al.artist ? al.artist.artistName : '?'} - ${al.title}: HTTP ${r.status}`);
    } catch (e) {
      errors.push(`${al.artist ? al.artist.artistName : '?'} - ${al.title}: ${e.message}`);
    }
  }
  return { targets: targets.length, searched, errors: errors.slice(0, 20) };
}

/** Lidarr root folders (the music library roots as Lidarr sees them). */
async function lidarrRootFolders() {
  const res = await arrFetch('lidarr', '/api/v1/rootfolder');
  if (!res.ok) throw new Error(`lidarr rootfolder returned ${res.status}`);
  const list = await res.json();
  return Array.isArray(list) ? list : [];
}

/**
 * Remove every record from an *arr queue (Sonarr/Radarr).
 * Sonarr v4 has no bulk-clear endpoint that works, so we delete each item
 * with DELETE /api/v3/queue/{id} (the one route that returns 200).
 * deleteFiles=true tells the app to also remove the downloaded files.
 * Returns { app, total, removed, failed, errors:[...] }.
 */
async function clearQueue(app, { deleteFiles = true } = {}) {
  const q = await queue(app);
  const records = (q && q.records) || [];
  let removed = 0;
  const errors = [];
  for (const rec of records) {
    if (!rec || rec.id === undefined || rec.id === null) continue;
    const path = deleteFiles ? `?deleteFiles=true` : '';
    const qprefix = app === 'lidarr' ? '/api/v1' : '/api/v3';
    try {
      const res = await arrFetch(app, `${qprefix}/queue/${rec.id}${path}`, { method: 'DELETE' });
      if (res.ok) removed += 1;
      else errors.push({ id: rec.id, title: rec.title, status: res.status });
    } catch (err) {
      errors.push({ id: rec.id, title: rec.title, error: err.message });
    }
  }
  return { app, total: records.length, removed, failed: errors.length, errors };
}


/**
 * Remove every slot from the SABnzbd queue.
 * SAB's delete API is mode=delete&name=<nzo_id>; delcat=1 also removes the
 * category folder (the downloaded files) when SAB owns it.
 * Returns { app, total, removed, failed, errors:[...] }.
 */
async function clearSabQueue() {
  const q = await queue('sabnzbd');
  const slots = (q && q.queue && q.queue.slots) || [];
  let removed = 0;
  const errors = [];
  for (const slot of slots) {
    const nzo = slot && (slot.nzo_id || slot.nzoId || slot.index);
    if (nzo === undefined || nzo === null || nzo === '') continue;
    try {
      const res = await arrFetch('sabnzbd', `/api?mode=delete&name=${encodeURIComponent(nzo)}&delcat=1&output=json`);
      if (res.ok) removed += 1;
      else errors.push({ nzo, filename: slot.filename, status: res.status });
    } catch (err) {
      errors.push({ nzo, filename: slot.filename, error: err.message });
    }
  }
  return { app: 'sabnzbd', total: slots.length, removed, failed: errors.length, errors };
}

/**
 * Translate an *arr container path to the host path.
 * Sonarr/Radarr report /mnt/downloads/... (their namespace); the app runs on
 * the host where that mount is /mnt/downloads-local/... . A `remap`
 * ({from,to}) from config (arr.downloadRemap) does the translation.
 */
function hostPathFor(outputPath, remap) {
  if (!outputPath) return null;
  if (remap && remap.from && outputPath.startsWith(remap.from)) {
    return remap.to + outputPath.slice(remap.from.length);
  }
  return outputPath;
}

function pathExists(hostPath) {
  try { return fs.existsSync(hostPath); } catch { return false; }
}

module.exports = { init, ownerApp, systemStatus, queue, clearQueue, clearSabQueue, hostPathFor, pathExists, lookup, findArrRecord, sonarrSeries, lidarrArtists, lidarrAlbums, lidarrSyncMissing, lidarrRootFolders, arrFetch, keyFor, arrCfg };