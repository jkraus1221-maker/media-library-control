#!/usr/bin/env node
'use strict';

/**
 * MCP server for Media Library Control
 * Exposes the app's API as MCP tools for Hermes integration.
 * Auto-starts the app server if it isn't already running.
 */

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

const REPO_DIR = __dirname;
const API_BASE = process.env.MLC_API_BASE || 'http://localhost:4311';
const APP_PORT = Number(new URL(API_BASE).port || 4311);
const ENV_FILE = process.env.MLC_ENV_FILE || '/home/chuck/.hermes/profiles/bobby/.env';
const LOG_FILE = path.join(REPO_DIR, 'data', 'mcp-app-server.log');

// --- app auto-start -------------------------------------------------------

function loadEnvFile(file) {
  const env = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      env[m[1]] = v;
    }
  } catch { /* missing env file is fine; keys may already be in process.env */ }
  return env;
}

function isUp(timeoutMs = 1500) {
  return new Promise((resolve) => {
    let host;
    try { host = new URL(API_BASE).hostname; } catch { host = '127.0.0.1'; }
    const sock = net.connect(APP_PORT, host);
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => done(true));
    sock.on('timeout', () => done(false));
    sock.on('error', () => done(false));
  });
}

async function waitForUp(deadlineMs = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadlineMs) {
    if (await isUp()) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

let starting = null;

async function ensureApp() {
  if (await isUp()) return;
  if (!starting) {
    starting = (async () => {
      const env = { ...process.env, ...loadEnvFile(ENV_FILE) };
      const out = fs.openSync(LOG_FILE, 'a');
      const child = spawn(process.execPath, ['server.js'], {
        cwd: REPO_DIR,
        detached: true,
        stdio: ['ignore', out, out],
        env,
      });
      child.unref();
      fs.closeSync(out);
      console.error(`[mlc-mcp] app server not running - spawned it (pid ${child.pid}), log: ${LOG_FILE}`);
      const ok = await waitForUp();
      if (!ok) throw new Error(`App server did not come up within 90s - see ${LOG_FILE}`);
      console.error('[mlc-mcp] app server is up');
    })().finally(() => { starting = null; });
  }
  return starting;
}

// --- HTTP helper ----------------------------------------------------------

async function apiCall(endpoint, method = 'GET', body = null) {
  await ensureApp();
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, API_BASE);
    const options = {
      method,
      headers: { 'Content-Type': 'application/json' },
    };
    if (body) options.body = JSON.stringify(body);

    const req = http.request(url, options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve(data);
        }
      });
    });

    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// --- MCP server -----------------------------------------------------------

const server = new Server(
  { name: 'media-library-control', version: '1.1.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'get_status',
        description: 'Get current scan status, coverage, and progress information',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'scan_libraries',
        description: 'Trigger a scan of media libraries',
        inputSchema: {
          type: 'object',
          properties: {
            libraryType: {
              type: 'string',
              enum: ['movie', 'show', 'all'],
              description: 'Filter by library type',
            },
            fetchSubtitles: {
              type: 'boolean',
              description: 'Also fetch missing subtitles from Bazarr',
            },
          },
        },
      },
      {
        name: 'get_schedule',
        description: 'Get auto-sync schedule configuration and status',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'update_schedule',
        description: 'Update auto-sync schedule settings',
        inputSchema: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: 'Enable or disable auto-sync' },
            intervalHours: { type: 'number', description: 'Sync interval in hours (1-720)' },
          },
        },
      },
      {
        name: 'run_scheduled_sync',
        description: 'Manually trigger the scheduled sync process',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'get_items',
        description: 'Query media items with filters',
        inputSchema: {
          type: 'object',
          properties: {
            status: {
              type: 'string',
              enum: ['all', 'ok', 'partial', 'missing'],
              description: 'Filter by coverage status',
            },
            libraryType: {
              type: 'string',
              enum: ['all', 'movie', 'show'],
              description: 'Filter by library type',
            },
            q: { type: 'string', description: 'Search query' },
            limit: { type: 'number', description: 'Maximum items to return (default 200)' },
            offset: { type: 'number', description: 'Offset for pagination' },
          },
        },
      },
      {
        name: 'get_history',
        description: 'Get scan history and coverage trends',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Number of recent scans to return (default 20)' },
          },
        },
      },
      {
        name: 'list_libraries',
        description: 'List configured media libraries',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'add_library',
        description: 'Add a new media library',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File system path to the library' },
            name: { type: 'string', description: 'Display name for the library' },
            type: { type: 'string', enum: ['movie', 'show'], description: 'Library type' },
            save: { type: 'boolean', description: 'Save to config file (default false)' },
          },
          required: ['path', 'name', 'type'],
        },
      },
      {
        name: 'remove_library',
        description: 'Remove a media library from config',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Library name to remove' },
            path: { type: 'string', description: 'Library path to remove' },
            save: { type: 'boolean', description: 'Save to config file (default false)' },
          },
          required: ['name'],
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case 'get_status': {
        const status = await apiCall('/api/state');
        return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
      }
      case 'scan_libraries': {
        const body = {};
        if (args.libraryType && args.libraryType !== 'all') body.libraryType = args.libraryType;
        if (args.fetchSubtitles) body.fetchSubtitles = true;
        const result = await apiCall('/api/scan', 'POST', body);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'get_schedule': {
        const schedule = await apiCall('/api/schedule');
        return { content: [{ type: 'text', text: JSON.stringify(schedule, null, 2) }] };
      }
      case 'update_schedule': {
        const body = {};
        if (args.enabled !== undefined) body.enabled = args.enabled;
        if (args.intervalHours !== undefined) body.intervalHours = args.intervalHours;
        const result = await apiCall('/api/schedule', 'POST', body);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'run_scheduled_sync': {
        const result = await apiCall('/api/schedule/run', 'POST');
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'get_items': {
        const params = new URLSearchParams();
        if (args.status) params.set('status', args.status);
        if (args.libraryType) params.set('libraryType', args.libraryType);
        if (args.q) params.set('q', args.q);
        if (args.limit) params.set('limit', args.limit);
        if (args.offset) params.set('offset', args.offset);
        const result = await apiCall(`/api/items?${params}`);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'get_history': {
        const limit = args.limit || 20;
        const result = await apiCall(`/api/history?limit=${limit}`);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'list_libraries': {
        const result = await apiCall('/api/libraries');
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'add_library': {
        const result = await apiCall('/api/libraries', 'POST', args);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      case 'remove_library': {
        const result = await apiCall('/api/libraries/remove', 'POST', args);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Error: ${error.message}` }],
      isError: true,
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Media Library Control MCP server running on stdio');
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
