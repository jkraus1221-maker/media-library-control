#!/usr/bin/env node
'use strict';

/**
 * MCP server for Media Library Control
 * Exposes the app's API as MCP tools for Hermes integration
 */

const http = require('http');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

const API_BASE = process.env.MLC_API_BASE || 'http://localhost:4311';

// Helper to make HTTP requests to the app's API
async function apiCall(endpoint, method = 'GET', body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, API_BASE);
    const options = {
      method,
      headers: { 'Content-Type': 'application/json' },
    };

    if (body) {
      options.body = JSON.stringify(body);
    }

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

const server = new Server(
  {
    name: 'media-library-control',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// List available tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'get_status',
        description: 'Get current scan status, coverage, and progress information',
        inputSchema: {
          type: 'object',
          properties: {},
        },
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
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'update_schedule',
        description: 'Update auto-sync schedule settings',
        inputSchema: {
          type: 'object',
          properties: {
            enabled: {
              type: 'boolean',
              description: 'Enable or disable auto-sync',
            },
            intervalHours: {
              type: 'number',
              description: 'Sync interval in hours (1-720)',
            },
          },
        },
      },
      {
        name: 'run_scheduled_sync',
        description: 'Manually trigger the scheduled sync process',
        inputSchema: {
          type: 'object',
          properties: {},
        },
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
            q: {
              type: 'string',
              description: 'Search query',
            },
            limit: {
              type: 'number',
              description: 'Maximum items to return (default 200)',
            },
            offset: {
              type: 'number',
              description: 'Offset for pagination',
            },
          },
        },
      },
      {
        name: 'get_history',
        description: 'Get scan history and coverage trends',
        inputSchema: {
          type: 'object',
          properties: {
            limit: {
              type: 'number',
              description: 'Number of recent scans to return (default 20)',
            },
          },
        },
      },
      {
        name: 'list_libraries',
        description: 'List configured media libraries',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'add_library',
        description: 'Add a new media library',
        inputSchema: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'File system path to the library',
            },
            name: {
              type: 'string',
              description: 'Display name for the library',
            },
            type: {
              type: 'string',
              enum: ['movie', 'show'],
              description: 'Library type',
            },
            save: {
              type: 'boolean',
              description: 'Save to config file (default false)',
            },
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
            name: {
              type: 'string',
              description: 'Library name to remove',
            },
            path: {
              type: 'string',
              description: 'Library path to remove',
            },
            save: {
              type: 'boolean',
              description: 'Save to config file (default false)',
            },
          },
          required: ['name'],
        },
      },
    ],
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case 'get_status': {
        const status = await apiCall('/api/state');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(status, null, 2),
            },
          ],
        };
      }

      case 'scan_libraries': {
        const body = {};
        if (args.libraryType && args.libraryType !== 'all') {
          body.libraryType = args.libraryType;
        }
        if (args.fetchSubtitles) {
          body.fetchSubtitles = true;
        }
        const result = await apiCall('/api/scan', 'POST', body);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'get_schedule': {
        const schedule = await apiCall('/api/schedule');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(schedule, null, 2),
            },
          ],
        };
      }

      case 'update_schedule': {
        const body = {};
        if (args.enabled !== undefined) body.enabled = args.enabled;
        if (args.intervalHours !== undefined) body.intervalHours = args.intervalHours;
        const result = await apiCall('/api/schedule', 'POST', body);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'run_scheduled_sync': {
        const result = await apiCall('/api/schedule/run', 'POST');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'get_items': {
        const params = new URLSearchParams();
        if (args.status) params.set('status', args.status);
        if (args.libraryType) params.set('libraryType', args.libraryType);
        if (args.q) params.set('q', args.q);
        if (args.limit) params.set('limit', args.limit);
        if (args.offset) params.set('offset', args.offset);
        const result = await apiCall(`/api/items?${params}`);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'get_history': {
        const limit = args.limit || 20;
        const result = await apiCall(`/api/history?limit=${limit}`);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'list_libraries': {
        const result = await apiCall('/api/libraries');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'add_library': {
        const result = await apiCall('/api/libraries', 'POST', args);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'remove_library': {
        const result = await apiCall('/api/libraries/remove', 'POST', args);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [
        {
          type: 'text',
          text: `Error: ${error.message}`,
        },
      ],
      isError: true,
    };
  }
});

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Media Library Control MCP server running on stdio');
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
