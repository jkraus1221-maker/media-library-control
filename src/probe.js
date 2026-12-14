'use strict';

/**
 * Detect subtitle tracks embedded inside video containers using ffprobe.
 * Results are cached by path+size+mtime so re-scans are fast.
 */

const fs = require('fs');
const path = require('path');
const { execFile, spawnSync } = require('child_process');
const { resolveLang } = require('./languages');

let ffprobeAvailable = null;

function hasFfprobe(bin = 'ffprobe') {
  if (ffprobeAvailable !== null) return ffprobeAvailable;
  try {
    const res = spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 5000 });
    ffprobeAvailable = res.status === 0;
  } catch {
    ffprobeAvailable = false;
  }
  return ffprobeAvailable;
}

function loadCache(cachePath) {
  if (!cachePath) return { map: new Map(), path: null };
  const abs = path.resolve(cachePath);
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
    for (const [k, v] of Object.entries(raw)) map.set(k, v);
  } catch {
    /* first run or unreadable cache: start empty */
  }
  return { map, path: abs };
}

function saveCache(cache) {
  if (!cache.path) return;
  const obj = Object.fromEntries(cache.map);
  fs.mkdirSync(path.dirname(cache.path), { recursive: true });
  fs.writeFileSync(cache.path, JSON.stringify(obj));
}

function cacheKey(file, stat) {
  return `${file}|${stat.size}|${Math.round(stat.mtimeMs)}`;
}

function probeOne(file, { ffprobeBin = 'ffprobe', timeoutMs = 30000 }) {
  return new Promise((resolve) => {
    const args = [
      '-v', 'error',
      '-print_format', 'json',
      '-show_streams',
      '-show_format',
      '-select_streams', 's',
      file,
    ];
    execFile(ffprobeBin, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      // ffprobe often exits non-zero because of audio/stream decode warnings while still
      // printing valid JSON, so try to use the output before treating it as a failure.
      let parsed = null;
      try {
        parsed = JSON.parse(stdout || '{}');
      } catch {
        parsed = null;
      }
      if (!parsed) {
        resolve({ error: (stderr || (err && err.message) || 'ffprobe failed').trim().split('\n')[0], tracks: [] });
        return;
      }
      const failed = !!err && !(parsed.streams || parsed.format);
      if (failed) {
        resolve({ error: (stderr || err.message || 'ffprobe failed').trim().split('\n')[0], tracks: [] });
        return;
      }
      const tracks = (parsed.streams || []).map((s) => {
        const tags = s.tags || {};
        const rawLang = tags.language || tags['LANGUAGE'] || null;
        return {
          code: resolveLang(rawLang),
          rawLang: rawLang || null,
          title: tags.title || tags.NAME || null,
          codec: s.codec_name || null,
          default: !!(s.disposition && s.disposition.default),
          forced: !!(s.disposition && s.disposition.forced),
        };
      });
      resolve({ error: null, tracks });
    });
  });
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.max(1, Math.min(limit, items.length)); i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/**
 * Probe many video files. Returns Map<file, {tracks, error, cached}>.
 */
async function probeVideos(files, cfg, statFor, onProgress) {
  const out = new Map();
  const cache = loadCache(cfg.probeCache);
  if (!cfg.probeEmbedded) {
    for (const f of files) out.set(f, { tracks: [], error: null, skipped: true });
    return { results: out, cache, available: true };
  }
  if (!hasFfprobe(cfg.ffprobeBin)) {
    for (const f of files) out.set(f, { tracks: [], error: 'ffprobe not found', skipped: true });
    return { results: out, cache, available: false };
  }

  const jobs = [];
  for (const f of files) {
    const stat = statFor ? statFor(f) : null;
    const key = stat ? cacheKey(f, stat) : f;
    if (!cfg.forceProbe && cache.map.has(key)) {
      out.set(f, { ...cache.map.get(key), cached: true });
    } else {
      jobs.push({ file: f, key });
    }
  }

  await mapLimit(jobs, cfg.probeConcurrency, async ({ file, key }) => {
    const probed = await probeOne(file, { ffprobeBin: cfg.ffprobeBin, timeoutMs: cfg.probeTimeoutMs });
    const entry = { tracks: probed.tracks, error: probed.error };
    cache.map.set(key, entry);
    out.set(file, { ...entry, cached: false });
    if (typeof onProgress === 'function') onProgress(file, entry);
  });

  saveCache(cache);
  return { results: out, cache, available: true };
}

module.exports = { probeVideos, probeOne, hasFfprobe, loadCache, saveCache };
