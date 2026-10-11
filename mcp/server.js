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
          level: { type: 'string', enum: ['safe', 'conservative', 'balanced', 'maximum', 'aggressive', 'adaptive'], description: 'Risk/compression tier (default balanced)' },
          parserName: { type: 'string', description: 'Force a parser, skipping detection' },
          redactSecrets: { type: 'boolean', description: 'Redact secrets in output (default true)' },
          cwd: { type: 'string', description: 'Project directory for config lookup (defaults to server cwd)' },
          deltaOnly: { type: 'boolean', description: 'When this output is mostly a repeat of a previous run, emit only the new lines plus a delta header (full output stays recoverable via the reference)' },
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
          deltaOnly: { type: 'boolean', description: 'When this run mostly repeats an earlier one, return only the new lines plus a delta header (full output stays recoverable via the reference). Opt-in; novel output is never affected.' },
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
      name: 'slimout_ask',
      description: 'Send a prompt to a live model via slimout (opt-in). Returns the model response, or a clear "skipped" result when no provider credentials are configured — it never throws. Use slimout_ask_inspect first to see what is configured.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The prompt to send (required unless --list/inspect).' },
          tier: { type: 'string', enum: ['small', 'medium', 'frontier'], description: 'Model tier to pick from when no explicit model is given (default small/cheap).' },
          model: { type: 'string', description: 'Explicit model id from the registry, overriding tier selection.' },
          maxTokens: { type: 'number', description: 'Max completion tokens (default 300).' },
          temperature: { type: 'number', description: 'Sampling temperature (default 0).' },
          list: { type: 'boolean', description: 'If true, return provider/model configuration instead of calling a model.' },
        },
      },
    },
    // ------------------------------------------------------------------
    // Context Intelligence tools (§3 reversible compression).
    //
    // slimout_filter now also returns a `recovery` handle whenever it removed
    // information, and these tools resolve those handles back to the dropped
    // text. They are best-effort: a missing reference degrades to a clear error
    // rather than hanging or returning partial data.
    // ------------------------------------------------------------------
    {
      name: 'slimout_context',
      description: 'List recovery references stored for the current project: what was removed, when, and how large. Use this to see what information slimout has kept reachable.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Project directory (defaults to server cwd)' },
          limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Max entries to return (default 50)' },
        },
      },
    },
    {
      name: 'slimout_expand',
      description: 'Recover the original text a reference points to. Returns the bytes slimout compressed away, so the agent can see anything that was removed. Reference id is the 16-hex token inside a §slimout:ref:<id>§ handle.',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'A §slimout:ref:<id>§ handle, or just the 16-hex id' },
          cwd: { type: 'string', description: 'Project directory (defaults to server cwd)' },
        },
        required: ['ref'],
      },
    },
    {
      name: 'slimout_search',
      description: 'Search the text of every stored recovery reference for a query. Returns matching lines (substring, case-insensitive) with their reference id, so an agent can find where a fact was dropped without re-running the original command.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Substring to search for (required)' },
          cwd: { type: 'string', description: 'Project directory (defaults to server cwd)' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max matches to return (default 50)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'slimout_importance',
      description: 'Rank which lines of a buffer matter most, with the named signals behind each rank (failures, assertions, diagnostics, security, diffs). Returns a band plus reasons — an explainable ranking, NOT a probability. Use it to decide what to read closely in a large output.',
      inputSchema: {
        type: 'object',
        properties: {
          output: { type: 'string', description: 'Text to rank (required)' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max lines to return (default 10)' },
        },
        required: ['output'],
      },
    },
    {
      name: 'slimout_profile',
      description: 'Report what this project has actually run through slimout: command frequency, largest outputs, lowest-reduction commands (parser candidates), repeated commands (deduplication opportunity) and unknown formats. Read-only; changes no behaviour.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Project directory (defaults to server cwd)' },
        },
      },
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
      instructions: 'Use slimout_run for noisy commands, slimout_filter for existing output, slimout_ask (list or prompt) for opt-in live model calls, slimout_gain for cumulative savings, and slimout_context/slimout_expand/slimout_search to recover information slimout removed.',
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
            // Opt-in delta mode: on a repeat run, emit only what changed. The
            // reference keeps the full text recoverable.
            deltaOnly: args.deltaOnly === true,
          });
          // Surface recovery on the text itself. The handle lives on the result
          // object, but a model reads `content[0].text` — a handle it cannot
          // see is a feature that does not exist.
          if (result && result.recovery) {
            const { recoveryNotice } = require('../src/notice');
            const notice = recoveryNotice(result);
            if (notice) result.output = `${result.output}\n\n${notice}`;
          }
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
            ...(args.deltaOnly === true ? { deltaOnly: true } : {}),
            ...(projectLevel ? { level: projectLevel } : {}),
          });
          try {
            let statLabel = argv.slice(0, 2).join(' ');
            try { statLabel = require('../src/redact').redact(statLabel, { enabled: true }).text; } catch {}
            // Same safety roll-up the CLI records, so a project driven through
            // MCP reports the same profile numbers as one driven through the CLI.
            const removed = r.output.length > filtered.output.length;
            stats.record(cwd, statLabel, r.output.length, filtered.output.length, {
              outcomes: {
                failOpen: !!(filtered.adaptiveDetail && filtered.adaptiveDetail.failOpen),
                failOpenKind: (filtered.adaptiveDetail && filtered.adaptiveDetail.failOpenKind) || null,
                redactions: Array.isArray(filtered.redactions) ? filtered.redactions.length : 0,
                contentRemoved: removed,
                recoverable: removed ? !!filtered.recovery : null,
                policyMatched: !!(filtered.policies && filtered.policies.matched && filtered.policies.matched.length),
              },
            });
          } catch {}
          result = {
            exitCode: r.exitCode,
            rawChars: r.output.length,
            emittedChars: filtered.output.length,
            reductionPct: r.output.length ? Math.round((1 - filtered.output.length / r.output.length) * 100) : 0,
            parser: filtered.parser,
            output: filtered.output || '(no output)',
          };
          // Same discoverability fix as slimout_filter: the recovery handle and
          // novelty report ride on `filtered`, but the model reads `output`.
          {
            const { recoveryNotice } = require('../src/notice');
            const notice = recoveryNotice(filtered);
            if (notice) result.output = `${result.output}\n\n${notice}`;
          }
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

        case 'slimout_ask': {
          // opt-in live-model call. Async — resolve inside the promise so the
          // sync dispatch loop stays synchronous for the other tools.
          const askArgs = isPlainObject(args) ? args : {};
          if (askArgs.list === true) {
            const { inspect } = require('../src/ask');
            result = inspect();
            break;
          }
          if (typeof askArgs.prompt !== 'string' || !askArgs.prompt.trim()) {
            fail(id, -32602, "Invalid params: slimout_ask requires non-empty string 'prompt'");
            return;
          }
          const { ask } = require('../src/ask');
          // Resolve async, then answer. The sync `ok` below must NOT fire for
          // this case — return early so the handler waits on the promise.
          ask(askArgs.prompt, { tier: askArgs.tier, model: askArgs.model, maxTokens: askArgs.maxTokens, temperature: askArgs.temperature })
            .then((res) => {
              ok(id, {
                _meta: serverInfoMeta(),
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    provider: res.provider,
                    model: res.model,
                    skipped: !!res.skipped,
                    reason: res.reason || (res.skipped ? 'skipped' : undefined),
                    latencyMs: res.latencyMs,
                    usage: res.usage || null,
                    text: res.text || '',
                  }),
                }],
              });
            })
            .catch((e) => {
              // ask() shouldn't reject, but if it does: fail open.
              ok(id, {
                _meta: serverInfoMeta(),
                content: [{ type: 'text', text: JSON.stringify({ skipped: true, reason: `unexpected: ${String((e && e.message) || e)}`, text: '' }) }],
              });
            });
          return;
        }

        case 'slimout_importance': {
          if (typeof args.output !== 'string') {
            fail(id, -32602, "Invalid params: slimout_importance requires string 'output'");
            return;
          }
          const { importance } = require('../src/context');
          const doc = importance.scoreDocument(args.output);
          result = {
            band: doc.band,
            score: doc.score,
            lines: doc.lines,
            summary: doc.summary,
            signals: doc.signals,
            top: importance.rankLines(args.output, {
              limit: typeof args.limit === 'number' ? args.limit : 10,
            }),
          };
          break;
        }

        case 'slimout_profile': {
          let profCwd = process.cwd();
          if (typeof args.cwd === 'string' && args.cwd) {
            profCwd = path.resolve(process.cwd(), args.cwd);
            try { require('fs').statSync(profCwd).isDirectory(); }
            catch (e) { fail(id, -32602, `Invalid cwd: ${e.message}`); return; }
          }
          const { profile: prof } = require('../src/context');
          const data = prof.buildProfile(profCwd, { top: 10 });
          result = { profile: data, text: prof.formatProfile(data) };
          break;
        }

        case 'slimout_context':
        case 'slimout_expand':
        case 'slimout_search': {
          const { ContextStore, normalizeRef, extractRefs } = require('../src/context');
          let storeCwd = process.cwd();
          if (typeof args.cwd === 'string' && args.cwd) {
            storeCwd = path.resolve(process.cwd(), args.cwd);
            try { require('fs').statSync(storeCwd).isDirectory(); }
            catch (e) { fail(id, -32602, `Invalid cwd: ${e.message}`); return; }
          }
          const store = new ContextStore({ cwd: storeCwd });

          if (params.name === 'slimout_context') {
            result = store.list({ limit: typeof args.limit === 'number' ? args.limit : 50 });
            break;
          }

          if (params.name === 'slimout_expand') {
            const refId = normalizeRef(args.ref);
            if (!refId) { fail(id, -32602, "Invalid params: 'ref' must be a §slimout:ref:<id>§ handle or a 16-hex id"); return; }
            const content = store.get(refId);
            if (content == null) {
              const meta = store.stat(refId);
              const detail = meta && meta.present === false ? 'content evicted'
                : meta && meta.verified === false ? 'content does not match its address'
                : 'no such reference in this project';
              fail(id, -32000, `Cannot recover reference ${refId}: ${detail}`);
              return;
            }
            result = { ref: refId, content };
            break;
          }

          // slimout_search
          if (typeof args.query !== 'string' || !args.query) {
            fail(id, -32602, "Invalid params: 'query' must be a non-empty string");
            return;
          }
          const needle = args.query.toLowerCase();
          const limit = typeof args.limit === 'number' ? args.limit : 50;
          const matches = [];
          for (const meta of store.list({ limit: 1000 })) {
            const content = store.get(meta.id);
            if (content == null) continue;
            const lines = content.split('\n');
            for (let li = 0; li < lines.length; li++) {
              if (lines[li].toLowerCase().includes(needle)) {
                matches.push({ ref: `§slimout:ref:${meta.id}§`, line: li + 1, text: lines[li] });
                if (matches.length >= limit) break;
              }
            }
            if (matches.length >= limit) break;
          }
          result = { query: args.query, matches };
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
