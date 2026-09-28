'use strict';

/**
 * MCP stdio server for slimout (Model Context Protocol, JSON-RPC 2.0).
 * Newline-delimited JSON over process.stdin/stdout. stderr stays free for logs.
 *
 * Methods:
 *   initialize              -> protocol/capabilities handshake
 *   notifications/initialized (notification, ignored)
 *   tools/list              -> slimout_filter, slimout_run, slimout_gain, slimout_version
 *   tools/call              -> dispatch by params.name
 */

const pkg = require('../package.json');

// Protocol versions this server can actually speak. Only versions covered by
// the tests in test/mcp-protocol.test.js may be listed here — the repo must not
// claim compatibility beyond what is exercised.
const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05'];
const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];


function toolDefinitions() {
  return [
    {
      name: 'slimout_filter',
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
      name: 'slimout_run',
      description: 'Run a shell command and return the COMPRESSED output (failures kept, passing noise collapsed). Prefer this over running noisy commands (tests/builds/git/docker/kubectl) directly — same exit code, a fraction of the tokens.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command line to execute, e.g. "npm test"' },
          cwd: { type: 'string', description: 'Working directory (defaults to server cwd)' },
        },
        required: ['command'],
      },
    },
    {
      name: 'slimout_gain',
      description: 'Report cumulative token/char savings recorded by slimout so far.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'slimout_version',
      description: 'Return the slimout version served over MCP.',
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
// -32603 internal error, -32600 invalid request.
function dispatch(id, method, params) {
  if (method === 'initialize') {
    // Protocol negotiation: echo the client's requested version when we speak
    // it, otherwise answer with our own latest so the client can decide. The
    // previous unconditional hardcode made a newer client believe it had
    // negotiated down silently.
    const requested = isPlainObject(params) && typeof params.protocolVersion === 'string'
      ? params.protocolVersion
      : null;
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.indexOf(requested) !== -1 ? requested : PROTOCOL_VERSION;
    ok(id, {
      protocolVersion: negotiated,
      capabilities: { tools: {} },
      serverInfo: { name: 'slimout', version: pkg.version },
    });
    return;
  }

  // `ping` is a liveness probe defined by the base protocol. Answering it (or
  // a clean -32601) keeps clients that probe before initialize from hanging.
  if (method === 'ping') {
    ok(id, {});
    return;
  }

  // Lifecycle notifications carry no id and are handled in handleLine; a
  // client that sends them as requests still deserves a non-error answer
  // rather than "method not found".
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    ok(id, {});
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
        case 'slimout_filter': {
          if (typeof args.output !== 'string') {
            fail(id, -32602, "Invalid params: slimout_filter requires string 'output'");
            return;
          }
          // The MCP surface is a thin adapter over the shared API/pipeline, so
          // a project config produces the same compression here as it does in
          // the CLI. `cwd` is honoured explicitly rather than relying on
          // process.cwd(), which `slimout_run` may temporarily change.
          result = require('../src/api').filterOutput({
            argv: Array.isArray(args.argv) ? args.argv : [],
            output: args.output,
            exitCode: typeof args.exitCode === 'number' ? args.exitCode : 1,
            level: args.level,
            parserName: typeof args.parserName === 'string' ? args.parserName : undefined,
            redactSecrets: args.redactSecrets !== false,
            cwd: typeof args.cwd === 'string' && args.cwd ? args.cwd : process.cwd(),
          });
          break;
        }
        case 'slimout_run': {
          if (typeof args.command !== 'string' || !args.command.trim()) {
            fail(id, -32602, "Invalid params: slimout_run requires string 'command'");
            return;
          }
          const { runCommand } = require('../src/run');
          const api = require('../src/api');
          const stats = require('../src/stats');
          const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : process.cwd();
          const prevCwd = process.cwd();
          try { process.chdir(cwd); } catch {}
          try {
            // Tokenize on whitespace; runCommand handles Windows .cmd shims.
            const argv = args.command.trim().split(/\s+/);
            const r = runCommand(argv);
            // Pass the target cwd so the project config that actually governs
            // this directory is applied, even if process.cwd() was moved.
            const filtered = api.filterOutput({ argv, output: r.output, exitCode: r.exitCode, cwd });
            try { stats.record(cwd, argv.slice(0, 2).join(' '), r.output.length, filtered.output.length); } catch {}
            result = {
              exitCode: r.exitCode,
              rawChars: r.output.length,
              emittedChars: filtered.output.length,
              reductionPct: r.output.length ? Math.round((1 - filtered.output.length / r.output.length) * 100) : 0,
              parser: filtered.parser,
              output: filtered.output || '(no output)',
            };
          } finally {
            try { process.chdir(prevCwd); } catch {}
          }
          break;
        }
        case 'slimout_gain': {
          const stats = require('../src/stats');
          result = { text: stats.formatGain(stats.load(process.cwd())) };
          break;
        }
        case 'slimout_version':
          result = { name: 'slimout', version: pkg.version };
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
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  // JSON-RPC 2.0 requires the version tag on every request. Rejecting it here
  // (rather than silently serving a 1.0-shaped message) keeps the contract
  // honest for clients that send the wrong envelope.
  if (msg.jsonrpc !== '2.0') {
    const id = (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null;
    write({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } });
    return;
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  if (!hasId) {
    // Notification: initialized (and anything else) is acknowledged silently.
    // JSON-RPC forbids replying to a notification, so we must not.
    return;
  }
  if (typeof msg.id !== 'string' && typeof msg.id !== 'number') {
    write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: id must be a string or number' } });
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

module.exports = { start, dispatch, handleLine, toolDefinitions, PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS };

if (require.main === module) start();
