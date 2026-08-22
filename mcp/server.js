'use strict';

/**
 * MCP stdio server for rtk (Model Context Protocol, JSON-RPC 2.0).
 * Newline-delimited JSON over process.stdin/stdout. stderr stays free for logs.
 *
 * Methods:
 *   initialize              -> protocol/capabilities handshake
 *   notifications/initialized (notification, ignored)
 *   tools/list              -> rtk_filter, rtk_gain, rtk_version
 *   tools/call              -> dispatch by params.name
 */

const pkg = require('../package.json');
const PROTOCOL_VERSION = '2024-11-05';

function toolDefinitions() {
  return [
    {
      name: 'rtk_filter',
      description: 'Filter one buffer of noisy command output (vitest/jest/tsc/next/eslint/pytest/cargo/go/gradle/maven/docker/k8s/terraform/git/GHA...) down to what an agent needs.',
      inputSchema: {
        type: 'object',
        properties: {
          argv: { type: 'array', items: { type: 'string' }, description: 'Command argv used for tool detection' },
          output: { type: 'string', description: 'Raw command output to filter (required)' },
          exitCode: { type: 'number', description: 'Process exit code (default 1)' },
          level: { type: 'string', enum: ['conservative', 'balanced', 'aggressive'], description: 'Aggressiveness (default balanced)' },
          parserName: { type: 'string', description: 'Force a parser, skipping detection' },
          redactSecrets: { type: 'boolean', description: 'Redact secrets in output (default true)' },
        },
        required: ['output'],
      },
    },
    {
      name: 'rtk_gain',
      description: 'Report cumulative token/char savings recorded by rtk so far.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'rtk_version',
      description: 'Return the rtk version served over MCP.',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
}

function ok(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

function write(msg) {
  try { process.stdout.write(JSON.stringify(msg) + '\n'); } catch {}
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// -32601 unknown method, -32602 invalid params/unknown tool, -32700 parse error,
// -32603 internal error.
function dispatch(id, method, params) {
  if (method === 'initialize') {
    ok(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'rtk', version: pkg.version },
    });
    return;
  }

  if (method === 'tools/list') {
    ok(id, { tools: toolDefinitions() });
    return;
  }

  if (method === 'tools/call') {
    if (!isPlainObject(params) || typeof params.name !== 'string') {
      fail(id, -32602, 'Invalid params: tools/call requires params.name');
      return;
    }
    const args = params.arguments == null ? {} : params.arguments;
    if (!isPlainObject(args)) {
      fail(id, -32602, 'Invalid params: arguments must be an object');
      return;
    }
    let result;
    try {
      switch (params.name) {
        case 'rtk_filter': {
          if (typeof args.output !== 'string') {
            fail(id, -32602, "Invalid params: rtk_filter requires string 'output'");
            return;
          }
          result = require('../src/api').filterOutput({
            argv: Array.isArray(args.argv) ? args.argv : [],
            output: args.output,
            exitCode: typeof args.exitCode === 'number' ? args.exitCode : 1,
            level: args.level,
            parserName: typeof args.parserName === 'string' ? args.parserName : undefined,
            redactSecrets: args.redactSecrets !== false,
          });
          break;
        }
        case 'rtk_gain': {
          const stats = require('../src/stats');
          result = { text: stats.formatGain(stats.load(process.cwd())) };
          break;
        }
        case 'rtk_version':
          result = { name: 'rtk', version: pkg.version };
          break;
        default:
          fail(id, -32602, `Unknown tool: ${params.name}`);
          return;
      }
    } catch (e) {
      fail(id, -32603, `Tool execution failed: ${e.message}`);
      return;
    }
    ok(id, { content: [{ type: 'text', text: JSON.stringify(result) }] });
    return;
  }

  // Notifications have no id and are never answered; anything else with an
  // id is an unknown method.
  fail(id, -32601, `Method not found: ${method}`);
}

function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!msg || typeof msg !== 'object') {
    write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  if (!hasId) {
    // Notification: initialized (and anything else) is acknowledged silently.
    return;
  }
  if (typeof msg.method !== 'string') {
    fail(msg.id, -32600, 'Invalid Request: missing method');
    return;
  }
  dispatch(msg.id, msg.method, msg.params);
}

function start() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) handleLine(line);
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGHUP', () => process.exit(0));
}

module.exports = { start };

if (require.main === module) start();
