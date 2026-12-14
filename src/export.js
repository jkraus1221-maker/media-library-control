'use strict';

/** Report writers: CSV for spreadsheets, JSON manifest for the subtitle downloader. */

const fs = require('fs');
const path = require('path');

const CSV_HEADER = [
  'library', 'type', 'show', 'title', 'year', 'season', 'episode',
  'status', 'missing_languages', 'optional_missing_languages', 'found_languages', 'found_sources',
  'path', 'filename', 'size_bytes', 'modified',
];

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function itemToRow(item) {
  return [
    item.library, item.type, item.show || '', item.title, item.year || '',
    item.season === null ? '' : item.season,
    item.episode === null ? '' : item.episode,
    item.status,
    item.missingLanguages.join('|'),
    item.optionalMissingLanguages.join('|'),
    item.presentLanguages.join('|'),
    [...new Set(item.subtitles.map((s) => s.source))].join('|'),
    item.path, item.filename, item.size, item.modified,
  ].map(csvCell).join(',');
}

function toCsv(items) {
  return [CSV_HEADER.join(','), ...items.map(itemToRow)].join('\r\n') + '\r\n';
}

function missingManifest(result) {
  return {
    generatedAt: result.generatedAt,
    note: 'Items missing at least one required subtitle language.',
    requiredLanguages: Object.keys(result.summary.languages),
    count: result.items.filter((i) => i.missingLanguages.length > 0).length,
    items: result.items
      .filter((i) => i.missingLanguages.length > 0)
      .map((i) => ({
        id: i.id,
        library: i.library,
        type: i.type,
        show: i.show,
        title: i.title,
        year: i.year,
        season: i.season,
        episode: i.episode,
        path: i.path,
        folder: path.dirname(i.path),
        filename: i.filename,
        mediaExtensions: path.extname(i.filename),
        missingLanguages: i.missingLanguages,
        alreadyHave: i.presentLanguages,
      })),
  };
}

function writeReports(result, cfg) {
  const dir = cfg.reportsDir;
  fs.mkdirSync(dir, { recursive: true });
  const stamp = result.generatedAt.replace(/[:.]/g, '-');
  const missing = result.items.filter((i) => i.missingLanguages.length > 0);
  const paths = {
    missingCsv: path.join(dir, 'missing.csv'),
    missingJson: path.join(dir, 'missing.json'),
    fullCsv: path.join(dir, 'all-items.csv'),
    fullJson: path.join(dir, `scan-${stamp}.json`),
  };
  fs.writeFileSync(paths.missingCsv, toCsv(missing));
  fs.writeFileSync(paths.fullCsv, toCsv(result.items));
  fs.writeFileSync(paths.missingJson, JSON.stringify(missingManifest(result), null, 2));
  fs.writeFileSync(paths.fullJson, JSON.stringify(result, null, 2));
  return paths;
}

module.exports = { toCsv, missingManifest, writeReports, CSV_HEADER };
