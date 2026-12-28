'use strict';

/**
 * SQLite storage for scan history (Node's built-in node:sqlite — no npm packages).
 *
 * scans   one row per scan run
 * items   one row per video found in that scan
 * item_lang  required/present/missing languages per item (queryable without JSON parsing)
 * downloads  one row per downloader attempt
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS scans (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    TEXT NOT NULL,
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  total         INTEGER NOT NULL DEFAULT 0,
  ok            INTEGER NOT NULL DEFAULT 0,
  partial       INTEGER NOT NULL DEFAULT 0,
  missing       INTEGER NOT NULL DEFAULT 0,
  coverage_pct  REAL NOT NULL DEFAULT 0,
  libraries_json TEXT,
  warnings_json  TEXT
);

CREATE TABLE IF NOT EXISTS items (
  scan_id       INTEGER NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
  item_id       TEXT NOT NULL,
  library       TEXT NOT NULL,
  library_type  TEXT,
  type          TEXT,
  show          TEXT,
  title         TEXT,
  year          INTEGER,
  season        INTEGER,
  episode       INTEGER,
  path          TEXT NOT NULL,
  rel_path      TEXT,
  filename      TEXT,
  size_bytes    INTEGER,
  modified      TEXT,
  status        TEXT NOT NULL,
  subtitles_json TEXT,
  PRIMARY KEY (scan_id, item_id)
);

CREATE TABLE IF NOT EXISTS item_lang (
  scan_id  INTEGER NOT NULL,
  item_id  TEXT NOT NULL,
  code     TEXT NOT NULL,
  kind     TEXT NOT NULL,          -- required | present | missing
  PRIMARY KEY (scan_id, item_id, code, kind)
);

CREATE TABLE IF NOT EXISTS downloads (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id   INTEGER,
  item_id   TEXT NOT NULL,
  ran_at    TEXT NOT NULL,
  ok        INTEGER NOT NULL DEFAULT 0,
  command   TEXT,
  message   TEXT
);

CREATE INDEX IF NOT EXISTS idx_items_scan ON items(scan_id);
CREATE INDEX IF NOT EXISTS idx_items_status ON items(scan_id, status);
CREATE INDEX IF NOT EXISTS idx_items_lib ON items(scan_id, library);
-- queryItems hot paths: title/library sorts and the language-filter join.
-- Measured on a live snapshot (2026-12-28): sort-title 24.8ms->0.9ms,
-- lang-filter 52.7ms->2.2ms, library-sort 2.7ms->0.8ms; build cost ~3s total.
CREATE INDEX IF NOT EXISTS idx_items_scan_title ON items(scan_id, title);
CREATE INDEX IF NOT EXISTS idx_items_scan_lib_title ON items(scan_id, library, title);
CREATE INDEX IF NOT EXISTS idx_lang_lookup ON item_lang(scan_id, kind, code);
CREATE INDEX IF NOT EXISTS idx_dl_item ON downloads(item_id);
CREATE INDEX IF NOT EXISTS idx_dl_scan ON downloads(scan_id);
CREATE INDEX IF NOT EXISTS idx_dl_ran ON downloads(ran_at, ok);
`;

function openDb(cfg) {
  const file = cfg.database ? path.resolve(cfg.root, cfg.database) : null;
  if (!file) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  db.file = file;
  return db;
}

const json = (v) => JSON.stringify(v === undefined ? null : v);
const num = (v) => (v === undefined || v === null ? null : Number(v));

/** Store one scan result and all of its items. Returns the scan row id. */
function saveScan(db, result, { durationMs = 0, startedAt } = {}) {
  if (!db || !result) return null;
  const started = startedAt || result.startedAt || new Date().toISOString();
  const info = db.prepare(`INSERT INTO scans (started_at, duration_ms, total, ok, partial, missing, coverage_pct, libraries_json, warnings_json)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    started, Math.round(durationMs),
    result.summary.total, result.summary.ok, result.summary.partial, result.summary.missing,
    result.summary.coveragePct, json(result.libraries), json(result.warnings),
  );
  const scanId = Number(info.lastInsertRowid);

  const insItem = db.prepare(`INSERT INTO items (scan_id, item_id, library, library_type, type, show, title, year, season, episode,
                                                 path, rel_path, filename, size_bytes, modified, status, subtitles_json)
                              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insLang = db.prepare('INSERT OR REPLACE INTO item_lang (scan_id, item_id, code, kind) VALUES (?, ?, ?, ?)');

  db.exec('BEGIN');
  try {
    for (const it of result.items) {
      insItem.run(
        scanId, it.id, it.library, it.libraryType, it.type, it.show, it.title,
        num(it.year), num(it.season), num(it.episode), it.path, it.relPath, it.filename,
        num(it.size), it.modified, it.status, json(it.subtitles),
      );
      for (const code of it.requiredLanguages) insLang.run(scanId, it.id, code, 'required');
      for (const code of it.presentLanguages) insLang.run(scanId, it.id, code, 'present');
      for (const code of it.missingLanguages) insLang.run(scanId, it.id, code, 'missing');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return scanId;
}

function recordDownloads(db, scanId, results) {
  if (!db || !Array.isArray(results)) return 0;
  const ins = db.prepare('INSERT INTO downloads (scan_id, item_id, ran_at, ok, command, message) VALUES (?, ?, ?, ?, ?, ?)');
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const r of results) {
      ins.run(scanId, r.id || r.item_id || '', r.ranAt || new Date().toISOString(), r.ok ? 1 : 0, r.command || r.planned || null, r.message || null);
      n++;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return n;
}

function listScans(db, limit = 20) {
  if (!db) return [];
  return db.prepare(`SELECT id, started_at, duration_ms, total, ok, partial, missing, coverage_pct
                     FROM scans ORDER BY id DESC LIMIT ?`).all(limit);
}

/** Coverage of the newest scan vs the one before it. */
function coverageTrend(db) {
  const scans = listScans(db, 2);
  if (!scans.length) return null;
  const latest = scans[0];
  const prev = scans[1];
  return {
    latest,
    previous: prev || null,
    deltaPct: prev ? Math.round((latest.coverage_pct - prev.coverage_pct) * 10) / 10 : null,
    deltaOk: prev ? latest.ok - prev.ok : null,
  };
}

/** SQL-side filtering, mostly for looking at an older scan than the live one. */
function queryItems(db, opts = {}) {
  if (!db) return { items: [], total: 0 };
  const scanId = opts.scanId || (db.prepare('SELECT id FROM scans ORDER BY id DESC LIMIT 1').get() || {}).id;
  if (!scanId) return { items: [], total: 0 };

  const where = ['i.scan_id = ?'];
  const params = [scanId];
  if (opts.status && opts.status !== 'all') { where.push('i.status = ?'); params.push(opts.status); }
  if (opts.library && opts.library !== 'all') { where.push('i.library = ?'); params.push(opts.library); }
  if (opts.type && opts.type !== 'all') { where.push('i.type = ?'); params.push(opts.type); }
  if (opts.q) {
    where.push('(i.title LIKE ? OR i.show LIKE ? OR i.filename LIKE ? OR i.rel_path LIKE ?)');
    const like = `%${opts.q}%`;
    params.push(like, like, like, like);
  }
  let join = '';
  if (opts.lang && opts.lang !== 'all') {
    join = 'JOIN item_lang l ON l.scan_id = i.scan_id AND l.item_id = i.item_id AND l.kind = \'missing\' AND l.code = ?';
    params.unshift(opts.lang);
  }
  const sortMap = {
    priority: 'CASE i.status WHEN \'missing\' THEN 0 WHEN \'partial\' THEN 1 ELSE 2 END, i.library, i.title',
    title: 'i.title',
    library: 'i.library, i.title',
  };
  const sort = sortMap[opts.sort] || sortMap.priority;
  const limit = Math.min(2000, Math.max(1, Number(opts.limit || 200)));
  const offset = Math.max(0, Number(opts.offset || 0));

  const total = db.prepare(`SELECT COUNT(*) AS n FROM items i ${join} WHERE ${where.join(' AND ')}`).get(...params).n;
  const rows = db.prepare(`SELECT i.* FROM items i ${join} WHERE ${where.join(' AND ')} ORDER BY ${sort} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { scanId, items: rows.map(hydrateItem), total };
}

function hydrateItem(row) {
  return {
    id: row.item_id,
    library: row.library,
    libraryType: row.library_type,
    type: row.type,
    show: row.show,
    title: row.title,
    displayTitle: row.title,
    year: row.year,
    season: row.season,
    episode: row.episode,
    path: row.path,
    relPath: row.rel_path,
    filename: row.filename,
    size: row.size_bytes,
    modified: row.modified,
    status: row.status,
    subtitles: JSON.parse(row.subtitles_json || '[]'),
  };
}

/** Languages that are missing most often, across the newest scan. */
function missingLanguageBreakdown(db) {
  if (!db) return [];
  const scanId = (db.prepare('SELECT id FROM scans ORDER BY id DESC LIMIT 1').get() || {}).id;
  if (!scanId) return [];
  return db.prepare(`SELECT code, COUNT(*) AS missing FROM item_lang WHERE scan_id = ? AND kind = 'missing'
                     GROUP BY code ORDER BY missing DESC`).all(scanId);
}

/** How many times each language has ever been missing, per scan (for a trend chart later). */
function languageHistory(db, limit = 12) {
  if (!db) return [];
  return db.prepare(`SELECT s.id AS scan_id, s.started_at, l.code, COUNT(*) AS missing
                     FROM scans s JOIN item_lang l ON l.scan_id = s.id AND l.kind = 'missing'
                     WHERE s.id IN (SELECT id FROM scans ORDER BY id DESC LIMIT ?)
                     GROUP BY s.id, l.code ORDER BY s.id DESC, missing DESC`).all(limit);
}

/** Item ids that Bazarr was triggered for within the last `hours` hours (ok attempts).
 *  Used by the fetch cooldown so scheduled runs don't re-trigger the same titles forever. */
function recentlyTriggeredItemIds(db, hours = 24) {
  if (!db) return new Set();
  const h = Math.max(1, Math.floor(Number(hours) || 24));
  const rows = db
    .prepare(
      "SELECT DISTINCT item_id FROM downloads WHERE ok = 1 AND ran_at >= datetime('now', ?)"
    )
    .all(`-${h} hours`);
  return new Set(rows.map((r) => r.item_id));
}

/** Keep the database small: delete scans older than the newest N. */
function pruneScans(db, keep = 30) {
  if (!db) return 0;
  const doomed = db.prepare('SELECT id FROM scans ORDER BY id DESC LIMIT -1 OFFSET ?').all(keep).map((r) => r.id);
  if (!doomed.length) return 0;
  const del = db.prepare('DELETE FROM scans WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const id of doomed) del.run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  db.exec('DELETE FROM item_lang WHERE scan_id NOT IN (SELECT id FROM scans)');
  db.exec('DELETE FROM items WHERE scan_id NOT IN (SELECT id FROM scans)');
  db.exec('DELETE FROM downloads WHERE scan_id NOT IN (SELECT id FROM scans)');
  return doomed.length;
}

function dbStats(db) {
  if (!db) return null;
  const scans = db.prepare('SELECT COUNT(*) AS n FROM scans').get().n;
  const items = db.prepare('SELECT COUNT(*) AS n FROM items').get().n;
  const downloads = db.prepare('SELECT COUNT(*) AS n FROM downloads').get().n;
  let itemLang = 0;
  try { itemLang = db.prepare('SELECT COUNT(*) AS n FROM item_lang').get().n; } catch { /* table optional */ }
  const sizeBytes = fs.existsSync(db.file) ? fs.statSync(db.file).size : 0;
  return { file: db.file, scans, items, downloads, itemLang, sizeBytes };
}

module.exports = {
  openDb,
  saveScan,
  recordDownloads,
  recentlyTriggeredItemIds,
  listScans,
  coverageTrend,
  queryItems,
  hydrateItem,
  missingLanguageBreakdown,
  languageHistory,
  pruneScans,
  dbStats,
};
