'use strict';

/** CLI: scan folders, print coverage, write reports, optionally hand items to a downloader. */

const path = require('path');
const { loadConfig, scanAll, displayName, addLibrary, saveConfig } = require('./scan');
const { writeReports, toCsv, missingManifest } = require('./export');
const { downloadForItems } = require('./download');
const dbStore = require('./db');

function parseArgs(argv) {
  const args = {
    config: process.env.SUBTITLES_CONFIG || 'config.json',
    download: false, show: 25, csv: false, forceProbe: false,
    libraries: [], name: null, type: null, languages: null, save: false, noProbe: false, list: false,
    history: false, noDb: false, prune: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' || a === '-c') args.config = argv[++i];
    else if (a === '--download') args.download = true;
    else if (a === '--show') args.show = Number(argv[++i]);
    else if (a === '--csv') args.csv = true;
    else if (a === '--force-probe') args.forceProbe = true;
    else if (a === '--no-probe') args.noProbe = true;
    else if (a === '--library' || a === '-L') args.libraries.push(argv[++i]);
    else if (a === '--name') args.name = argv[++i];
    else if (a === '--type') args.type = argv[++i];
    else if (a === '--languages' || a === '--langs') args.languages = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--save') args.save = true;
    else if (a === '--list') args.list = true;
    else if (a === '--history') args.history = true;
    else if (a === '--no-db') args.noDb = true;
    else if (a === '--prune') args.prune = Number(argv[++i]);
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function bar(pct, width = 22) {
  const filled = Math.round((pct / 100) * width);
  return `[${'#'.repeat(filled)}${'.'.repeat(Math.max(0, width - filled))}] ${pct}%`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node src/cli.js [options]

  --config PATH        config file (default: config.json next to this project)
  -L, --library PATH   scan this folder too (repeatable). Handy for a one-off test:
                         node src/cli.js -L "/mnt/romnas/Plex/Movies" --type movie --languages eng,spa
  --name NAME          name for the folder added with --library (default: folder name)
  --type movie|show    type of the folder added with --library
  --languages LIST     required languages for --library folders, e.g. eng,spa or "English,Spanish"
  --save               write the --library folders into config.json so the dashboard keeps them
  --list               print configured libraries and exit
  --show N             how many problem items to print (default 25, 0 = none)
  --csv                also print the missing list as CSV to stdout
  --download           run config.downloader.command for each item with missing subtitles
  --no-probe           skip ffprobe (sidecar .srt files only — much faster on big libraries)
  --force-probe        ignore the ffprobe cache and re-read every file
  --history            print the stored scan history from data/subtitles.db
  --no-db              do not write this scan to the database
  --prune N            keep only the newest N scans in the database`);
    return;
  }

  const cfg = loadConfig(args.config);
  if (args.forceProbe) cfg.forceProbe = true;
  if (args.noProbe) cfg.probeEmbedded = false;

  for (const p of args.libraries) {
    const lib = addLibrary(cfg, { path: p, name: args.name, type: args.type, languages: args.languages });
    console.log(`Added folder: ${lib.name} (${lib.type}) -> ${lib.path} [requires ${lib.requiredLanguages.join(', ')}]`);
  }
  if (args.libraries.length && args.save) {
    console.log(`Saved to ${saveConfig(cfg)}`);
  }
  if (args.list) {
    for (const lib of cfg.libraries) {
      console.log(`  ${lib.name.padEnd(18)} ${lib.type.padEnd(6)} ${lib.path}  [${lib.requiredLanguages.join(', ')}]`);
    }
    if (!cfg.libraries.length) console.log('  (none configured)');
    return;
  }
  if (!cfg.libraries.length) {
    console.error('No libraries configured. Edit config.json and add at least one library path.');
    process.exitCode = 1;
    return;
  }

  const db = args.noDb ? null : dbStore.openDb(cfg);
  if (args.history) {
    if (!db) { console.error('No database configured (config.database).'); process.exitCode = 1; return; }
    const trend = dbStore.coverageTrend(db);
    console.log(`Database: ${dbStore.dbStats(db).file}`);
    console.log('\nScan history (newest first):');
    for (const s of dbStore.listScans(db, args.show > 0 ? args.show : 20)) {
      console.log(`  #${String(s.id).padEnd(4)} ${s.started_at}  ${String(s.coverage_pct).padStart(5)}%  ok=${String(s.ok).padStart(5)}  partial=${String(s.partial).padStart(5)}  missing=${String(s.missing).padStart(5)}  total=${String(s.total).padStart(5)}  ${(s.duration_ms / 1000).toFixed(1)}s`);
    }
    if (trend && trend.deltaPct !== null) {
      console.log(`\nLatest vs previous: ${trend.previous.coverage_pct}% -> ${trend.latest.coverage_pct}% (${trend.deltaPct > 0 ? '+' : ''}${trend.deltaPct} pts, ${trend.deltaOk > 0 ? '+' : ''}${trend.deltaOk} items now covered)`);
    }
    const breakdown = dbStore.missingLanguageBreakdown(db);
    if (breakdown.length) {
      console.log('\nStill missing, by language (newest scan):');
      for (const b of breakdown) console.log(`  ${displayName(b.code).padEnd(16)} ${b.missing}`);
    }
    db.close();
    return;
  }

  console.log(`Scanning ${cfg.libraries.length} librar${cfg.libraries.length === 1 ? 'y' : 'ies'} (required: ${cfg.libraries.flatMap((l) => l.requiredLanguages).filter((v, i, a) => a.indexOf(v) === i).join(', ')})`);
  const started = Date.now();
  const startedAt = new Date().toISOString();
  const result = await scanAll(cfg, { onProgress: (p) => console.log(`  … ${p.message}`) });
  const ms = Date.now() - started;

  for (const lib of result.libraries) {
    console.log(`\n${lib.name} (${lib.type})  ${lib.path}`);
    console.log(`  ${bar(lib.coveragePct)}  ok=${lib.ok}  partial=${lib.partial}  missing=${lib.missing}  total=${lib.total}`);
    for (const [code, t] of Object.entries(lib.byLanguage)) {
      console.log(`    ${displayName(code).padEnd(14)} present ${t.present} / missing ${t.missing}`);
    }
  }

  const problems = result.items.filter((i) => i.missingLanguages.length > 0);
  if (args.show > 0 && problems.length) {
    console.log(`\nItems missing required subtitles (showing ${Math.min(args.show, problems.length)} of ${problems.length}):`);
    for (const item of problems.slice(0, args.show)) {
      console.log(`  [${item.status.padEnd(7)}] ${item.displayTitle.padEnd(42)} missing: ${item.missingLanguages.map(displayName).join(', ')}`);
      console.log(`             ${item.path}`);
    }
  }

  if (result.warnings.length) {
    console.log(`\nWarnings (${result.warnings.length}):`);
    for (const w of result.warnings.slice(0, 15)) console.log(`  - ${w}`);
  }

  const paths = writeReports(result, cfg);
  console.log(`\nDone in ${(ms / 1000).toFixed(1)}s. Reports written:`);
  for (const [k, p] of Object.entries(paths)) console.log(`  ${k.padEnd(11)} ${p}`);

  let scanId = null;
  if (db) {
    try {
      scanId = dbStore.saveScan(db, result, { durationMs: ms, startedAt });
      const removed = dbStore.pruneScans(db, args.prune || cfg.keepScans);
      const st = dbStore.dbStats(db);
      console.log(`\nSaved scan #${scanId} to ${st.file} (${st.scans} scans, ${st.items} item rows, ${(st.sizeBytes / 1024 / 1024).toFixed(1)} MB${removed ? `, ${removed} old scan(s) pruned` : ''})`);
      const trend = dbStore.coverageTrend(db);
      if (trend && trend.deltaPct !== null) {
        console.log(`Coverage vs previous scan: ${trend.previous.coverage_pct}% -> ${trend.latest.coverage_pct}% (${trend.deltaPct > 0 ? '+' : ''}${trend.deltaPct} pts, ${trend.deltaOk > 0 ? '+' : ''}${trend.deltaOk} items)`);
      }
    } catch (err) {
      console.log(`\nCould not save to database: ${err.message}`);
    }
  }

  console.log(`\nOverall coverage: ${result.summary.ok}/${result.summary.total} (${result.summary.coveragePct}%)`);

  if (args.csv) {
    console.log('\n--- CSV (missing) ---');
    process.stdout.write(toCsv(problems));
  }

  if (args.download) {
    const manifest = missingManifest(result);
    console.log(`\nHanding ${manifest.count} item(s) to the configured downloader:`);
    const out = await downloadForItems(cfg, result.items.filter((i) => i.missingLanguages.length > 0));
    if (!out.configured) {
      console.log('  No downloader.command set in config.json. Set it like:');
      console.log('    "downloader": { "command": "your-subtool --path {path} --languages {missing}", "dryRun": true }');
    }
    for (const r of out.results.slice(0, 20)) {
      const flag = r.ran ? (r.ok ? 'ran  ' : 'FAIL ') : 'plan ';
      console.log(`  [${flag}] ${r.title} -> ${r.planned || r.message}`);
    }
    if (db && out.results.length) {
      try {
        dbStore.recordDownloads(db, scanId, out.results);
        console.log(`  Logged ${out.results.length} downloader attempt(s) in the database.`);
      } catch (err) {
        console.log(`  Could not log downloads: ${err.message}`);
      }
    }
  }

  if (db) db.close();
}

main().catch((err) => {
  console.error(`Scan failed: ${err.message}`);
  process.exitCode = 1;
});
