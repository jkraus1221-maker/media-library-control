'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Error codes and persistent error logging for troubleshooting.
 *
 * Error code format: E{DOMAIN}{NUMBER}
 *   EAPP###  - Application errors (startup, config, etc.)
 *   EDB###   - Database errors
 *   ESNC###  - Scan errors
 *   EBAZ###  - Bazarr integration errors
 *   EARR###  - *arr integration errors
 *   EAPI###  - API/route errors
 *   ESCH###  - Scheduler errors
 */

const ERROR_CODES = {
  // Application
  EAPP001: 'Config file not found or invalid',
  EAPP002: 'Failed to save config',
  EAPP003: 'No libraries configured',
  EAPP004: 'Library type not found',
  EAPP005: 'Server failed to start',

  // Database
  EDB001: 'Database not configured',
  EDB002: 'Failed to open database',
  EDB003: 'Failed to save scan',
  EDB004: 'Failed to query database',
  EDB005: 'Failed to prune old scans',

  // Scan
  ESNC001: 'Scan failed',
  ESNC002: 'Library path not accessible',
  ESNC003: 'No videos found in library',
  ESNC004: 'ffprobe failed',
  ESNC005: 'Scan timed out',

  // Bazarr
  EBAZ001: 'Bazarr integration disabled',
  EBAZ002: 'Cannot reach Bazarr',
  EBAZ003: 'Bazarr returned error status',
  EBAZ004: 'Failed to build Bazarr index',
  EBAZ005: 'No scan result available',

  // *arr
  EARR001: '*arr integration disabled',
  EARR002: 'Cannot reach *arr app',
  EARR003: '*arr app returned error',
  EARR004: 'Item not found in *arr',
  EARR005: 'Failed to add item to *arr',

  // API
  EAPI001: 'Invalid request',
  EAPI002: 'Resource not found',
  EAPI003: 'Scan already running',
  EAPI004: 'Invalid parameters',

  // Scheduler
  ESCH001: 'Scheduler failed',
  ESCH002: 'Invalid schedule interval',
};

const MAX_LOG_ENTRIES = 500;

let errorLog = [];
let lastErrorId = 0;

/**
 * Log an error with a code, message, and optional context.
 * Returns the error entry.
 */
function logError(code, message, context = {}) {
  const entry = {
    id: ++lastErrorId,
    timestamp: new Date().toISOString(),
    code,
    message: String(message),
    description: ERROR_CODES[code] || 'Unknown error',
    context,
  };
  errorLog.unshift(entry);
  if (errorLog.length > MAX_LOG_ENTRIES) errorLog.pop();

  // Also log to console for visibility
  console.error(`[${code}] ${entry.description}: ${message}`);
  if (Object.keys(context).length > 0) {
    console.error(`  Context:`, JSON.stringify(context));
  }

  // Persist to disk so errors survive restarts and can be read without the UI
  try {
    const logFile = process.env.MLC_ERROR_LOG
      || path.join(__dirname, '..', 'data', 'app-errors.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
  } catch { /* never let logging break the app */ }

  return entry;
}

/**
 * Get recent errors, optionally filtered by code prefix.
 */
function getErrors(options = {}) {
  const { code, limit = 50, since } = options;
  let filtered = errorLog;

  if (code) {
    filtered = filtered.filter((e) => e.code.startsWith(code.toUpperCase()));
  }
  if (since) {
    const sinceTime = new Date(since).getTime();
    filtered = filtered.filter((e) => new Date(e.timestamp).getTime() >= sinceTime);
  }

  return filtered.slice(0, limit);
}

/**
 * Clear the error log (useful for testing or resetting).
 */
function clearErrors() {
  errorLog = [];
}

/**
 * Get error log statistics.
 */
function getErrorStats() {
  const byCode = {};
  for (const entry of errorLog) {
    byCode[entry.code] = (byCode[entry.code] || 0) + 1;
  }
  return {
    total: errorLog.length,
    byCode,
    oldest: errorLog.length > 0 ? errorLog[errorLog.length - 1].timestamp : null,
    newest: errorLog.length > 0 ? errorLog[0].timestamp : null,
  };
}

module.exports = {
  ERROR_CODES,
  logError,
  getErrors,
  clearErrors,
  getErrorStats,
};
