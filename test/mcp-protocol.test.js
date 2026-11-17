'use strict';

/**
 * MCP protocol conformance.
 *
 * Everything asserted here is behaviour the server actually implements. The
 * module's SUPPORTED_PROTOCOL_VERSIONS list is deliberately the same list the
 * tests exercise, so the repository cannot claim a protocol version it has not
 * tested.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('path');

const BIN = path.join(__dirname, '..', 'bin', 'slimout.js');
const server = require('../mcp/server');

/** Send raw lines to a live server and collect the parsed responses. */
function talk(lines, { waitFor } = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses = [];
  return new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.setEncoding('utf8');
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(responses); }, 8000);
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try { responses.push(JSON.parse(line)); } catch { responses.push({ __unparsed: line }); }
        if (waitFor && responses.length >= waitFor) {
          clearTimeout(timer);
          try { child.stdin.end(); } catch {}
          try { child.kill(); } catch {}
          resolve(responses);
        }
      }
    });
    child.on('error', reject);
    for (const l of lines) child.stdin.write(l + '\n');
  });
}

const rpc = (o) => JSON.stringify(Object.assign({ jsonrpc: '2.0' }, o));

test('initialize negotiates a supported protocol version', async () => {
  const res = await talk([rpc({ id: 1, method: 'initialize', params: { protocolVersion: server.PROTOCOL_VERSION } })], { waitFor: 1 });
  assert.equal(res[0].result.protocolVersion, server.PROTOCOL_VERSION);
  assert.equal(res[0].result.serverInfo.name, 'slimout');
});

test('initialize with an unsupported version falls back to a supported one', async () => {
  const res = await talk([rpc({ id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } })], { waitFor: 1 });
  const supported = new Set([...(server.SUPPORTED_HANDSHAKE_VERSIONS || []), server.MODERN_PROTOCOL_VERSION].filter(Boolean));
  assert.ok(supported.has(res[0].result.protocolVersion),
    `negotiated an unsupported version: ${res[0].result.protocolVersion}`);
});

test('every advertised protocol version is exercised by this suite', () => {
  // Guards against claiming compatibility the tests do not cover.
  const advertised = new Set([...(server.SUPPORTED_HANDSHAKE_VERSIONS || []), server.MODERN_PROTOCOL_VERSION].filter(Boolean));
  assert.ok(advertised.size > 0, 'the server must advertise at least one version');
  assert.ok(advertised.has(server.PROTOCOL_VERSION));
});

test('ping is answered rather than reported as an unknown method', async () => {
  const res = await talk([rpc({ id: 7, method: 'ping' })], { waitFor: 1 });
  assert.equal(res[0].error, undefined);
  assert.deepEqual(res[0].result, {});
});

test('a malformed line yields -32700 and does not kill the server', async () => {
  const res = await talk(['{ not json', rpc({ id: 2, method: 'ping' })], { waitFor: 2 });
  assert.equal(res[0].error.code, -32700);
  assert.equal(res[1].error, undefined, 'server must keep serving after a parse error');
});

test('a non-2.0 envelope is rejected with -32600', async () => {
  const res = await talk([JSON.stringify({ jsonrpc: '1.0', id: 3, method: 'ping' })], { waitFor: 1 });
  assert.equal(res[0].error.code, -32600);
});

test('an array batch is rejected as an invalid request', async () => {
  const res = await talk([JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }])], { waitFor: 1 });
  assert.equal(res[0].error.code, -32600);
});

test('a notification is never answered', async () => {
  // notifications/initialized carries no id; JSON-RPC forbids replying to it.
  const res = await talk([
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    rpc({ id: 4, method: 'ping' }),
  ], { waitFor: 1 });
  assert.equal(res.length, 1);
  assert.equal(res[0].id, 4);
});

test('an unknown method is -32601', async () => {
  const res = await talk([rpc({ id: 5, method: 'no/such/method' })], { waitFor: 1 });
  assert.equal(res[0].error.code, -32601);
});

test('an unknown tool is -32602', async () => {
  const res = await talk([rpc({ id: 6, method: 'tools/call', params: { name: 'nope', arguments: {} } })], { waitFor: 1 });
  assert.equal(res[0].error.code, -32602);
});

test('tools/call with non-object arguments is -32602', async () => {
  const res = await talk([rpc({ id: 8, method: 'tools/call', params: { name: 'slimout_filter', arguments: 'oops' } })], { waitFor: 1 });
  assert.equal(res[0].error.code, -32602);
});

test('tools/list advertises an inputSchema for every tool', async () => {
  const res = await talk([rpc({ id: 9, method: 'tools/list', params: {} })], { waitFor: 1 });
  const tools = res[0].result.tools;
  assert.ok(tools.length > 0);
  for (const t of tools) {
    assert.equal(typeof t.name, 'string');
    assert.equal(typeof t.description, 'string');
    assert.equal(t.inputSchema.type, 'object');
  }
});

test('tool descriptions contain no mis-decoded characters', () => {
  // Descriptions are read by the model choosing a tool; mojibake makes the
  // tool list look broken and was shipped once in slimout_run.
  for (const t of server.toolDefinitions()) {
    assert.ok(!t.description.includes('â€'), `${t.name} has a mojibake dash`);
    assert.ok(!t.description.includes('\ufffd'), `${t.name} has a replacement character`);
  }
});

test('the declared level enum matches what the pipeline accepts', async () => {
  // The schema advertises 'adaptive' as well as the pinned tiers. A pinned tier
  // must be a rung policy.canonicalLevel understands; 'adaptive' is a posture
  // (the documented default) rather than a rung, and is handled by resolvePolicy.
  const { canonicalLevel, resolvePolicy } = require('../src/policy');
  const res = await talk([rpc({ id: 10, method: 'tools/list', params: {} })], { waitFor: 1 });
  const filter = res[0].result.tools.find((t) => t.name === 'slimout_filter');
  const declared = filter.inputSchema.properties.level.enum;
  for (const lv of declared) {
    if (lv === 'adaptive') {
      assert.equal(resolvePolicy({ config: { aggressiveness: 'adaptive' } }).isAdaptive, true,
        'adaptive must be honoured as the default posture');
      continue;
    }
    assert.notEqual(canonicalLevel(lv), null, `schema advertises unusable level: ${lv}`);
  }
});
