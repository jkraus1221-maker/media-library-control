'use strict';

/** Local dashboard: http://127.0.0.1:4311 — scan status, filters, exports, downloader handoff. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { loadConfig, scanAll, displayName, addLibrary, saveConfig } = require('./src/scan');
const { toCsv, missingManifest } = require('./src/export');
const { downloadForItems } = require('./src/download');
const dbStore = require('./src/db');
const arr = require('./src/arr');
const bazarr = require('./src/bazarr');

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
const cfg = loadConfig(configPath);
const db = dbStore.openDb(cfg);
const arrInfo = arr.init(cfg);
const bazarrInfo = bazarr.init(cfg);
let bazarrIndex = null;
let bazarrLastSync = null;

let state = {
  result: null,
  scanning: false,
  lastScanAt: null,
  lastScanMs: 0,
  lastScanId: null,
  lastDownloadAt: null,
  lastDownloadResults: null,
  errors: [],
  progress: null,
  log: [],
};

function noteProgress(p) {
  state.progress = p;
  state.log.push(`${new Date().toLocaleTimeString()} ${p.message}`);
  if (state.log.length > 25) state.log.shift();
  console.log(`  … ${p.message}`);
}

async function rescan() {
  if (state.scanning) return state.result;
  state.scanning = true;
  state.progress = { phase: 'start', message: 'Scan started' };
  const started = Date.now();
  try {
    const startedAt = new Date().toISOString();
    state.result = await scanAll(cfg, { onProgress: noteProgress });
    
    state.lastScanAt = startedAt;
    state.lastScanMs = Date.now() - started;
    state.errors = [];
    if (db) {
      try {
        state.lastScanId = dbStore.saveScan(db, state.result, { durationMs: state.lastScanMs, startedAt });
        dbStore.pruneScans(db, cfg.keepScans);
      } catch (err) {
        state.errors.push(`Could not save scan to database: ${err.message}`);
      }
    }
    state.progress = { phase: 'done', message: `Scan finished in ${(state.lastScanMs / 1000).toFixed(1)}s` };
  } catch (err) {
    state.errors.push(`Scan failed: ${err.message}`);
    state.progress = { phase: 'error', message: err.message };
  } finally {
    state.scanning = false;
  }
  return state.result;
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
    downloader: { command: cfg.downloader.command, dryRun: cfg.downloader.dryRun !== false },
    reportsDir: cfg.reportsDir,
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (p === '/' ) return serveStatic(res, 'index.html');
    if (p === '/app.js' || p === '/style.css') return serveStatic(res, p.slice(1));

    if (p === '/api/health') return send(res, 200, { ok: true, scanning: state.scanning });

    if (p === '/api/config') return send(res, 200, publicConfig());

    if (p === '/api/state') {
      return send(res, 200, {
        scanning: state.scanning,
        lastScanAt: state.lastScanAt,
        lastScanMs: state.lastScanMs,
        errors: state.errors,
        progress: state.progress,
        log: state.log,
        libraries: publicConfig().libraries,
        warnings: state.result ? state.result.warnings : [],
        summary: state.result ? state.result.summary : null,
        download: state.lastDownloadResults ? { at: state.lastDownloadAt, results: state.lastDownloadResults } : null,
      });
    }

    if (p === '/api/libraries' && req.method === 'GET') {
      return send(res, 200, { libraries: publicConfig().libraries });
    }

    if (p === '/api/libraries' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const lib = addLibrary(cfg, {
          path: body.path, name: body.name, type: body.type,
          languages: body.languages, optional: body.optional,
          probeEmbedded: body.probeEmbedded,
        });
        if (body.save) saveConfig(cfg);
        await rescan();
        return send(res, 200, {
          added: { name: lib.name, type: lib.type, path: lib.path, requiredLanguages: lib.requiredLanguages },
          saved: !!body.save,
          summary: state.result ? state.result.summary : null,
          warnings: state.result ? state.result.warnings : [],
        });
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
    }

    if (p === '/api/libraries/remove' && req.method === 'POST') {
      const body = await readBody(req);
      const before = cfg.libraries.length;
      cfg.libraries = cfg.libraries.filter((l) => l.path !== body.path && l.name !== body.name);
      if (body.save) saveConfig(cfg);
      await rescan();
      return send(res, 200, {
        removed: before - cfg.libraries.length,
        saved: !!body.save,
        libraries: publicConfig().libraries,
        summary: state.result ? state.result.summary : null,
      });
    }

    // ---- Bazarr (English-only subtitle fetching) ----

    if (p === '/api/bazarr/status') {
      const st = await bazarr.systemStatus();
      const c = bazarr.bazarrCfg(cfg);
      return send(res, 200, { ...st, configured: c.enabled, url: c.url, keySet: !!bazarr.bazarrKey(), index: bazarrIndex ? { episodes: bazarrIndex.epWantedCount, wantedMovies: bazarrIndex.mvWantedCount, lastSync: bazarrLastSync } : null });
    }

    if (p === '/api/bazarr/index' && req.method === 'GET') {
      if (!bazarrIndex) return send(res, 400, { error: 'Index not built yet. POST /api/bazarr/sync to build it.' });
      return send(res, 200, {
        episodes: bazarrIndex.epWantedCount,
        wantedMovies: bazarrIndex.mvWantedCount,
        wantedMoviesRec: bazarrIndex.wantedMoviesRec,
        lastSync: bazarrLastSync,
      });
    }

    if (p === '/api/bazarr/sync' && req.method === 'POST') {
      try {
        bazarrIndex = await bazarr.buildIndex();
        bazarrLastSync = new Date().toISOString();
        return send(res, 200, { ok: true, episodes: bazarrIndex.epWantedCount, wantedMovies: bazarrIndex.mvWantedCount, at: bazarrLastSync });
      } catch (err) {
        return send(res, 502, { error: `Bazarr sync failed: ${err.message}` });
      }
    }

    if (p === '/api/bazarr/match' && req.method === 'POST') {
      // { itemIds: [...] } -> how each library item maps onto Bazarr
      if (!bazarrIndex) return send(res, 400, { error: 'Index not built yet. POST /api/bazarr/sync first.' });
      const body = await readBody(req);
      const ids = new Set((body.itemIds || []));
      const out = [];
      for (const it of (state.result?.items || [])) {
        if (!ids.has(it.id)) continue;
        const m = bazarr.matchItem(bazarrIndex, it);
        out.push({ id: it.id, title: it.title, matched: m.matched, kind: m.kind || null, episodeId: m.episodeId ?? null, movieId: m.movieId ?? null, reason: m.reason || null });
      }
      return send(res, 200, { matches: out, matched: out.filter((o) => o.matched).length, total: out.length });
    }

    if (p === '/api/bazarr/download' && req.method === 'POST') {
      // { itemIds: [...], all?: bool } -> push English sub downloads to Bazarr for matched items
      if (!bazarrIndex) return send(res, 400, { error: 'Index not built yet. POST /api/bazarr/sync first.' });
      const body = await readBody(req);
      const all = !!body.all;
      const ids = new Set(body.itemIds || []);
      const items = (state.result?.items || []).filter((it) => {
        const missingEng = (it.requiredLanguages || []).includes('eng') && !(it.presentLanguages || []).includes('eng');
        if (all) return missingEng;
        return ids.has(it.id) && missingEng;
      });
      const results = [];
      for (const it of items) {
        const m = bazarr.matchItem(bazarrIndex, it);
        if (!m.matched) { results.push({ id: it.id, title: it.title, ok: false, message: m.reason }); continue; }
        try {
          const r = await bazarr.download(m);
          results.push({ id: it.id, title: it.title, ok: r.ok, kind: m.kind, episodeId: m.episodeId ?? null, movieId: m.movieId ?? null, status: r.status, message: r.ok ? 'queued in Bazarr (English)' : `Bazarr returned ${r.status}` });
        } catch (err) {
          results.push({ id: it.id, title: it.title, ok: false, message: err.message });
        }
      }
      state.lastDownloadResults = results;
      state.lastDownloadAt = new Date().toISOString();
      if (db && state.lastScanId) { try { dbStore.recordDownloads(db, state.lastScanId, results.map((r) => ({ id: r.id, ok: r.ok, command: r.kind ? `bazarr:${r.kind}:${r.episodeId ?? r.movieId}` : 'bazarr', message: r.message }))); } catch {} }
      return send(res, 200, { ok: results.every((r) => r.ok), sent: results.filter((r) => r.ok).length, results });
    }

    if (p === '/api/scan' && req.method === 'POST') {
      await rescan();
      return send(res, 200, { summary: state.result ? state.result.summary : null, warnings: state.result ? state.result.warnings : [] });
    }

    if (p === '/api/items') {
      if (!state.result) await rescan();
      return send(res, 200, filteredItems(Object.fromEntries(url.searchParams)));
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

    if (p === '/api/export/missing.csv' || p === '/api/export/all.csv') {
      if (!state.result) await rescan();
      const items = p.endsWith('missing.csv')
        ? state.result.items.filter((i) => i.missingLanguages.length > 0)
        : state.result.items;
      return send(res, 200, toCsv(items), {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${p.split('/').pop()}"`,
      });
    }

    if (p === '/api/export/missing.json') {
      if (!state.result) await rescan();
      const manifest = missingManifest(state.result);
      return send(res, 200, JSON.stringify(manifest, null, 2), {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="missing.json"',
      });
    }

    if (p === '/api/download' && req.method === 'POST') {
      const body = await readBody(req);
      if (!state.result) await rescan();
      const ids = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids) : null;
      const targets = state.result.items.filter((i) =>
        i.missingLanguages.length > 0 && (!ids || ids.has(i.id)));
      const out = await downloadForItems(cfg, targets);
      state.lastDownloadAt = new Date().toISOString();
      state.lastDownloadResults = out.results;
      if (db && out.results && out.results.length) {
        try { dbStore.recordDownloads(db, state.lastScanId, out.results); } catch (err) { state.errors.push(`Could not log downloads: ${err.message}`); }
      }
      return send(res, 200, out);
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

    if (p === '/api/reports' && req.method === 'POST') {
      if (!state.result) await rescan();
      const { writeReports } = require('./src/export');
      return send(res, 200, writeReports(state.result, cfg));
    }

    // ---------- *arr integration ----------
    if (p === '/api/arr/status') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const apps = ['sonarr', 'radarr', 'sabnzbd'];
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

    if (p === '/api/arr/lookup' && req.method === 'GET') {
      if (!arrInfo.enabled) return send(res, 200, { enabled: false });
      const app = url.searchParams.get('app') || 'radarr';
      const term = url.searchParams.get('term') || '';
      if (!term) return send(res, 400, { error: 'term is required' });
      try {
        const results = await arr.lookup(app, term);
        const list = Array.isArray(results) ? results : (results && results.records) || [];
        return send(res, 200, { app, results: list.slice(0, 10).map((r) => ({ id: r.id, title: r.title, year: r.year || null, tmdbId: r.tmdbId || null, path: r.path || null })) });
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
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
      try {
        const res = await arr.arrFetch(app, app === 'radarr' ? '/api/v3/movie' : '/api/v3/series', { method: 'POST', body: JSON.stringify(payload) });
        const text = await res.text();
        if (!res.ok) return send(res, res.status, { error: `${app} rejected the add (${res.status})`, detail: text.slice(0, 500) });
        return send(res, 200, { added: true, app, response: JSON.parse(text) });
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

    return send(res, 404, { error: `No route for ${p}` });
  } catch (err) {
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
  if (cfg.downloader.dryRun !== false) {
    console.log('Downloader is in DRY RUN mode (downloader.dryRun: true). Set it to false to actually invoke it.');
  }
  await rescan();
  const s = state.result && state.result.summary;
  if (s) console.log(`First scan: ${s.ok}/${s.total} covered (${s.coveragePct}%), ${s.missing} missing everything, ${s.partial} partial`);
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
