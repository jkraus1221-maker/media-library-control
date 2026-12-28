'use strict';

/** Local dashboard: http://127.0.0.1:4311 — scan status, filters, coverage dashboard. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadConfig, scanAll, displayName, addLibrary, saveConfig } = require('./src/scan');
const dbStore = require('./src/db');
const arr = require('./src/arr');
const bazarr = require('./src/bazarr');
const { logError, getErrors, getErrorStats, ERROR_CODES } = require('./src/errors');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const configPath = process.env.SUBTITLES_CONFIG || path.join(__dirname, 'config.json');
let cfg;
try {
  cfg = loadConfig(configPath);
} catch (err) {
  logError('EAPP001', err.message, { configPath });
  console.error('Fatal: could not load config — exiting.');
  process.exit(1);
}
let db = null;
try {
  db = dbStore.openDb(cfg);
} catch (err) {
  logError('EDB002', err.message, { database: cfg.database });
  console.error('Warning: database failed to open — history disabled.');
}
const arrInfo = arr.init(cfg);
const bazarrInfo = bazarr.init(cfg);

let state = {
  result: null,
  scanning: false,
  lastScanAt: null,
  lastScanMs: 0,
  lastScanId: null,
  errors: [],
  progress: null,
  log: [],
  liveCoverage: null,  // Live coverage during scan
};

/* ---------- single-flight job lock (issue 6) ----------
 * A "job" is one whole pipeline: scan -> Bazarr fetch -> rescan. Only one job may
 * run at a time. The old state.scanning guard covered scans only — while a fetch
 * was in flight (the long part: thousands of Bazarr triggers) a manual scan,
 * "run now", a scheduler tick, or a library change could start a second pipeline,
 * which double-triggered Bazarr and attributed recordDownloads() to whichever
 * lastScanId won the race. Locks are acquired synchronously in every entry point
 * before any await, which is race-free in single-threaded JS. */
let activeJob = null; // { kind: string, startedAt: string }
function tryBeginJob(kind) {
  if (activeJob) return false;
  activeJob = { kind, startedAt: new Date().toISOString() };
  return true;
}
function endJob() { activeJob = null; }
function jobBusyBody() {
  return { error: 'Another scan/fetch job is already running', job: activeJob };
}

// Bazarr fetch progress tracking (Bazarr has no queue API — the wanted lists
// are the signal: items leave "wanted" once their subtitles are downloaded).
let bazarrProgress = {
  active: false,
  startedAt: null,
  total: 0,
  triggered: 0,
  matched: 0,
  errors: 0,
  wantedMoviesBefore: null,
  wantedEpisodesBefore: null,
  lastPollAt: null,
  wantedMoviesNow: null,
  wantedEpisodesNow: null,
  notInBazarr: [],
  notInBazarrTotal: 0,
  stablePolls: 0,   // consecutive polls with no change in wanted counts
};

function noteProgress(p) {
  state.progress = p;
  state.log.push(`${new Date().toLocaleTimeString()} ${p.message}`);
  if (state.log.length > 25) state.log.shift();
  
  // If we have a result and this is a coverage update, track it live
  if (state.result && p.phase === 'coverage') {
    state.liveCoverage = {
      coveragePct: p.coveragePct,
      ok: p.ok,
      partial: p.partial,
      missing: p.missing,
      total: p.total,
    };
  }
  
  console.log(`  … ${p.message}`);
}

/* ---------- auto-sync schedule ---------- */
let schedulerTimer = null;
let lastScheduledSyncAt = null;
let lastScheduledSyncResult = null;

function scheduleInfo() {
  const sched = cfg.schedule || {};
  return {
    enabled: sched.enabled === true,
    intervalHours: Number(sched.intervalHours) || 12,
    lastRunAt: lastScheduledSyncAt,
    lastResult: lastScheduledSyncResult,
    nextRunAt: schedulerTimer ? new Date(Date.now() + (Number(sched.intervalHours) || 12) * 3600000).toISOString() : null,
  };
}

async function runScheduledSync({ held = false } = {}) {
  if (!held && !tryBeginJob('scheduled-sync')) {
    console.log(`  … scheduled sync skipped: ${activeJob.kind} job running since ${activeJob.startedAt}`);
    return;
  }
  const startedAt = new Date().toISOString();
  noteProgress({ phase: 'schedule', message: 'Scheduled sync started' });
  try {
    await rescan();
    let fetchResult = null;
    if (bazarrInfo.enabled) {
      fetchResult = await fetchSubtitles();
      if (fetchResult.triggered > 0) {
        noteProgress({ phase: 'schedule', message: 'Re-scanning after scheduled subtitle fetch…' });
        await rescan();
      }
    }
    lastScheduledSyncAt = startedAt;
    lastScheduledSyncResult = {
      at: startedAt,
      triggered: fetchResult ? fetchResult.triggered : 0,
      matched: fetchResult ? fetchResult.matched : 0,
      skipped: fetchResult ? fetchResult.skipped : 0,
      errors: fetchResult ? fetchResult.errors.length : 0,
      coveragePct: state.result ? state.result.summary.coveragePct : null,
    };
    noteProgress({ phase: 'schedule', message: `Scheduled sync done: ${lastScheduledSyncResult.triggered} subtitle fetches triggered, coverage ${lastScheduledSyncResult.coveragePct}%` });
  } catch (err) {
    lastScheduledSyncAt = startedAt;
    lastScheduledSyncResult = { at: startedAt, error: err.message };
    logError('ESCH001', err.message);
    noteProgress({ phase: 'schedule', message: `Scheduled sync failed: ${err.message}` });
  } finally {
    endJob();
  }
}

function startScheduler() {
  if (schedulerTimer) { clearInterval(schedulerTimer); schedulerTimer = null; }
  const sched = cfg.schedule || {};
  if (sched.enabled !== true) return;
  const hours = Number(sched.intervalHours) || 12;
  schedulerTimer = setInterval(runScheduledSync, hours * 3600000);
  if (schedulerTimer.unref) schedulerTimer.unref();
  console.log(`Auto-sync scheduled: every ${hours} hour(s) (first run in ${hours}h)`);
}

async function rescan(libraryType = null) {
  if (state.scanning) return state.result;
  state.scanning = true;
  state.progress = { phase: 'start', message: 'Scan started' };
  state.liveCoverage = null;  // Clear live coverage
  const started = Date.now();
  try {
    const startedAt = new Date().toISOString();
    
    // Filter libraries by type if specified
    const libsToScan = libraryType 
      ? cfg.libraries.filter(l => l.type === libraryType)
      : cfg.libraries;
    
    if (libsToScan.length === 0) {
      logError('EAPP004', `No libraries found for type: ${libraryType}`, { libraryType });
      state.progress = { phase: 'error', message: `No libraries found for type: ${libraryType}` };
      state.scanning = false;
      return state.result;
    }
    
    state.result = await scanAll(cfg, { onProgress: noteProgress, libraries: libsToScan });
    
    state.lastScanAt = startedAt;
    state.lastScanMs = Date.now() - started;
    state.errors = [];
    if (db) {
      try {
        state.lastScanId = dbStore.saveScan(db, state.result, { durationMs: state.lastScanMs, startedAt });
        dbStore.pruneScans(db, cfg.keepScans);
      } catch (err) {
        logError('EDB003', err.message);
        state.errors.push(`Could not save scan to database: ${err.message}`);
      }
    }
    state.progress = { phase: 'done', message: `Scan finished in ${(state.lastScanMs / 1000).toFixed(1)}s` };
  } catch (err) {
    logError('ESNC001', err.message, { libraryType });
    state.errors.push(`Scan failed: ${err.message}`);
    state.progress = { phase: 'error', message: err.message };
  } finally {
    state.scanning = false;
  }
  return state.result;
}


async function bazarrWantedTotals() {
  try {
    const [mv, ep] = await Promise.all([bazarr.wantedMovies(), bazarr.wantedEpisodes()]);
    return {
      movies: Array.isArray(mv) ? mv.length : (mv && mv.total) || 0,
      episodes: Array.isArray(ep) ? ep.length : (ep && ep.total) || 0,
    };
  } catch (err) {
    logError('EBAZ002', err.message, { stage: 'wantedTotals' });
    return null;
  }
}

/** Poll Bazarr's wanted lists to show fetch progress while downloads are in flight. */
async function pollBazarrProgress() {
  if (!bazarrProgress.active || !bazarrInfo.enabled) return;
  const totals = await bazarrWantedTotals();
  if (!totals) return;
  const prevMovies = bazarrProgress.wantedMoviesNow;
  const prevEpisodes = bazarrProgress.wantedEpisodesNow;
  bazarrProgress.wantedMoviesNow = totals.movies;
  bazarrProgress.wantedEpisodesNow = totals.episodes;
  bazarrProgress.lastPollAt = new Date().toISOString();
  const resolved = (bazarrProgress.wantedMoviesBefore !== null ? bazarrProgress.wantedMoviesBefore - totals.movies : 0)
    + (bazarrProgress.wantedEpisodesBefore !== null ? bazarrProgress.wantedEpisodesBefore - totals.episodes : 0);
  console.log(`  … Bazarr: wanted movies ${totals.movies} (was ${bazarrProgress.wantedMoviesBefore ?? '?'}) · wanted episodes ${totals.episodes} (was ${bazarrProgress.wantedEpisodesBefore ?? '?'}) · ~${resolved} resolved since fetch start`);
  // Mark the fetch complete once the wanted counts stop moving (Bazarr is
  // still downloading, but our tracking window is done).
  if (prevMovies !== null && prevMovies === totals.movies && prevEpisodes === totals.episodes) {
    bazarrProgress.stablePolls++;
    if (bazarrProgress.stablePolls >= 2) bazarrProgress.active = false;
  } else {
    bazarrProgress.stablePolls = 0;
  }
}

/**
 * Trigger Bazarr to fetch missing subtitles for library items.
 * Builds an index of Bazarr's wanted lists, matches our items, and triggers downloads.
 * Returns { triggered, matched, skipped, errors, notInBazarr }.
 */
async function fetchSubtitles(libraryType = null, onlyUntagged = false, forceFetch = false) {
  if (!bazarrInfo.enabled) {
    logError('EBAZ001', 'Bazarr integration disabled in config.json');
    return { triggered: 0, matched: 0, skipped: 0, errors: ['Bazarr integration is disabled in config.json'] };
  }
  if (!state.result) {
    logError('EBAZ005', 'No scan result available');
    return { triggered: 0, matched: 0, skipped: 0, errors: ['No scan result — run a scan first'] };
  }
  
  noteProgress({ phase: 'bazarr', message: 'Building Bazarr index…' });

  // Snapshot the wanted lists before triggering — their shrinkage is our progress signal.
  const wantedBefore = await bazarrWantedTotals();
  bazarrProgress = {
    active: true,
    startedAt: new Date().toISOString(),
    total: 0,
    triggered: 0,
    matched: 0,
    errors: 0,
    wantedMoviesBefore: wantedBefore ? wantedBefore.movies : null,
    wantedEpisodesBefore: wantedBefore ? wantedBefore.episodes : null,
    lastPollAt: null,
    wantedMoviesNow: null,
    wantedEpisodesNow: null,
    stablePolls: 0,
  };
  
  let index;
  try {
    index = await bazarr.buildIndex();
  } catch (err) {
    logError('EBAZ002', err.message, { url: bazarrInfo.url });
    return { triggered: 0, matched: 0, skipped: 0, errors: [`Could not reach Bazarr: ${err.message}`] };
  }
  
  // Filter items by library type if specified.
  // Target: items missing subtitles OR items with untagged subtitle files
  // (untagged files can't be counted as coverage — re-fetch so Bazarr
  // downloads properly-tagged replacements).
  let items = state.result.items.filter((i) => i.missingLanguages.length > 0 || i.hasUntaggedSubtitles);
  if (onlyUntagged) items = items.filter((i) => i.hasUntaggedSubtitles);
  if (libraryType) {
    const libType = libraryType === 'show' ? 'show' : 'movie';
    items = items.filter((i) => i.libraryType === libType);
  }
  
  const untaggedCount = items.filter((i) => i.hasUntaggedSubtitles && i.missingLanguages.length === 0).length;
  noteProgress({ phase: 'bazarr', message: `Matching ${items.length} item(s) against Bazarr (${untaggedCount} with untagged subs)…` });
  
  // Cooldown: skip items Bazarr was already triggered for within the last N hours —
  // stops the scheduler from re-requesting the same titles every run while Bazarr's
  // search queue churns. Override with forceFetch (body.forceFetch on /api/scan).
  const cooldownHours = Math.max(0, Number((cfg.arr && cfg.arr.fetchCooldownHours) ?? 24));
  const recentIds = (forceFetch || cooldownHours <= 0 || !db)
    ? new Set()
    : dbStore.recentlyTriggeredItemIds(db, cooldownHours);
  let cooldownSkipped = 0;
  if (recentIds.size) {
    noteProgress({ phase: 'bazarr', message: `${recentIds.size} item(s) already triggered in the last ${cooldownHours}h — cooldown.` });
  }

  let triggered = 0, matched = 0, skipped = 0;
  const errors = [];
  const notInBazarr = [];
  const downloadLog = [];   // one row per Bazarr fetch attempt -> downloads table
  const CONCURRENCY = 10;
  
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const batch = items.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(batch.map(async (item) => {
      const match = bazarr.matchItem(index, item);
      if (!match.matched) {
        skipped++;
        notInBazarr.push({
          id: item.id,
          title: item.title || item.displayTitle,
          library: item.library,
          libraryType: item.libraryType,
          year: item.year || null,
          reason: 'no matching record in Bazarr wanted lists',
        });
        return;
      }
      if (recentIds.has(item.id)) { cooldownSkipped++; return; }
      matched++;
      try {
        const res = await bazarr.download({
          kind: match.kind,
          episodeId: match.episodeId,
          seriesId: match.seriesId,
          movieId: match.movieId,
        });
        if (res.ok) triggered++;
        else {
          errors.push(`${item.title || item.displayTitle}: Bazarr returned ${res.status}`);
          logError('EBAZ003', `Bazarr returned ${res.status}`, { item: item.title || item.displayTitle });
        }
        downloadLog.push({
          id: item.id,
          ranAt: new Date().toISOString(),
          ok: res.ok ? 1 : 0,
          command: match.kind === 'episode'
            ? `bazarr:fetch episode ${match.episodeId} (series ${match.seriesId})`
            : `bazarr:fetch movie ${match.movieId}`,
          message: res.ok ? 'fetch triggered' : `Bazarr returned ${res.status}`,
        });
      } catch (err) {
        errors.push(`${item.title || item.displayTitle}: ${err.message}`);
        logError('EBAZ002', err.message, { item: item.title || item.displayTitle });
        downloadLog.push({
          id: item.id,
          ranAt: new Date().toISOString(),
          ok: 0,
          command: match.kind === 'episode'
            ? `bazarr:fetch episode ${match.episodeId} (series ${match.seriesId})`
            : `bazarr:fetch movie ${match.movieId}`,
          message: err.message,
        });
      }
    }));
    
    const done = Math.min(i + CONCURRENCY, items.length);
    bazarrProgress.total = items.length;
    bazarrProgress.triggered = triggered;
    bazarrProgress.matched = matched;
    bazarrProgress.cooldown = cooldownSkipped;
    bazarrProgress.errors = errors.length;
    noteProgress({ phase: 'bazarr', message: `Triggered ${triggered}/${done} subtitle downloads…` });
  }
  
  noteProgress({ phase: 'bazarr', message: `Done: ${triggered} triggered, ${cooldownSkipped} on cooldown, ${skipped} not in Bazarr, ${errors.length} errors` });
  if (downloadLog.length && db) {
    try {
      const logged = dbStore.recordDownloads(db, state.lastScanId, downloadLog);
      noteProgress({ phase: 'bazarr', message: `Logged ${logged} download attempt(s) to history.` });
    } catch (err) {
      logError('EBAZ004', `Could not log downloads: ${err.message}`);
    }
  }
  // Leave tracking active so the wanted-list poller can watch Bazarr drain the queue.
  bazarrProgress.total = items.length;
  bazarrProgress.triggered = triggered;
  bazarrProgress.matched = matched;
  bazarrProgress.cooldown = cooldownSkipped;
  bazarrProgress.errors = errors.length;
  bazarrProgress.notInBazarr = notInBazarr.slice(0, 200);
  bazarrProgress.notInBazarrTotal = notInBazarr.length;
  
  return {
    triggered, matched, skipped, cooldown: cooldownSkipped, cooldownHours,
    errors: errors.slice(0, 20),
    notInBazarr: notInBazarr.slice(0, 200),
    notInBazarrTotal: notInBazarr.length,
  };
}


/** Normalize a title for fuzzy matching: lowercase, strip punctuation, drop years. */
function normalizeTitle(t) {
  if (!t) return '';
  let s = String(t).toLowerCase();
  s = s.replace(/\(\s*\d{4}\s*\)/g, '');           // drop (2019)
  s = s.replace(/\b\d{4}\b/g, '');                   // drop bare 2019
  s = s.replace(/[^a-z0-9]+/g, '');                      // strip punctuation/spaces
  return s;
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(payload);
}

function filteredItems(query) {
  const result = state.result;
  if (!result) return { items: [], total: 0 };
  const q = (query.q || '').toLowerCase().trim();
  const status = query.status || 'all';
  const library = query.library || 'all';
  const lang = query.lang || 'all';
  const type = query.type || 'all';
  const libType = query.libraryType || 'all';
  const offset = Math.max(0, Number(query.offset || 0));
  const limit = Math.min(2000, Math.max(1, Number(query.limit || 200)));

  let items = result.items;
  if (library !== 'all') items = items.filter((i) => i.library === library);
  if (type !== 'all') items = items.filter((i) => i.type === type);
  if (libType !== 'all') items = items.filter((i) => i.libraryType === libType);
  if (status !== 'all') items = items.filter((i) => i.status === status);
  if (lang !== 'all') items = items.filter((i) => i.missingLanguages.includes(lang));
  if (q) {
    items = items.filter((i) =>
      i.title.toLowerCase().includes(q)
      || (i.show || '').toLowerCase().includes(q)
      || i.relPath.toLowerCase().includes(q)
      || i.filename.toLowerCase().includes(q));
  }
  const sort = query.sort || 'priority';
  const sorted = [...items];
  if (sort === 'title') sorted.sort((a, b) => a.title.localeCompare(b.title));
  if (sort === 'library') sorted.sort((a, b) => a.library.localeCompare(b.library) || a.title.localeCompare(b.title));
  return { items: sorted.slice(offset, offset + limit), total: items.length, returned: Math.min(limit, Math.max(0, items.length - offset)) };
}

function publicConfig() {
  return {
    configPath: cfg.configPath,
    libraries: cfg.libraries.map((l) => ({
      name: l.name, type: l.type, path: l.path,
      requiredLanguages: l.requiredLanguages, requiredNames: l.requiredLanguages.map(displayName),
      optionalLanguages: l.optionalLanguages,
      probeEmbedded: l.probeEmbedded === undefined ? cfg.probeEmbedded : l.probeEmbedded,
      overrides: l.overrides.map((o) => ({ match: o.match, requiredLanguages: o.requiredLanguages })),
    })),
    probeEmbedded: cfg.probeEmbedded,
  };
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1e6) break;
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

// --- Client allowlist (server.allowFrom / server.enforceAllowFrom) -----------------
// The app is intended to be fronted by Authentik; direct hits on 0.0.0.0:4311 bypass
// it. This restricts the HTTP layer to known clients: the Authentik proxy, this box,
// and the MCP/agent host. Entries are plain IPs or IPv4 CIDRs.
// enforceAllowFrom false/unset = OBSERVE mode: unknown clients are still served but
// each is logged once (ESEC001) so the real allowlist can be discovered before
// switching enforcement on. No allowList key = behavior unchanged.
function normalizeClientIp(ip) {
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip === '::1' ? '127.0.0.1' : ip;
}
function ipInCidr(ip, cidr) {
  if (!cidr.includes('/')) return ip === cidr;
  const [net, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const a = ip.split('.').map(Number);
  const b = net.split('.').map(Number);
  if (a.length !== 4 || b.length !== 4) return false;
  if (a.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (b.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  const ia = ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
  const ib = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  return (ia & mask) === (ib & mask);
}
const observedClients = new Set();
// Direct-admin clients (this box + the MCP/agent host) never need the edge secret.
// Extend via config server.directAdminFrom if another admin host is added.
const ADMIN_DIRECT_IPS = ['127.0.0.1', '10.10.1.170'];
function clientGate(req, res) {
  const serverCfg = (cfg && cfg.server) || {};
  const list = Array.isArray(serverCfg.allowFrom)
    ? serverCfg.allowFrom.filter((x) => typeof x === 'string' && x)
    : [];
  const direct = (Array.isArray(serverCfg.directAdminFrom) && serverCfg.directAdminFrom.some((x) => typeof x === 'string' && x))
    ? serverCfg.directAdminFrom.filter((x) => typeof x === 'string' && x)
    : ADMIN_DIRECT_IPS;
  const ip = normalizeClientIp(req.socket.remoteAddress);

  // Layer 1: IP allowlist. Observe mode (enforceAllowFrom false) serves unknown
  // clients and logs each once so the real allowlist can be discovered.
  if (list.length && !list.some((entry) => ipInCidr(ip, entry))) {
    const enforce = serverCfg.enforceAllowFrom === true;
    if (!observedClients.has(ip)) {
      observedClients.add(ip);
      logError('ESEC001', `Client ${ip} ${enforce ? 'BLOCKED' : 'observed (observe mode)'} — not in server.allowFrom`, { path: req.url });
    }
    if (enforce) {
      send(res, 403, { error: 'Forbidden: client IP not in server.allowFrom' });
      return false;
    }
  }

  // Layer 2: edge shared secret (same pattern as the budget app's X-Budget-SSO).
  // Requests from any IP that is not a direct-admin IP must carry the header that
  // only the NPM edge injects — proof the request passed the Authentik SSO gate.
  // server.edgeSecretObserve: true logs misses instead of blocking (rollout mode).
  const secret = typeof serverCfg.edgeSharedSecret === 'string' ? serverCfg.edgeSharedSecret : '';
  if (secret && !direct.some((entry) => ipInCidr(ip, entry))) {
    const headerName = String(serverCfg.edgeSecretHeader || 'x-media-sso').toLowerCase();
    const got = req.headers[headerName];
    const value = typeof got === 'string' ? got : (Array.isArray(got) ? got[0] : '');
    let ok = false;
    if (value.length === secret.length) {
      try { ok = crypto.timingSafeEqual(Buffer.from(value), Buffer.from(secret)); } catch { ok = false; }
    }
    if (!ok) {
      const observe = serverCfg.edgeSecretObserve === true;
      const key = 'secret:' + ip;
      if (!observedClients.has(key)) {
        observedClients.add(key);
        logError('ESEC002', `Client ${ip} ${observe ? 'missing edge secret header (observe mode)' : 'BLOCKED: missing edge secret header'}`, { path: req.url });
      }
      if (!observe) {
        send(res, 403, { error: 'Forbidden: request did not come through the SSO edge' });
        return false;
      }
    }
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (!clientGate(req, res)) return;

    if (p === '/' ) return serveStatic(res, 'index.html');
    if (p === '/app.js' || p === '/style.css') return serveStatic(res, p.slice(1));

    if (p === '/api/health') return send(res, 200, { ok: true, scanning: state.scanning, busy: !!activeJob, job: activeJob });

    if (p === '/api/config') return send(res, 200, publicConfig());

    if (p === '/api/state') {
      return send(res, 200, {
        scanning: state.scanning,
        job: activeJob,
        lastScanAt: state.lastScanAt,
        lastScanMs: state.lastScanMs,
        errors: state.errors,
        progress: state.progress,
        log: state.log,
        libraries: publicConfig().libraries,
        warnings: state.result ? state.result.warnings : [],
        summary: state.result ? state.result.summary : null,
        liveCoverage: state.liveCoverage,  // Live coverage during scan
        schedule: scheduleInfo(),
        recentErrors: getErrors({ limit: 10 }),
      });
    }

    if (p === '/api/libraries' && req.method === 'GET') {
      return send(res, 200, { libraries: publicConfig().libraries });
    }

    if (p === '/api/libraries' && req.method === 'POST') {
      const body = await readBody(req);
      if (activeJob) return send(res, 409, jobBusyBody());
      try {
        const lib = addLibrary(cfg, {
          path: body.path, name: body.name, type: body.type,
          languages: body.languages, optional: body.optional,
          probeEmbedded: body.probeEmbedded,
        });
        if (body.save) saveConfig(cfg);
        tryBeginJob('library-add');
        try {
          await rescan();
        } finally {
          endJob();
        }
        return send(res, 200, {
          added: { name: lib.name, type: lib.type, path: lib.path, requiredLanguages: lib.requiredLanguages },
          saved: !!body.save,
          summary: state.result ? state.result.summary : null,
          warnings: state.result ? state.result.warnings : [],
        });
      } catch (err) {
        logError('EAPP003', err.message, { route: 'addLibrary' });
        return send(res, 400, { error: err.message });
      }
    }

    if (p === '/api/libraries/remove' && req.method === 'POST') {
      const body = await readBody(req);
      if (activeJob) return send(res, 409, jobBusyBody());
      const before = cfg.libraries.length;
      cfg.libraries = cfg.libraries.filter((l) => l.path !== body.path && l.name !== body.name);
      if (body.save) saveConfig(cfg);
      tryBeginJob('library-remove');
      try {
        await rescan();
      } finally {
        endJob();
      }
      return send(res, 200, {
        removed: before - cfg.libraries.length,
        saved: !!body.save,
        libraries: publicConfig().libraries,
        summary: state.result ? state.result.summary : null,
      });
    }

    if (p === '/api/scan' && req.method === 'POST') {
      const body = await readBody(req);
      if (!tryBeginJob('api-scan')) return send(res, 409, jobBusyBody());
      try {
        await rescan(body.libraryType);
        // If fetchSubtitles is true, trigger Bazarr to fetch missing subs
        let fetchResult = null;
        if (body.fetchSubtitles) {
          fetchResult = await fetchSubtitles(body.libraryType, body.onlyUntagged === true, body.forceFetch === true);
          // Re-scan after fetching to update coverage
          if (fetchResult.triggered > 0) {
            noteProgress({ phase: 'rescan', message: 'Re-scanning after subtitle fetch…' });
            await rescan(body.libraryType);
          }
        }
        return send(res, 200, { 
          summary: state.result ? state.result.summary : null, 
          warnings: state.result ? state.result.warnings : [],
          fetch: fetchResult,
        });
      } finally {
        endJob();
      }
    }

    if (p === '/api/schedule' && req.method === 'GET') {
      return send(res, 200, scheduleInfo());
    }

    if (p === '/api/schedule' && req.method === 'POST') {
      const body = await readBody(req);
      if (typeof body.enabled !== 'boolean' && body.intervalHours === undefined) {
        return send(res, 400, { error: 'enabled (boolean) or intervalHours (number) required' });
      }
      cfg.schedule = cfg.schedule || {};
      if (typeof body.enabled === 'boolean') cfg.schedule.enabled = body.enabled;
      if (body.intervalHours !== undefined) {
        const h = Number(body.intervalHours);
        if (!Number.isFinite(h) || h < 1 || h > 720) return send(res, 400, { error: 'intervalHours must be 1-720' });
        cfg.schedule.intervalHours = h;
      }
      try {
        saveConfig(cfg);
      } catch (err) {
        return send(res, 500, { error: `Could not save config: ${err.message}` });
      }
      startScheduler();
      console.log(`Schedule updated: enabled=${cfg.schedule.enabled} every ${cfg.schedule.intervalHours}h`);
      return send(res, 200, scheduleInfo());
    }

    if (p === '/api/schedule/run' && req.method === 'POST') {
      if (!tryBeginJob('scheduled-sync')) return send(res, 409, jobBusyBody());
      runScheduledSync({ held: true });
      return send(res, 202, { started: true });
    }

    if (p === '/api/items') {
      if (!state.result) {
        if (activeJob) return send(res, 503, { error: 'First scan is still running', job: activeJob });
        tryBeginJob('items-init');
        try {
          await rescan();
        } finally {
          endJob();
        }
      }
      if (!state.result) return send(res, 503, { error: 'No scan result available yet' });
      return send(res, 200, filteredItems(Object.fromEntries(url.searchParams)));
    }

    if (p.startsWith('/api/item/') && p.endsWith('/history') && req.method === 'GET') {
      if (!db) return send(res, 200, { available: false, history: [] });
      const id = p.split('/')[3];
      const rows = db.prepare(`SELECT s.id, s.started_at, s.coverage_pct, i.status, i.title, i.library
                               FROM items i JOIN scans s ON s.id = i.scan_id
                               WHERE i.item_id = ? ORDER BY s.id DESC LIMIT 30`).all(id);
      return send(res, 200, { available: true, itemId: id, history: rows });
    }

    if (p.startsWith('/api/item/') && req.method === 'GET') {
      const id = p.split('/')[3];
      const item = state.result && state.result.items.find((i) => i.id === id);
      if (item) return send(res, 200, item);
      if (db) {
        const row = db.prepare(`SELECT * FROM items WHERE item_id = ? ORDER BY scan_id DESC LIMIT 1`).get(id);
        if (row) return send(res, 200, { ...dbStore.hydrateItem(row), fromScanId: row.scan_id, archived: true });
      }
      return send(res, 404, { error: 'not found' });
    }

    if (p === '/api/history') {
      if (!db) return send(res, 200, { available: false, scans: [], trend: null });
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 20)));
      return send(res, 200, {
        available: true,
        database: dbStore.dbStats(db),
        trend: dbStore.coverageTrend(db),
        scans: dbStore.listScans(db, limit),
        missingByLanguage: dbStore.missingLanguageBreakdown(db).map((l) => ({ ...l, name: displayName(l.code) })),
      });
    }

    if (p === '/api/history/items') {
      if (!db) return send(res, 400, { error: 'No database configured' });
      const q = Object.fromEntries(url.searchParams);
      return send(res, 200, dbStore.queryItems(db, {
        scanId: q.scanId ? Number(q.scanId) : undefined,
        status: q.status, library: q.library, type: q.type, lang: q.lang, q: q.q, sort: q.sort,
        offset: q.offset, limit: q.limit,
      }));
    }

    // ---------- *arr integration ----------
    if (p === '/api/arr/status') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const apps = ['sonarr', 'radarr', 'sabnzbd', 'lidarr'];
      const out = {};
      for (const app of apps) out[app] = await arr.systemStatus(app);
      return send(res, 200, { enabled: true, apps: out });
    }

    if (p === '/api/arr/queue') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const app = url.searchParams.get('app') || 'sonarr';
      try {
        return send(res, 200, { app, ...(await arr.queue(app)) });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/arr/queue/clear' && req.method === 'POST') {
      // Clear the download queues (Sonarr + Radarr) and remove leftover files.
      // Each *arr app has no working bulk-clear in v4, so we DELETE /queue/{id}
      // per item; deleteFiles=true asks the app to remove the downloaded files.
      // Then we verify the queue is empty and (best-effort) that the old output
      // paths are gone from the host filesystem.
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const body = await readBody(req);
      const deleteFiles = body.deleteFiles !== false; // default true
      const apps = Array.isArray(body.apps) && body.apps.length ? body.apps : ['sonarr', 'radarr', 'sabnzbd'];
      const remap = (arrInfo.downloadRemap) || null;
      const out = { apps: {}, filesStillPresent: [], verifiedEmpty: true };
      for (const app of apps) {
        if (app === 'sabnzbd') {
          try {
            const result = await arr.clearSabQueue();
            let remaining = null;
            try { remaining = ((await arr.queue('sabnzbd')).queue || {}).noofslots; } catch { /* ignore */ }
            out.apps[app] = { ...result, remaining };
            if (remaining && remaining !== 0) out.verifiedEmpty = false;
          } catch (err) {
            out.apps[app] = { error: err.message };
            out.verifiedEmpty = false;
          }
          continue;
        }
        if (!['sonarr', 'radarr', 'lidarr'].includes(app)) { out.apps[app] = { skipped: true, reason: 'not a queue app' }; continue; }
        try {
          // Capture output paths BEFORE clearing so we can check they're gone.
          let before = [];
          try { before = (await arr.queue(app)).records || []; } catch { /* ignore */ }
          const result = await arr.clearQueue(app, { deleteFiles });
          // Verify the queue is now empty.
          let remaining = null;
          try { remaining = (await arr.queue(app)).totalRecords; } catch { /* ignore */ }
          out.apps[app] = { ...result, remaining };
          if (remaining && remaining !== 0) out.verifiedEmpty = false;
          // Best-effort file check (only meaningful when deleteFiles was asked
          // AND a path remap is configured — otherwise the container path
          // /mnt/downloads/... does not exist on the host and the check is moot).
          if (deleteFiles && remap) {
            for (const rec of before) {
              const hp = arr.hostPathFor(rec.outputPath, remap);
              if (hp && arr.pathExists(hp)) out.filesStillPresent.push({ app, path: hp, title: rec.title });
            }
          }
        } catch (err) {
          out.apps[app] = { error: err.message };
          out.verifiedEmpty = false;
        }
      }
      return send(res, 200, out);
    }

    if (p === '/api/arr/block' && req.method === 'POST') {
      // Re-assert the "block bad/sample grabs" release profile in Sonarr so the
      // known-bad release groups are hard-rejected before they download again.
      // Idempotent: creates the profile if missing, enables it, and (optionally)
      // merges extra ignored terms. Body: { terms?: string[] }.
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const body = await readBody(req);
      const extra = Array.isArray(body.terms) ? body.terms.map((t) => String(t).trim()).filter(Boolean) : [];
      const BASE_TERMS = ['AndreMor'];
      const terms = [...new Set([...BASE_TERMS, ...extra])];
      try {
        // Find or create the release profile.
        const rpRes = await arr.arrFetch('sonarr', '/api/v3/releaseprofile');
        if (!rpRes.ok) return send(res, 502, { error: `releaseprofile lookup failed (${rpRes.status})` });
        let profiles = await rpRes.json();
        if (!Array.isArray(profiles)) profiles = [];
        let profile = profiles.find((x) => (x.name || '').toLowerCase() === 'block andremor samples');
        if (!profile) {
          const createRes = await arr.arrFetch('sonarr', '/api/v3/releaseprofile', {
            method: 'POST',
            body: JSON.stringify({ name: 'block AndreMor samples', ignored: terms, enable: true, tags: [], indexerId: 0 }),
          });
          const created = await createRes.json().catch(() => null);
          if (!createRes.ok) return send(res, createRes.status, { error: 'could not create release profile', detail: created });
          profile = created;
        } else {
          // Merge terms and re-enable.
          const merged = [...new Set([...(profile.ignored || []), ...terms])];
          const putRes = await arr.arrFetch('sonarr', `/api/v3/releaseprofile/${profile.id}`, {
            method: 'PUT',
            body: JSON.stringify({ ...profile, ignored: merged, enabled: true }),
          });
          if (!putRes.ok) return send(res, 502, { error: `could not update release profile (${putRes.status})` });
          profile = await putRes.json();
        }
        return send(res, 200, {
          ok: true,
          profileId: profile.id,
          enabled: profile.enabled === true,
          ignored: profile.ignored || terms,
          message: `Blocking ${ (profile.ignored || terms).length } release group(s) before they download`,
        });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }


    // ---------- Lidarr / music ----------
    if (p === '/api/lidarr/artists') {
      // Lidarr artists with completion stats, cross-checked against the host
      // music folder when arr.musicRemap ({from,to}) is configured.
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      try {
        const artists = await arr.lidarrArtists();
        const remap = (arrInfo.musicRemap) || null;
        const out = artists.map((a) => {
          const s = a.statistics || {};
          const hostPath = remap && a.path && a.path.startsWith(remap.from)
            ? remap.to + a.path.slice(remap.from.length)
            : a.path;
          return {
            id: a.id,
            artistName: a.artistName || a.title || '',
            path: a.path || null,
            hostPath,
            onDisk: remap ? arr.pathExists(hostPath) : null,
            monitored: a.monitored === true,
            albumCount: s.albumCount ?? null,
            trackFileCount: s.trackFileCount ?? null,
            trackCount: s.trackCount ?? null,
            totalTrackCount: s.totalTrackCount ?? null,
            percentOfTracks: typeof s.percentOfTracks === 'number' ? Math.round(s.percentOfTracks * 10) / 10 : null,
            sizeOnDisk: s.sizeOnDisk ?? null,
          };
        });
        const summary = {
          artists: out.length,
          complete: out.filter((a) => a.percentOfTracks === 100).length,
          incomplete: out.filter((a) => a.percentOfTracks !== null && a.percentOfTracks < 100).length,
          tracksMissing: out.reduce((n, a) => n + Math.max(0, (a.totalTrackCount || 0) - (a.trackFileCount || 0)), 0),
          sizeOnDisk: out.reduce((n, a) => n + (a.sizeOnDisk || 0), 0),
          notOnDisk: out.filter((a) => a.onDisk === false).length,
        };
        return send(res, 200, { enabled: true, artists: out, summary });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/lidarr/albums' && req.method === 'GET') {
      // Albums for one artist, with completion stats. ?artistId=<id>
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const artistId = url.searchParams.get('artistId');
      if (!artistId) return send(res, 400, { error: 'artistId is required' });
      try {
        const albums = await arr.lidarrAlbums(artistId);
        const out = albums.map((al) => {
          const s = al.statistics || {};
          return {
            id: al.id,
            title: al.title || '',
            releaseDate: al.releaseDate || null,
            albumType: al.albumType || null,
            monitored: al.monitored === true,
            trackFileCount: s.trackFileCount ?? null,
            totalTrackCount: s.totalTrackCount ?? null,
            percentOfTracks: typeof s.percentOfTracks === 'number' ? Math.round(s.percentOfTracks * 10) / 10 : null,
            sizeOnDisk: s.sizeOnDisk ?? null,
          };
        }).sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''));
        return send(res, 200, { enabled: true, albums: out });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/lidarr/lookup' && req.method === 'GET') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const term = url.searchParams.get('term') || '';
      if (!term) return send(res, 400, { error: 'term is required' });
      try {
        const results = await arr.lookup('lidarr', term);
        const list = Array.isArray(results) ? results : [];
        return send(res, 200, { results: list.slice(0, 12).map((r) => ({
          artistName: r.artistName || r.title || '',
          foreignArtistId: r.foreignArtistId || null,
          disambiguation: r.disambiguation || '',
        })) });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/lidarr/rootfolders' && req.method === 'GET') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      try {
        const folders = await arr.lidarrRootFolders();
        return send(res, 200, { folders: folders.map((f) => ({ name: f.name, path: f.path, qualityProfileId: f.defaultQualityProfileId ?? null, metadataProfileId: f.defaultMetadataProfileId ?? null })) });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/lidarr/add' && req.method === 'POST') {
      // Add an artist to Lidarr. Body: { foreignArtistId, artistName, monitored? }.
      // Root folder + default profiles come from Lidarr's own rootfolder config.
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const body = await readBody(req);
      const foreignArtistId = String(body.foreignArtistId || '').trim();
      const artistName = String(body.artistName || '').trim();
      if (!foreignArtistId || !artistName) return send(res, 400, { error: 'foreignArtistId and artistName are required' });
      try {
        const folders = await arr.lidarrRootFolders();
        const folder = folders[0];
        if (!folder) return send(res, 502, { error: 'no Lidarr root folders configured' });
        const rec = {
          artistName,
          foreignArtistId,
          rootFolderPath: folder.path,
          qualityProfileId: body.qualityProfileId ?? folder.defaultQualityProfileId ?? 1,
          metadataProfileId: folder.defaultMetadataProfileId ?? 1,
          monitored: body.monitored !== false,
          monitorNewItems: 'all',
          addOptions: { monitor: 'all' },
        };
        const addRes = await arr.arrFetch('lidarr', '/api/v1/artist', { method: 'POST', body: JSON.stringify(rec) });
        if (!addRes.ok) {
          const detail = await addRes.text().catch(() => '');
          return send(res, 502, { error: `lidarr add returned ${addRes.status}`, detail: detail.slice(0, 300) });
        }
        const added = await addRes.json().catch(() => null);
        return send(res, 200, { ok: true, id: added && added.id, artistName });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/lidarr/sync' && req.method === 'POST') {
      // Search Lidarr for missing albums and grab better releases.
      // Body: { artistId? } — omit for the whole library.
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const body = await readBody(req);
      try {
        const result = await arr.lidarrSyncMissing(body.artistId ? String(body.artistId) : null);
        return send(res, 200, { ok: true, ...result });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/arr/lookup' && req.method === 'GET') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const app = url.searchParams.get('app') || 'radarr';
      const term = url.searchParams.get('term') || '';
      if (!term) return send(res, 400, { error: 'term is required' });
      try {
        const results = await arr.lookup(app, term);
        const list = Array.isArray(results) ? results : (results && results.records) || [];
        return send(res, 200, { app, results: list.slice(0, 10).map((r) => ({ id: r.id, title: r.title, year: r.year || null, tmdbId: r.tmdbId || null, tvdbId: r.tvdbId || null, path: r.path || null })) });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/shows/status') {
      // Show-level rollup: per-series episodes found on disk + Sonarr's own view.
      if (!state.result) await rescan();
      const eps = (state.result.items || []).filter((i) => i.libraryType === 'show' && i.type === 'episode');
      const groups = new Map();
      for (const e of eps) {
        const name = e.show || 'Unknown Show';
        let g = groups.get(name);
        if (!g) { g = { show: name, library: e.library, libraryPath: null, years: new Set(), episodes: 0, ok: 0, partial: 0, missing: 0, seasons: new Set(), latest: null, seasonEps: new Map() }; groups.set(name, g); }
        if (e.path && !g.libraryPath) {
          // Extract the show folder name from the file path, e.g.
          //   /mnt/kraushouse/Plex/TV/Doctor Who/Season 01/file.mp4  ->  "Doctor Who"
          //   /mnt/kraushouse/Plex/TV/Show (2019)/file.mp4           ->  "Show (2019)"
          const parts = e.path.split('/').filter(Boolean);
          let idx = parts.length - 1;               // filename
          if (/^season\s*\d+/i.test(parts[idx - 1] || '')) idx--;  // skip "Season NN"
          if (idx >= 1) g.libraryPath = parts[idx - 1];  // the show folder name
        }
        g.episodes++;
        if (e.status === 'ok') g.ok++;
        else if (e.status === 'partial') g.partial++;
        else g.missing++;
        if (e.year) g.years.add(e.year);
        if (e.season !== null && e.season !== undefined) g.seasons.add(e.season);
        const s = e.season || 0, n = e.episode || 0;
        if (!g.latest || s > g.latest.season || (s === g.latest.season && n > g.latest.episode)) g.latest = { season: s, episode: n };
        if (!g.seasonEps.has(s)) g.seasonEps.set(s, new Set());
        g.seasonEps.get(s).add(n);
        if (!g.seasonStats) g.seasonStats = new Map();
        const ss = g.seasonStats.get(s) || { season: s, episodes: 0, ok: 0, partial: 0, missing: 0 };
        ss.episodes++;
        if (e.status === 'ok') ss.ok++;
        else if (e.status === 'partial') ss.partial++;
        else ss.missing++;
        g.seasonStats.set(s, ss);
      }
      // Sonarr's view of the same shows (series record + wanted/missing episode counts).
      let sonarrByTitle = new Map();
      let sonarrByNorm = new Map();  // normalized title -> record, for fuzzy matching
      let sonarrError = null;
      if (arrInfo.enabled) {
        try {
          const series = await arr.sonarrSeries();
          for (const s of series) {
            const key = (s.title || '').toLowerCase();
            if (key && !sonarrByTitle.has(key)) {
              sonarrByTitle.set(key, {
                id: s.id, title: s.title, year: s.year || null, monitored: s.monitored === true,
                status: s.status || null, path: s.path || null, overview: (s.overview || '').slice(0, 300),
                episodeFileCount: s.statistics && typeof s.statistics.episodeFileCount === 'number' ? s.statistics.episodeFileCount : null,
                totalEpisodeCount: s.statistics && typeof s.statistics.totalEpisodeCount === 'number' ? s.statistics.totalEpisodeCount : null,
                // Sonarr nests per-season counts under statistics.episodeCount /
                // statistics.totalEpisodeCount (not at the top level).
                seasonCounts: Array.isArray(s.seasons) ? s.seasons
                  .filter((x) => x && typeof x.seasonNumber === 'number')
                  .map((x) => ({
                    season: x.seasonNumber,
                    episodes: (x.statistics && typeof x.statistics.episodeCount === 'number') ? x.statistics.episodeCount
                      : (typeof x.episodeCount === 'number' ? x.episodeCount : null),
                    total: (x.statistics && typeof x.statistics.totalEpisodeCount === 'number') ? x.statistics.totalEpisodeCount : null,
                  })) : null,
                previousAiring: (s.statistics && s.statistics.previousAiring) || null,
                wanted: null, wantedError: null,
              });
            }
          }
          for (const rec of sonarrByTitle.values()) {
            const norm = normalizeTitle(rec.title);
            if (norm && !sonarrByNorm.has(norm)) sonarrByNorm.set(norm, rec);
            // Also index by folder basename — Sonarr's path is the source of truth
            // for what's on disk (e.g. "Batman The Animated Serires" with the typo).
            if (rec.path) {
              const folderName = rec.path.split('/').pop();
              const folderNorm = normalizeTitle(folderName);
              if (folderNorm && !sonarrByNorm.has(folderNorm)) sonarrByNorm.set(folderNorm, rec);
            }
          }
        } catch (err) { sonarrError = err.message; }
      }
      const shows = [];
      for (const g of groups.values()) {
        // Match by folder path first (most reliable), then exact title, then fuzzy.
        // This prevents "Doctor Who" (2005 folder) from matching "Doctor Who" (1963 series).
        let rec = null;
        // Try matching by the Sonarr series path's basename against our folder name
        if (g.libraryPath) {
          for (const s of sonarrByTitle.values()) {
            if (s.path && s.path.split('/').filter(Boolean).pop() === g.libraryPath) {
              rec = s;
              break;
            }
          }
        }
        if (!rec) rec = sonarrByTitle.get(g.show.toLowerCase());
        if (!rec) rec = sonarrByNorm.get(normalizeTitle(g.show));
        // Episodes Sonarr counts in its database that we have no file for on disk.
        let missingVsSonarr = null;
        if (rec && rec.totalEpisodeCount !== null && g.episodes > 0) {
          let sonarrEps = rec.totalEpisodeCount;
          if (rec.seasonCounts && rec.seasonCounts.length) {
            sonarrEps = 0;
            for (const sc of rec.seasonCounts) {
              const have = g.seasonEps.get(sc.season) ? g.seasonEps.get(sc.season).size : 0;
              sonarrEps += Math.max(0, sc.episodes - have);
            }
          }
          missingVsSonarr = Math.max(0, sonarrEps - g.episodes);
        }
        // Per-season breakdown: what we found on disk, and (when Sonarr knows the
        // series) how many episodes it expects for that season, so gaps per season
        // are visible without opening the episode list.
        const seasonStats = [];
        if (g.seasonStats) {
          const expected = new Map();
          if (rec && Array.isArray(rec.seasonCounts)) {
            for (const sc of rec.seasonCounts) {
              // total = episodes Sonarr expects for the season; fall back to episodeCount.
              const n = (sc.total !== null && sc.total !== undefined) ? sc.total : sc.episodes;
              if (n !== null && n !== undefined) expected.set(sc.season, n);
            }
          }
          for (const ss of [...g.seasonStats.values()].sort((a, b) => a.season - b.season)) {
            const exp = expected.has(ss.season) ? expected.get(ss.season) : null;
            seasonStats.push({
              season: ss.season,
              episodes: ss.episodes, ok: ss.ok, partial: ss.partial, missing: ss.missing,
              expected: exp,
              coveragePct: ss.episodes ? Math.round((ss.ok / ss.episodes) * 1000) / 10 : 0,
              // Episodes Sonarr expects that we have no file for in this season.
              gapVsSonarr: exp !== null ? Math.max(0, exp - ss.episodes) : null,
              // True when the season has at least one non-ok episode on disk.
              hasGaps: ss.missing > 0 || ss.partial > 0 || (exp !== null && exp > ss.episodes),
            });
          }
        }
        shows.push({
          show: g.show, library: g.library,
          year: g.years.size ? [...g.years][0] : null,
          seasons: g.seasons.size ? [...g.seasons].sort((a, b) => a - b) : [],
          seasonStats,
          seasonsWithGaps: seasonStats.filter((x) => x.hasGaps).map((x) => x.season),
          episodes: g.episodes, ok: g.ok, partial: g.partial, missing: g.missing,
          coveragePct: g.episodes ? Math.round((g.ok / g.episodes) * 1000) / 10 : 0,
          latestOnDisk: g.latest,
          inSonarr: !!rec, sonarr: rec ? { id: rec.id, year: rec.year, monitored: rec.monitored, status: rec.status, episodeFileCount: rec.episodeFileCount, totalEpisodeCount: rec.totalEpisodeCount, missingVsSonarr } : null,
        });
      }
      // Shows Sonarr tracks that we never found on disk.
      const found = new Set(shows.map((s) => normalizeTitle(s.show)));
      const onSonarrOnly = [];
      if (arrInfo.enabled) {
        for (const rec of sonarrByTitle.values()) {
          const norm = normalizeTitle(rec.title);
          if (norm && !found.has(norm)) {
            onSonarrOnly.push({ show: rec.title, year: rec.year, onDisk: false, wanted: rec.wanted, totalEpisodeCount: rec.totalEpisodeCount });
          }
        }
      }
      shows.sort((a, b) => a.show.localeCompare(b.show));
      return send(res, 200, {
        generatedAt: new Date().toISOString(),
        sonarrEnabled: arrInfo.enabled,
        sonarrError,
        shows,
        onSonarrOnly,
        summary: {
          shows: shows.length,
          complete: shows.filter((s) => s.missing === 0 && s.episodes > 0).length,
          withMissing: shows.filter((s) => s.missing > 0).length,
          episodes: shows.reduce((n, s) => n + s.episodes, 0),
          episodesMissing: shows.reduce((n, s) => n + s.missing, 0),
        },
      });
    }

    if (p.startsWith('/api/arr/item/') && req.method === 'GET') {
      // Does this library item have a matching record in the owning *arr app?
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const id = p.split('/')[4];
      if (!state.result) await rescan();
      const item = state.result.items.find((i) => i.id === id);
      if (!item) return send(res, 404, { error: 'not found' });
      const match = await arr.findArrRecord(cfg, item);
      return send(res, 200, { itemId: id, ...match });
    }

    if (p === '/api/arr/qualityprofiles' && req.method === 'GET') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false, profiles: [] });
      try {
        const up = await arr.arrFetch('sonarr', '/api/v3/qualityprofile');
        const list = up.ok ? await up.json() : [];
        return send(res, 200, { enabled: true, profiles: (Array.isArray(list) ? list : []).map((f) => ({ id: f.id, name: f.name })) });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/arr/rootfolders' && req.method === 'GET') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false, folders: [] });
      try {
        const up = await arr.arrFetch('sonarr', '/api/v3/rootfolder');
        const list = up.ok ? await up.json() : [];
        return send(res, 200, { enabled: true, folders: (Array.isArray(list) ? list : []).map((f) => ({ id: f.id, path: f.path, freeSpace: f.freeSpace || null })) });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/arr/add' && req.method === 'POST') {
      // Add a lookup result to Radarr/Sonarr (downloads via their own pipeline).
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const body = await readBody(req);
      const app = body.app;
      if (!app || !body.title) return send(res, 400, { error: 'app and title are required' });
      const payload = {
        title: body.title,
        year: body.year || null,
        tmdbId: body.tmdbId || null,
        rootFolderPath: body.rootFolderPath || null,
        monitored: body.monitored !== false,
      };
      if (app === 'sonarr') payload.tvdbId = body.tvdbId || null;
      if (body.qualityProfileId) payload.qualityProfileId = Number(body.qualityProfileId);
      try {
        const res = await arr.arrFetch(app, app === 'radarr' ? '/api/v3/movie' : '/api/v3/series', { method: 'POST', body: JSON.stringify(payload) });
        const text = await res.text();
        if (!res.ok) return send(res, res.status, { error: `${app} rejected the add (${res.status})`, detail: text.slice(0, 500) });
        return send(res, 200, { added: true, app, response: JSON.parse(text) });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/arr/grab' && req.method === 'POST') {
      // Grab missing episodes for a show (all seasons) or a single season.
      // Computes the episode IDs Sonarr is missing (and that are monitored),
      // then fires EpisodeSearch with those IDs so only the gaps are fetched.
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const body = await readBody(req);
      const showTitle = (body.show || '').trim();
      const season = body.season !== undefined && body.season !== null && body.season !== '' ? Number(body.season) : null;
      if (!showTitle) return send(res, 400, { error: 'show is required' });
      try {
        // Find the series in Sonarr (exact then fuzzy, same matching as shows/status).
        const series = await arr.sonarrSeries();
        let rec = null;
        const want = showTitle.toLowerCase();
        for (const s of series) if ((s.title || '').toLowerCase() === want) { rec = s; break; }
        if (!rec) {
          const norm = normalizeTitle(showTitle);
          for (const s of series) {
            const t = normalizeTitle(s.title || '');
            const folder = s.path ? normalizeTitle(s.path.split('/').pop() || '') : '';
            if (t === norm || (folder && folder === norm)) { rec = s; break; }
          }
        }
        if (!rec) return send(res, 200, { matched: false, reason: `No Sonarr series found for "${showTitle}"` });
        // Sonarr's own view of which episodes lack a file.
        const epRes = await arr.arrFetch('sonarr', `/api/v3/episode?seriesId=${rec.id}`);
        if (!epRes.ok) return send(res, 502, { matched: true, seriesId: rec.id, error: `episode lookup failed (${epRes.status})` });
        const eps = await epRes.json();
        const list = Array.isArray(eps) ? eps : [];
        const missing = list.filter((e) => !e.hasFile && e.monitored !== false && (season === null || e.seasonNumber === season));
        if (!missing.length) {
          return send(res, 200, { matched: true, seriesId: rec.id, seriesTitle: rec.title, season, grabbed: 0, episodeIds: [], message: season === null ? 'No missing episodes for this show' : `Season ${season} has no missing episodes` });
        }
        const episodeIds = missing.map((e) => e.id);
        const cmdRes = await arr.arrFetch('sonarr', '/api/v3/command', {
          method: 'POST',
          body: JSON.stringify({ name: 'EpisodeSearch', seriesId: rec.id, episodeIds }),
        });
        const cmdText = await cmdRes.text();
        let cmd = null;
        try { cmd = JSON.parse(cmdText); } catch { /* keep raw */ }
        if (!cmdRes.ok) return send(res, cmdRes.status, { matched: true, seriesId: rec.id, seriesTitle: rec.title, season, grabbed: 0, error: `Sonarr rejected the search (${cmdRes.status})`, detail: cmdText.slice(0, 300) });
        return send(res, 200, {
          matched: true, seriesId: rec.id, seriesTitle: rec.title, season,
          grabbed: episodeIds.length, episodeIds,
          commandId: cmd && cmd.id ? cmd.id : null,
          message: `Queued ${episodeIds.length} episode(s) for ${rec.title}${season === null ? '' : ` (season ${season})`}`,
        });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }

    if (p === '/api/arr/lookup-add' && req.method === 'POST') {
      // One-shot: find a missing item in its owning *arr app and add it there.
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const body = await readBody(req);
      const id = body.id;
      if (!id) return send(res, 400, { error: 'id is required' });
      if (!state.result) await rescan();
      const item = state.result.items.find((i) => i.id === id);
      if (!item) return send(res, 404, { error: 'item not found' });
      const match = await arr.findArrRecord(cfg, item);
      if (!match.matched) return send(res, 200, { matched: false, reason: match.reason });
      const r = match.record;
      const payload = { title: r.title, year: r.year, tmdbId: r.tmdbId, rootFolderPath: body.rootFolderPath || null, monitored: body.monitored !== false };
      try {
        const res = await arr.arrFetch(match.app, match.app === 'radarr' ? '/api/v3/movie' : '/api/v3/series', { method: 'POST', body: JSON.stringify(payload) });
        const text = await res.text();
        if (!res.ok) return send(res, res.status, { matched: true, app: match.app, record: r, added: false, status: res.status, detail: text.slice(0, 500) });
        return send(res, 200, { matched: true, app: match.app, record: r, added: true, response: JSON.parse(text) });
      } catch (err) {
        return send(res, 502, { matched: true, app: match.app, record: r, added: false, error: err.message });
      }
    }

    if (p === '/api/untagged') {
      if (!state.result) return send(res, 200, { items: [], total: 0 });
      let items = state.result.items.filter((i) => i.hasUntaggedSubtitles);
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      if (q) items = items.filter((i) => (i.displayTitle || '').toLowerCase().includes(q) || (i.relPath || '').toLowerCase().includes(q));
      const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit') || 500)));
      const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
      return send(res, 200, {
        items: items.slice(offset, offset + limit).map((i) => ({
          id: i.id, title: i.displayTitle, library: i.library, libraryType: i.libraryType,
          year: i.year || null, path: i.relPath,
          untaggedFiles: (i.subtitles || []).filter((s) => s.untagged).map((s) => s.file),
        })),
        total: items.length,
      });
    }

    if (p === '/api/bazarr/progress') {
      await pollBazarrProgress();
      return send(res, 200, { ...bazarrProgress, enabled: bazarrInfo.enabled });
    }

    if (p === '/api/db/stats') {
      if (!db) return send(res, 200, { available: false });
      return send(res, 200, { available: true, stats: dbStore.dbStats(db) });
    }

    if (p === '/api/db/vacuum' && req.method === 'POST') {
      if (!db) return send(res, 400, { error: 'No database configured' });
      try {
        const before = dbStore.dbStats(db).sizeBytes;
        db.exec('VACUUM');
        const after = dbStore.dbStats(db).sizeBytes;
        console.log(`VACUUM complete: ${(before / 1024 / 1024).toFixed(1)} MB -> ${(after / 1024 / 1024).toFixed(1)} MB`);
        return send(res, 200, { ok: true, beforeBytes: before, afterBytes: after, savedBytes: before - after });
      } catch (err) {
        logError('EDB004', err.message, { stage: 'vacuum' });
        return send(res, 500, { error: err.message });
      }
    }

    if (p === '/api/db/prune' && req.method === 'POST') {
      if (!db) return send(res, 400, { error: 'No database configured' });
      const body = await readBody(req);
      const keep = Math.max(1, Math.min(1000, Number(body.keep) || cfg.keepScans || 30));
      try {
        const before = dbStore.dbStats(db).scans;
        dbStore.pruneScans(db, keep);
        const after = dbStore.dbStats(db).scans;
        console.log(`Pruned scans: ${before} -> ${after} (kept ${keep})`);
        return send(res, 200, { ok: true, before, after, kept: keep });
      } catch (err) {
        logError('EDB005', err.message, { stage: 'prune' });
        return send(res, 500, { error: err.message });
      }
    }

    if (p === '/api/errors') {
      const code = url.searchParams.get('code') || undefined;
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const since = url.searchParams.get('since') || undefined;
      return send(res, 200, {
        stats: getErrorStats(),
        codes: ERROR_CODES,
        errors: getErrors({ code, limit, since }),
      });
    }

    return send(res, 404, { error: `No route for ${p}` });
  } catch (err) {
    logError('EAPI001', err.message, { route: p });
    return send(res, 500, { error: err.message });
  }
});

function serveStatic(res, name) {
  const file = path.join(PUBLIC_DIR, name);
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file)) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}

const host = cfg.server.host;
const port = cfg.server.port;
server.listen(port, host, async () => {
  console.log(`Plex subtitle coverage dashboard: http://${host}:${port}`);
  console.log(`Config: ${cfg.configPath}`);
  for (const lib of cfg.libraries) console.log(`  library "${lib.name}" -> ${lib.path} (requires ${lib.requiredLanguages.map(displayName).join(', ')})`);
  // Start scan in background so server responds immediately
  startScheduler();
  rescan().then(() => {
    const s = state.result && state.result.summary;
    if (s) console.log(`First scan: ${s.ok}/${s.total} covered (${s.coveragePct}%), ${s.missing} missing everything, ${s.partial} partial`);
  }).catch(err => {
    logError('ESNC001', err.message, { stage: 'startup' });
    console.error(`Background scan failed: ${err.message}`);
  });
  if (db) {
    const st = dbStore.dbStats(db);
    const trend = dbStore.coverageTrend(db);
    console.log(`Database: ${st.file} (${st.scans} scans, ${st.items} item rows, ${(st.sizeBytes / 1024 / 1024).toFixed(1)} MB)`);
    if (trend && trend.deltaPct !== null) {
      console.log(`Coverage vs previous scan: ${trend.previous.coverage_pct}% -> ${trend.latest.coverage_pct}% (${trend.deltaPct > 0 ? '+' : ''}${trend.deltaPct} pts, ${trend.deltaOk > 0 ? '+' : ''}${trend.deltaOk} items)`);
    }
  } else {
    console.log('Database disabled (config.database is empty) — history is not recorded.');
  }
});
