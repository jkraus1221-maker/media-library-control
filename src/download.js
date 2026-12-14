'use strict';

/**
 * Hands missing items to your external subtitle downloader.
 * The command template uses placeholders; dryRun (default) only shows what would run.
 */

const { spawn } = require('child_process');
const path = require('path');
const { displayName } = require('./languages');

const PLACEHOLDERS = [
  '{path}', '{folder}', '{file}', '{filename}', '{title}', '{show}', '{year}',
  '{season}', '{episode}', '{type}', '{library}', '{missing}', '{languages}', '{id}',
];

function shellQuote(value) {
  if (value === null || undefined_ish(value)) return "''";
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function undefined_ish(v) {
  return v === null || v === undefined;
}

function buildCommand(template, item) {
  const map = {
    '{path}': shellQuote(item.path),
    '{folder}': shellQuote(path.dirname(item.path)),
    '{file}': shellQuote(item.path),
    '{filename}': shellQuote(item.filename),
    '{title}': shellQuote(item.show || item.title),
    '{show}': shellQuote(item.show || ''),
    '{year}': shellQuote(item.year ?? ''),
    '{season}': shellQuote(item.season ?? ''),
    '{episode}': shellQuote(item.episode ?? ''),
    '{type}': shellQuote(item.type),
    '{library}': shellQuote(item.library),
    '{missing}': shellQuote(item.missingLanguages.join(',')),
    '{languages}': shellQuote(item.missingLanguages.map((c) => displayName(c)).join(', ')),
    '{id}': shellQuote(item.id),
  };
  let out = template;
  for (const [token, value] of Object.entries(map)) out = out.split(token).join(value);
  return out;
}

function runCommand(command, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], { env: process.env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ ok: false, code: 'timeout', stdout, stderr: stderr + '\nTimed out' });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: 'spawn-error', stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

/**
 * @param {object} cfg loaded config
 * @param {Array} items items with missingLanguages.length > 0
 */
async function downloadForItems(cfg, items) {
  const template = (cfg.downloader && cfg.downloader.command) || '';
  const dryRun = cfg.downloader ? cfg.downloader.dryRun !== false : true;
  const results = [];

  if (!template.trim()) {
    return {
      configured: false,
      dryRun,
      results: items.map((item) => ({
        id: item.id,
        title: item.displayTitle || item.title,
        missing: item.missingLanguages,
        planned: null,
        ran: false,
        ok: false,
        message: 'No downloader.command configured — open reports/missing.json and feed it to your subtitle tool.',
      })),
    };
  }

  const unknown = PLACEHOLDERS.filter((p) => !template.includes(p));
  for (const item of items) {
    const command = buildCommand(template, item);
    if (dryRun) {
      results.push({
        id: item.id, title: item.displayTitle || item.title, missing: item.missingLanguages,
        planned: command, ran: false, ok: true, message: 'dry run', unknownPlaceholders: unknown,
      });
      continue;
    }
    const res = await runCommand(command);
    results.push({
      id: item.id,
      title: item.displayTitle || item.title,
      missing: item.missingLanguages,
      planned: command,
      ran: true,
      ok: res.ok,
      exitCode: res.code,
      stdout: res.stdout.slice(-2000),
      stderr: res.stderr.slice(-2000),
    });
  }
  return { configured: true, dryRun, results };
}

module.exports = { downloadForItems, buildCommand, PLACEHOLDERS };
