'use strict';

/**
 * MCP stdio server for slimout (Model Context Protocol, JSON-RPC 2.0).
 * Newline-delimited JSON over process.stdin/stdout. stderr stays free for logs.
 *
 * Methods:
 *   server/discover         -> MCP 2026 modern capability discovery
 *   initialize              -> legacy protocol/capabilities handshake
 *   notifications/initialized (notification, ignored)
 *   tools/list              -> slimout_filter, slimout_run, slimout_gain, slimout_version
 *   tools/call              -> dispatch by params.name
 */

const path = require('path');
const pkg = require('../package.json');
const SUPPORTED_HANDSHAKE_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const MODERN_PROTOCOL_VERSION = '2026-07-28';
const PROTOCOL_VERSION = SUPPORTED_HANDSHAKE_VERSIONS[SUPPORTED_HANDSHAKE_VERSIONS.length - 1];

function serverInfoMeta() {
  return {
    'io.modelcontextprotocol/serverInfo': {
      name: 'slimout',
      version: pkg.version,
      description: 'Slimout command-output compression tools',
    },
  };
}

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
          level: { type: 'string', enum: ['safe', 'conservative', 'balanced', 'maximum', 'aggressive', 'adaptive'], description: 'Risk/compression tier (default: the project config, else adaptive — identical to CLI and slimout/api)' },
          parserName: { type: 'string', description: 'Force a parser, skipping detection' },
          redactSecrets: { type: 'boolean', description: 'Redact secrets in output (default true)' },
          cwd: { type: 'string', description: 'Project directory for config lookup (defaults to server cwd)' },
        },
        required: ['output'],
      },
    },
    {
      name: 'slimout_run',
      description: 'Run a command directly from argv (no shell) and return the COMPRESSED output (failures kept, passing noise collapsed). Prefer this over running noisy commands (tests/builds/git/docker/kubectl) directly â€” same exit code, a fraction of the tokens.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Argv-style command line, e.g. "npm test". Quoted arguments are preserved; shell operators/pipelines/redirections are rejected.' },
          argv: { type: 'array', items: { type: 'string' }, description: 'Exact argv array. Preferred when arguments contain complex quoting.' },
          cwd: { type: 'string', description: 'Working directory (defaults to server cwd)' },
        },
        anyOf: [{ required: ['command'] }, { required: ['argv'] }],
      },
    },
    {
      name: 'slimout_gain',
      description: 'Report cumulative token/char savings recorded by slimout so far.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Project directory whose recorded savings to report (defaults to server cwd)' },
        },
      },
    },
    {
      name: 'slimout_version',
      description: 'Return the slimout version served over MCP.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'run_compressed',
      description: 'Run a command and return structured compressed output: { exitCode, parser, summary, failures, output, omissions, rawTokenCount, effectiveTokenCount }. Alias of slimout_run with the machine-first response shape.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Argv-style command line, e.g. "npm test".' },
          argv: { type: 'array', items: { type: 'string' }, description: 'Exact argv array. Preferred for complex quoting.' },
          cwd: { type: 'string', description: 'Working directory (defaults to server cwd)' },
        },
        anyOf: [{ required: ['command'] }, { required: ['argv'] }],
      },
    },
    {
      name: 'compress_output',
      description: 'Compress an existing raw output buffer and return the machine-first shape: { exitCode, parser, summary, failures, output, omissions, rawTokenCount, effectiveTokenCount }.',
      inputSchema: {
        type: 'object',
        properties: {
          output: { type: 'string', description: 'Raw command output (required)' },
          argv: { type: 'array', items: { type: 'string' }, description: 'Command argv used for tool detection' },
          exitCode: { type: 'number', description: 'Process exit code (default 1)' },
          level: { type: 'string', enum: ['safe', 'conservative', 'balanced', 'maximum', 'aggressive', 'adaptive'], description: 'Risk/compression tier' },
          parserName: { type: 'string', description: 'Force a parser, skipping detection' },
          cwd: { type: 'string', description: 'Project directory for config lookup' },
        },
        required: ['output'],
      },
    },
    {
      name: 'expand_reference',
      description: 'Recover the exact raw text an omission reference replaced, e.g. [slimout:7f2a:L41-L254]. Returns { text, startLine, endLine, lineCount, sourcePath }.',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Reference: [slimout:id:Lx-Ly], id:Lx-Ly, or bare id' },
          lines: { type: 'string', description: 'Optional absolute source line range "120:160", must fall inside the referenced block' },
          cwd: { type: 'string', description: 'Project directory whose .slimout/raw store holds the source' },
        },
        required: ['ref'],
      },
    },
    {
      name: 'search_reference',
      description: 'Search inside a reference block. Returns matching lines with absolute source line numbers for precise re-retrieval.',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Reference to search within' },
          needle: { type: 'string', description: 'Text or regex to find (required)' },
          regex: { type: 'boolean', description: 'Treat needle as a regular expression' },
          ignoreCase: { type: 'boolean', description: 'Case-insensitive match' },
          limit: { type: 'number', description: 'Max matches returned (default 50)' },
          cwd: { type: 'string', description: 'Project directory whose .slimout/raw store holds the source' },
        },
        required: ['ref', 'needle'],
      },
    },
    {
      name: 'get_gain_stats',
      description: 'Cumulative savings including recovery traffic: commands processed, raw/emitted/effective chars, expansions, fallbacks.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Project directory whose recorded savings to report' },
        },
      },
    },
    {
      name: 'get_diagnostics',
      description: 'Diagnostics for one compress_output/run_compressed result: parser selection, confidence, tier reason, omissions list, recovery store state.',
      inputSchema: {
        type: 'object',
        properties: {
          output: { type: 'string', description: 'The raw output to diagnose (runs compression read-only)' },
          argv: { type: 'array', items: { type: 'string' }, description: 'Command argv used for tool detection' },
          exitCode: { type: 'number', description: 'Process exit code (default 1)' },
          cwd: { type: 'string', description: 'Project directory for config lookup' },
        },
        required: ['output'],
      },
    },
  ];
}

function ok(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

/**
 * Machine-first response shape for run_compressed / compress_output.
 * Structured fields, not decorated terminal output: an agent consumes
 * failures[] and omissions[] directly and never parses prose. Token counts
 * ride on chars/4 unless the caller's pipeline already measured them, because
 * loading the tokenizer for every call is the single most expensive thing a
 * cold server can do.
 */
function machineResult({ argv, exitCode, rawOutput, filtered }) {
  const out = filtered.output || '';
  const rawChars = filtered.rawChars || rawOutput.length;
  const emittedChars = filtered.emittedChars != null ? filtered.emittedChars : out.length;
  const approx = (n) => Math.round(n / 4);
  const rawTokenCount = filtered.tokens ? filtered.tokens.raw : approx(rawChars);
  const effectiveTokenCount = filtered.tokens ? filtered.tokens.emitted : approx(emittedChars);

  const failures = [];
  const omissions = (filtered.omissions || []).map((o) => ({
    ref: o.ref,
    startLine: o.startLine,
    endLine: o.endLine,
    count: o.count,
    recoverable: !!o.ref,
  }));

  // Failure objects from the structured signal the emitted text carries. This
  // is presentation extraction over the pipeline's own output, not a second
  // compressor.
  const lines = out.split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (/^(?:FAIL|✕|×|✖|--- FAIL:)/.test(t)) {
      failures.push({ testName: t.replace(/^(?:FAIL|✕|×|✖)\s*/, '').replace(/^--- FAIL:\s*/, '') });
    }
  }
  for (const line of lines) {
    const m = /^(AssertionError|TypeError|ReferenceError|Error|error TS\d+|error\[E\d+\]|error CS\d{4})\b:?\s*(.*)$/.exec(line.trim());
    if (m) {
      const existing = failures.find((f) => !f.errorType);
      const target = existing || failures[0];
      if (target) {
        target.errorType = m[1];
        target.message = m[2] || undefined;
      }
    }
  }

  const summary = exitCode === 0
    ? (failures.length ? `${failures.length} failure(s) recorded despite exit 0` : 'passed')
    : (failures.length ? `${failures.length} test${failures.length > 1 ? 's' : ''} failed` : `command failed (exit ${exitCode})`);

  return {
    exitCode,
    parser: filtered.parser,
    level: filtered.level,
    summary,
    failures,
    output: out,
    omissions,
    rawChars,
    emittedChars,
    rawTokenCount,
    effectiveTokenCount,
    reductionPct: rawChars ? Math.round((1 - emittedChars / rawChars) * 100) : 0,
    recovery: filtered.recovery || null,
  };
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

function splitCommandLine(input) {
  const text = String(input || '');
  const argv = [];
  let current = '';
  let quote = null;
  let started = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      // Inside double quotes, support the two escapes agents commonly emit
      // without treating Windows path backslashes as generic shell escapes.
      if (quote === '"' && ch === '\\' && i + 1 < text.length && ['"', '\\'].includes(text[i + 1])) {
        current += text[++i];
        started = true;
        continue;
      }
      current += ch;
      started = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      throw new Error('Shell newlines are not supported; pass exact argv instead');
    }
    if ('&|;<>'.includes(ch) || ch.charCodeAt(0) === 96 || (ch.charCodeAt(0) === 36 && text[i + 1] === '(')) {
      throw new Error('Shell operators are not supported; pass exact argv instead');
    }
    if (/\s/.test(ch)) {
      if (started) {
        argv.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }

  if (quote) throw new Error('Unterminated quoted argument');
  if (started) argv.push(current);
  return argv;
}

// -32601 unknown method, -32602 invalid params/unknown tool, -32700 parse error,
// -32603 internal error.
function dispatch(id, method, params) {
  if (method === 'server/discover') {
    ok(id, {
      supportedVersions: [MODERN_PROTOCOL_VERSION, ...SUPPORTED_HANDSHAKE_VERSIONS],
      capabilities: { tools: {} },
      instructions: 'Use slimout_run for noisy commands, slimout_filter for existing output, and slimout_gain for cumulative savings.',
      _meta: serverInfoMeta(),
    });
    return;
  }

  if (method === 'initialize') {
    const requested = isPlainObject(params) && typeof params.protocolVersion === 'string'
      ? params.protocolVersion
      : null;
    const negotiated = requested && SUPPORTED_HANDSHAKE_VERSIONS.includes(requested)
      ? requested
      : PROTOCOL_VERSION;
    ok(id, {
      protocolVersion: negotiated,
      capabilities: { tools: {} },
      serverInfo: { name: 'slimout', version: pkg.version },
    });
    return;
  }

  // `ping` is a liveness probe from the base protocol. Answering it (rather
  // than returning -32601) keeps clients that probe before initialize from
  // treating the server as dead.
  if (method === 'ping') {
    ok(id, {});
    return;
  }

  if (method === 'tools/list') {
    ok(id, { tools: toolDefinitions(), _meta: serverInfoMeta() });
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
          let filterCwd = process.cwd();
          if (typeof args.cwd === 'string' && args.cwd) {
            filterCwd = path.resolve(process.cwd(), args.cwd);
            try {
              const stat = require('fs').statSync(filterCwd);
              if (!stat.isDirectory()) throw new Error('not a directory');
            } catch (e) {
              fail(id, -32602, `Invalid cwd: ${e.message}`);
              return;
            }
          }
          result = require('../src/api').filterOutput({
            argv: Array.isArray(args.argv) ? args.argv : [],
            output: args.output,
            exitCode: typeof args.exitCode === 'number' ? args.exitCode : 1,
            level: args.level,
            parserName: typeof args.parserName === 'string' ? args.parserName : undefined,
            redactSecrets: args.redactSecrets !== false,
            cwd: filterCwd,
          });
          break;
        }
        case 'slimout_run': {
          const exactArgv = Array.isArray(args.argv)
            && args.argv.length > 0
            && args.argv.every((v) => typeof v === 'string');
          const hasCommand = typeof args.command === 'string' && args.command.trim();
          if (!exactArgv && !hasCommand) {
            fail(id, -32602, "Invalid params: slimout_run requires non-empty 'argv' or string 'command'");
            return;
          }

          let argv;
          try {
            argv = exactArgv ? args.argv.slice() : splitCommandLine(args.command);
          } catch (e) {
            fail(id, -32602, `Invalid command: ${e.message}`);
            return;
          }
          if (!argv.length || !argv[0]) {
            fail(id, -32602, 'Invalid params: command resolves to an empty argv');
            return;
          }

          const { runCommand } = require('../src/run');
          const api = require('../src/api');
          const stats = require('../src/stats');
          const serverCwd = process.cwd();
          const cwd = typeof args.cwd === 'string' && args.cwd
            ? path.resolve(serverCwd, args.cwd)
            : serverCwd;
          try {
            const stat = require('fs').statSync(cwd);
            if (!stat.isDirectory()) throw new Error('not a directory');
          } catch (e) {
            fail(id, -32602, `Invalid cwd: ${e.message}`);
            return;
          }

          const r = runCommand(argv, { cwd });
          let projectLevel;
          try {
            projectLevel = require('../src/config').loadConfig(cwd, { applyLevel: false }).config.aggressiveness;
          } catch {}
          const filtered = api.filterOutput({
            argv,
            output: r.output,
            exitCode: r.exitCode,
            cwd,
            ...(projectLevel ? { level: projectLevel } : {}),
          });
          try {
            let statLabel = argv.slice(0, 2).join(' ');
            try { statLabel = require('../src/redact').redact(statLabel, { enabled: true }).text; } catch {}
            stats.record(cwd, statLabel, r.output.length, filtered.output.length);
          } catch {}
          result = {
            exitCode: r.exitCode,
            rawChars: r.output.length,
            emittedChars: filtered.output.length,
            reductionPct: r.output.length ? Math.round((1 - filtered.output.length / r.output.length) * 100) : 0,
            parser: filtered.parser,
            output: filtered.output || '(no output)',
          };
          break;
        }
        case 'slimout_gain': {
          const stats = require('../src/stats');
          let gainCwd = process.cwd();
          if (typeof args.cwd === 'string' && args.cwd) {
            gainCwd = path.resolve(process.cwd(), args.cwd);
            try {
              const stat = require('fs').statSync(gainCwd);
              if (!stat.isDirectory()) throw new Error('not a directory');
            } catch (e) {
              fail(id, -32602, `Invalid cwd: ${e.message}`);
              return;
            }
          }
          result = { text: stats.formatGain(stats.load(gainCwd)), cwd: gainCwd };
          break;
        }
        case 'slimout_version':
          result = { name: 'slimout', version: pkg.version };
          break;
        case 'run_compressed':
        case 'compress_output': {
          // Machine-first shapes over the same canonical pipeline. These two
          // share one body; only the input source differs (run a command vs
          // filter a buffer). Adapters never re-derive compression.
          const api = require('../src/api');
          const { runCommand } = require('../src/run');
          const serverCwd = process.cwd();
          const outCwd = typeof args.cwd === 'string' && args.cwd
            ? path.resolve(serverCwd, args.cwd)
            : serverCwd;
          try {
            const stat = require('fs').statSync(outCwd);
            if (!stat.isDirectory()) throw new Error('not a directory');
          } catch (e) {
            fail(id, -32602, `Invalid cwd: ${e.message}`);
            return;
          }

          let rawOutput;
          let exitCode;
          let argv;
          if (params.name === 'run_compressed') {
            const exactArgv = Array.isArray(args.argv)
              && args.argv.length > 0
              && args.argv.every((v) => typeof v === 'string');
            const hasCommand = typeof args.command === 'string' && args.command.trim();
            if (!exactArgv && !hasCommand) {
              fail(id, -32602, "Invalid params: run_compressed requires non-empty 'argv' or string 'command'");
              return;
            }
            try {
              argv = exactArgv ? args.argv.slice() : splitCommandLine(args.command);
            } catch (e) {
              fail(id, -32602, `Invalid command: ${e.message}`);
              return;
            }
            if (!argv.length || !argv[0]) {
              fail(id, -32602, 'Invalid params: command resolves to an empty argv');
              return;
            }
            const r = runCommand(argv, { cwd: outCwd });
            rawOutput = r.output;
            exitCode = r.exitCode;
          } else {
            if (typeof args.output !== 'string') {
              fail(id, -32602, "Invalid params: compress_output requires string 'output'");
              return;
            }
            rawOutput = args.output;
            exitCode = typeof args.exitCode === 'number' ? args.exitCode : 1;
            argv = Array.isArray(args.argv) ? args.argv : [];
          }

          let projectLevel = args.level;
          if (!projectLevel) {
            try { projectLevel = require('../src/config').loadConfig(outCwd, { applyLevel: false }).config.aggressiveness; } catch {}
          }
          const filtered = api.filterOutput({
            argv,
            output: rawOutput,
            exitCode,
            cwd: outCwd,
            ...(projectLevel ? { level: projectLevel } : {}),
          });
          if (params.name === 'run_compressed') {
            try {
              let statLabel = argv.slice(0, 2).join(' ');
              try { statLabel = require('../src/redact').redact(statLabel, { enabled: true }).text; } catch {}
              require('../src/stats').record(outCwd, statLabel, rawOutput.length, filtered.output.length);
            } catch {}
          }
          result = machineResult({ argv, exitCode, rawOutput, filtered });
          break;
        }
        case 'expand_reference': {
          if (typeof args.ref !== 'string' || !args.ref) {
            fail(id, -32602, "Invalid params: expand_reference requires string 'ref'");
            return;
          }
          const recover = require('../src/recover');
          const refCwd = typeof args.cwd === 'string' && args.cwd
            ? path.resolve(process.cwd(), args.cwd)
            : process.cwd();
          let opts = {};
          if (typeof args.lines === 'string' && args.lines) {
            const parts = args.lines.split(':');
            if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) {
              fail(id, -32602, 'Invalid lines: expected "120:160" (1-based, inside the referenced block)');
              return;
            }
            opts.lines = [parseInt(parts[0], 10), parseInt(parts[1], 10)];
          }
          result = recover.expand(refCwd, args.ref, opts);
          break;
        }
        case 'search_reference': {
          if (typeof args.ref !== 'string' || !args.ref || typeof args.needle !== 'string') {
            fail(id, -32602, "Invalid params: search_reference requires strings 'ref' and 'needle'");
            return;
          }
          const recover = require('../src/recover');
          const refCwd = typeof args.cwd === 'string' && args.cwd
            ? path.resolve(process.cwd(), args.cwd)
            : process.cwd();
          result = recover.search(refCwd, args.ref, args.needle, {
            regex: args.regex === true,
            ignoreCase: args.ignoreCase === true,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          });
          break;
        }
        case 'get_gain_stats': {
          const stats = require('../src/stats');
          let gainCwd = process.cwd();
          if (typeof args.cwd === 'string' && args.cwd) {
            gainCwd = path.resolve(process.cwd(), args.cwd);
            try {
              const stat = require('fs').statSync(gainCwd);
              if (!stat.isDirectory()) throw new Error('not a directory');
            } catch (e) {
              fail(id, -32602, `Invalid cwd: ${e.message}`);
              return;
            }
          }
          const data = stats.load(gainCwd);
          result = {
            cwd: gainCwd,
            text: stats.formatGain(data),
            commands: data.commands || {},
          };
          break;
        }
        case 'get_diagnostics': {
          if (typeof args.output !== 'string') {
            fail(id, -32602, "Invalid params: get_diagnostics requires string 'output'");
            return;
          }
          const api = require('../src/api');
          const diagCwd = typeof args.cwd === 'string' && args.cwd
            ? path.resolve(process.cwd(), args.cwd)
            : process.cwd();
          const filtered = api.filterOutput({
            argv: Array.isArray(args.argv) ? args.argv : [],
            output: args.output,
            exitCode: typeof args.exitCode === 'number' ? args.exitCode : 1,
            cwd: diagCwd,
            includeTokens: false,
          });
          const recover = require('../src/recover');
          result = {
            parser: filtered.parser,
            level: filtered.level,
            confidence: filtered.confidence,
            fallbackUsed: filtered.fallbackUsed,
            meta: filtered.meta,
            redactions: filtered.redactions,
            omissions: filtered.omissions || [],
            recovery: filtered.recovery || null,
            recoveryStore: recover.listSources(diagCwd).slice(0, 20),
          };
          break;
        }
        default:
          fail(id, -32602, `Unknown tool: ${params.name}`);
          return;
      }
    } catch (e) {
      fail(id, -32603, `Tool execution failed: ${e.message}`);
      return;
    }
    ok(id, {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      _meta: serverInfoMeta(),
    });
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
    // Array.isArray matters: a JSON-RPC batch is an array, and passing one to
    // `dispatch` would treat it as a single object and answer nothing at all,
    // leaving the client waiting forever.
    write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  // JSON-RPC 2.0 requires the version tag. Reject a 1.0-shaped envelope rather
  // than silently serving it under a 2.0 response.
  if (msg.jsonrpc !== '2.0') {
    const id = (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null;
    write({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } });
    return;
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  if (!hasId) {
    // Notification: initialized (and anything else) is acknowledged silently.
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

module.exports = { start, splitCommandLine, toolDefinitions, PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION, SUPPORTED_HANDSHAKE_VERSIONS, serverInfoMeta };

if (require.main === module) start();
