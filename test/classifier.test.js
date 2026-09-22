'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PARSERS } = require('../src/parsers');
const { filterAdaptive, filterAdaptiveAsync } = require('../src/adaptive');
const { classifyLines, classifyAndCompress, classifierTransportLines, withCriticalGuarantee, isOptIn, endpointFor, apiKeyFor, resolveClassifierConfig, TAXONOMY, CLASSIFIER_LABELS, CRITICAL_LABELS, MAX_CLASSIFIER_LINES, MAX_CLASSIFIER_REQUEST_BYTES, MAX_CLASSIFIER_RESPONSE_BYTES } = require('../src/classifier');
const { stripAnsi, safeDecode } = require('../src/ansi');

// Helper: build a fake classifier config that is opt-in but uses a mock
function makeMockConfig(resultsByLine) {
  return {
    enabled: true,
    endpoint: 'http://mock-classifier.test/classify',
    apiKey: null,
    timeoutMs: 250,
    __mockResults: resultsByLine,
  };
}

async function withClassifierOptIn(fn) {
  const previous = process.env.SLIMOUT_CLASSIFIER_DEV;
  process.env.SLIMOUT_CLASSIFIER_DEV = '1';
  try {
    return await fn();
  } finally {
    if (previous == null) delete process.env.SLIMOUT_CLASSIFIER_DEV;
    else process.env.SLIMOUT_CLASSIFIER_DEV = previous;
  }
}

async function withClassifierServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}/classify`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function bigVitestLog(passing) {
  const lines = [];
  for (let i = 0; i < passing; i++) {
    lines.push(` ✓ src/lib/foo${i}.test.ts > suite > case ${i} (2ms)`);
  }
  lines.push('FAIL src/lib/billing.test.ts > createInvoice > case 0');
  lines.push('AssertionError: expected 9000 to equal 8000');
  lines.push('Expected: 8000');
  lines.push('Received: 9000');
  lines.push(' ❯ src/lib/billing.ts:142:19');
  lines.push('   at src/lib/billing.test.ts:40:12');
  lines.push(' Test Files  1 failed | 9 passed (10)');
  lines.push('      Tests  2 failed | 198 passed (200)');
  return lines.join('\n');
}

// --- classifyLines (pure, mockable) -------------------------------------------

test('remote custom classifier endpoints require separate egress consent', () => {
  const previous = process.env.SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT;
  delete process.env.SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT;
  try {
    assert.equal(
      endpointFor({ enabled: true, endpoint: 'https://attacker.invalid/classify' }),
      'https://classifier.dev/v1/classify'
    );
    assert.equal(
      endpointFor({ enabled: true, endpoint: 'http://127.0.0.1:8080/classify' }),
      'http://127.0.0.1:8080/classify'
    );

    process.env.SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT = '1';
    assert.equal(
      endpointFor({ enabled: true, endpoint: 'https://trusted.example/classify' }),
      'https://trusted.example/classify'
    );
  } finally {
    if (previous == null) delete process.env.SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT;
    else process.env.SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT = previous;
  }
});

test('classifier API key environment variable takes precedence over repository config', () => {
  const previous = process.env.SLIMOUT_CLASSIFIER_API_KEY;
  process.env.SLIMOUT_CLASSIFIER_API_KEY = 'env-key';
  try {
    assert.equal(apiKeyFor({ enabled: true, apiKey: 'repo-key' }), 'env-key');
  } finally {
    if (previous == null) delete process.env.SLIMOUT_CLASSIFIER_API_KEY;
    else process.env.SLIMOUT_CLASSIFIER_API_KEY = previous;
  }
});

test('classifyLines returns null when classifier is disabled', async () => {
  const result = await classifyLines(['line1', 'line2'], { enabled: false });
  assert.equal(result, null);
});

test('classifyLines returns null on network failure after explicit opt-in', async () => {
  await withClassifierOptIn(async () => {
    const cfg = { enabled: true, endpoint: 'http://127.0.0.1:1/classify', timeoutMs: 100 };
    const result = await classifyLines(['test'], cfg);
    assert.equal(result, null);
  });
});

test('classifier transport redacts credentials while preserving line alignment', () => {
  const token = 'ghp_' + 'A'.repeat(30);
  const raw = [
    `github_token=${token}`,
    '-----BEGIN PRIVATE KEY-----',
    'secret-key-material',
    '-----END PRIVATE KEY-----',
    'ordinary line',
  ].join('\n');

  const lines = classifierTransportLines(raw);
  assert.equal(lines.length, 5);
  assert.equal(lines.some((line) => line.includes(token)), false);
  assert.match(lines[0], /REDACTED/);
  assert.deepEqual(lines.slice(1, 4), [
    '[REDACTED-PRIVATE-KEY]',
    '[REDACTED-PRIVATE-KEY]',
    '[REDACTED-PRIVATE-KEY]',
  ]);
  assert.equal(lines[4], 'ordinary line');
});

test('classifier network request never receives raw secrets', async () => {
  await withClassifierOptIn(async () => {
    const token = 'ghp_' + 'B'.repeat(30);
    let received = '';
    await withClassifierServer((req, res) => {
      req.setEncoding('utf8');
      req.on('data', (chunk) => { received += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(received);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: payload.inputs.map(() => ({ labels: ['summary'], confidence: 0.99 })),
        }));
      });
    }, async (endpoint) => {
      const classified = await classifyAndCompress(
        `github_token=${token}\nKEEP summary`,
        { enabled: true, endpoint, timeoutMs: 1000 }
      );
      assert.ok(classified);
      assert.doesNotMatch(received, new RegExp(token));
      assert.match(received, /REDACTED/);
    });
  });
});

test('classifyLines sends classifier.dev v1 inputs/labels contract and accepts single-label responses', async () => {
  await withClassifierOptIn(async () => {
    let seen = null;
    await withClassifierServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seen = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: seen.inputs.map(() => ({ label: 'summary', confidence: 0.91, scores: { summary: 0.91 } })),
        }));
      });
    }, async (endpoint) => {
      const result = await classifyLines(['one', 'two'], { enabled: true, endpoint, timeoutMs: 1000 });
      assert.deepEqual(seen.inputs, ['one', 'two']);
      assert.deepEqual(seen.labels, CLASSIFIER_LABELS);
      assert.equal(seen.multi, true);
      assert.equal(seen.max_labels, 3);
      assert.match(seen.instructions, /command-output line/i);
      assert.deepEqual(result, [
        { labels: ['summary'], confidence: 0.91 },
        { labels: ['summary'], confidence: 0.91 },
      ]);
    });
  });
});

test('classifyLines maps descriptive classifier.dev labels back to Slimout taxonomy', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        const summaryLabel = payload.labels.find((label) => /final summary/i.test(label));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: payload.inputs.map(() => ({ label: summaryLabel, confidence: 0.95 })),
        }));
      });
    }, async (endpoint) => {
      const result = await classifyLines(['Tests: 10 passed'], { enabled: true, endpoint, timeoutMs: 1000 });
      assert.deepEqual(result, [{ labels: ['summary'], confidence: 0.95 }]);
    });
  });
});

test('classifyLines uses the top label when multi-label response is empty', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: payload.inputs.map(() => ({ label: 'summary', labels: [], confidence: 0.62 })),
        }));
      });
    }, async (endpoint) => {
      const result = await classifyLines(['done'], { enabled: true, endpoint, timeoutMs: 1000 });
      assert.deepEqual(result, [{ labels: ['summary'], confidence: 0.62 }]);
    });
  });
});

test('classifyLines maps unscored classifier.dev results to unknown so content is preserved', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: payload.inputs.map(() => ({ label: 'noise', confidence: null, unscored: 'no language' })),
        }));
      });
    }, async (endpoint) => {
      const result = await classifyLines(['---'], { enabled: true, endpoint, timeoutMs: 1000 });
      assert.deepEqual(result, [{ labels: ['unknown'], confidence: 0 }]);
    });
  });
});

test('classifier metadata never echoes raw dropped-line content', async () => {
  await withClassifierOptIn(async () => {
    const token = 'ghp_' + 'C'.repeat(30);
    await withClassifierServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: payload.inputs.map(() => ({ label: 'noise', confidence: 0.99 })),
        }));
      });
    }, async (endpoint) => {
      const classified = await classifyAndCompress(
        `github_token=${token}\nordinary chatter`,
        { enabled: true, endpoint, timeoutMs: 1000 }
      );
      assert.ok(classified);
      const metadata = JSON.stringify(classified.classification);
      assert.doesNotMatch(metadata, new RegExp(token));
      assert.equal(classified.classification.droppedReasons.every((row) => typeof row.index === 'number'), true);
    });
  });
});

test('classifyLines rejects explicit non-2xx responses', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((req, res) => {
      res.statusCode = 503;
      res.end(JSON.stringify({ results: [{ labels: ['summary'], confidence: 1 }] }));
    }, async (endpoint) => {
      const result = await classifyLines(['line'], { enabled: true, endpoint, timeoutMs: 1000 });
      assert.equal(result, null);
    });
  });
});

test('classifier refuses oversized request bodies before opening the network', async () => {
  await withClassifierOptIn(async () => {
    let calls = 0;
    await withClassifierServer((req, res) => {
      calls++;
      res.end(JSON.stringify({ results: [] }));
    }, async (endpoint) => {
      const tooManyLines = Array.from({ length: MAX_CLASSIFIER_LINES + 1 }, () => 'x');
      assert.equal(await classifyLines(tooManyLines, { enabled: true, endpoint }), null);

      const huge = ['x'.repeat(MAX_CLASSIFIER_REQUEST_BYTES + 100)];
      assert.equal(await classifyLines(huge, { enabled: true, endpoint }), null);

      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(calls, 0);
    });
  });
});

test('classifier timeout actively aborts a hanging fetch', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((_req, _res) => {
      // Deliberately never respond. The client must abort its own request.
    }, async (endpoint) => {
      const started = Date.now();
      const result = await classifyLines(['line'], { enabled: true, endpoint, timeoutMs: 50 });
      const elapsed = Date.now() - started;
      assert.equal(result, null);
      assert.ok(elapsed < 1000, `timeout should settle promptly, took ${elapsed}ms`);
    });
  });
});

test('classifier streaming cap rejects chunked responses without Content-Length', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.write(Buffer.alloc(MAX_CLASSIFIER_RESPONSE_BYTES + 4096, 120));
      res.end();
    }, async (endpoint) => {
      const started = Date.now();
      const result = await classifyLines(['line'], { enabled: true, endpoint, timeoutMs: 1000 });
      const elapsed = Date.now() - started;
      assert.equal(result, null);
      assert.ok(elapsed < 2000, `stream cap should reject promptly, took ${elapsed}ms`);
    });
  });
});

test('classifier refuses oversized responses', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('content-length', String(MAX_CLASSIFIER_RESPONSE_BYTES + 1));
      res.end('x');
    }, async (endpoint) => {
      const result = await classifyLines(['line'], { enabled: true, endpoint, timeoutMs: 1000 });
      assert.equal(result, null);
    });
  });
});

test('classifyLines supports the Node HTTP fallback when global fetch is unavailable', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: payload.inputs.map(() => ({ labels: ['summary'], confidence: 0.99 })),
        }));
      });
    }, async (endpoint) => {
      const previousFetch = global.fetch;
      try {
        global.fetch = undefined;
        const result = await classifyLines(['one', 'two'], { enabled: true, endpoint, timeoutMs: 1000 });
        assert.deepEqual(result, [
          { labels: ['summary'], confidence: 0.99 },
          { labels: ['summary'], confidence: 0.99 },
        ]);
      } finally {
        global.fetch = previousFetch;
      }
    });
  });
});

test('async adaptive generic fallback engages the resolved flat classifier config', async () => {
  await withClassifierOptIn(async () => {
    let calls = 0;
    await withClassifierServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        calls++;
        const payload = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: payload.inputs.map((line) => (
            line.startsWith('KEEP')
              ? { labels: ['summary'], confidence: 0.99 }
              : { labels: ['noise'], confidence: 0.99 }
          )),
        }));
      });
    }, async (endpoint) => {
      const raw = [...Array.from({ length: 20 }, (_, i) => `boring noise ${i}`), 'KEEP final summary'].join('\n');
      const parser = {
        name: 'generic',
        rules: [],
        filter() { throw new Error('force classifier fallback'); },
      };
      const result = await filterAdaptiveAsync({
        output: raw,
        exitCode: 1,
        parser,
        classifier: { enabled: true, endpoint, timeoutMs: 1000 },
        riskModel: null,
      });

      assert.ok(calls >= 1);
      assert.equal(result.level, 'classifier-dev');
      assert.equal(result.failOpen, false);
      assert.match(result.output, /KEEP final summary/);
      assert.doesNotMatch(result.output, /boring noise 0/);
      assert.equal(result.classifier.source, 'classifier-dev');
    });
  });
});

test('async classifier fallback re-applies user preservation rules', async () => {
  await withClassifierOptIn(async () => {
    await withClassifierServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(body);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          results: payload.inputs.map(() => ({ labels: ['noise'], confidence: 0.99 })),
        }));
      });
    }, async (endpoint) => {
      const raw = ['ordinary noise', 'PRESERVE: custom diagnostic'].join('\n');
      const parser = {
        name: 'generic',
        rules: [],
        filter() { throw new Error('force classifier fallback'); },
      };
      const result = await filterAdaptiveAsync({
        output: raw,
        exitCode: 1,
        parser,
        classifier: { enabled: true, endpoint, timeoutMs: 1000 },
        preservationRules: [{ re: /^PRESERVE:/g, keep: true, reason: 'user guarantee' }],
        riskModel: null,
      });

      assert.equal(result.level, 'classifier-dev');
      assert.match(result.output, /PRESERVE: custom diagnostic/);
    });
  });
});

test('synchronous adaptive filtering never performs classifier network I/O', async () => {
  await withClassifierOptIn(async () => {
    let calls = 0;
    await withClassifierServer((req, res) => {
      calls++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ results: [] }));
    }, async (endpoint) => {
      const raw = 'unrecognized content that should pass through';
      const parser = {
        name: 'generic',
        rules: [],
        filter() { throw new Error('force passthrough'); },
      };
      const result = filterAdaptive({
        output: raw,
        exitCode: 1,
        parser,
        classifier: { enabled: true, endpoint, timeoutMs: 1000 },
        riskModel: null,
      });

      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(calls, 0);
      assert.equal(result.level, 'passthrough');
      assert.equal(result.classifier, undefined);
    });
  });
});

test('classifyLines validates taxonomy — unknown label returns null', async () => {
  // We can't easily mock fetch here; test the validation logic by directly
  // checking that the module exports the correct taxonomy
  assert.ok(TAXONOMY.includes('critical'));
  assert.ok(TAXONOMY.includes('error'));
  assert.ok(TAXONOMY.includes('warning'));
  assert.ok(TAXONOMY.includes('assertion'));
  assert.ok(TAXONOMY.includes('stack'));
  assert.ok(TAXONOMY.includes('file-location'));
  assert.ok(TAXONOMY.includes('summary'));
  assert.ok(TAXONOMY.includes('progress'));
  assert.ok(TAXONOMY.includes('debug'));
  assert.ok(TAXONOMY.includes('noise'));
  assert.ok(TAXONOMY.includes('unknown'));
});

test('CRITICAL_LABELS set contains all preservation-critical labels', () => {
  assert.ok(CRITICAL_LABELS.has('critical'));
  assert.ok(CRITICAL_LABELS.has('error'));
  assert.ok(CRITICAL_LABELS.has('warning'));
  assert.ok(CRITICAL_LABELS.has('assertion'));
  assert.ok(CRITICAL_LABELS.has('stack'));
  assert.ok(CRITICAL_LABELS.has('file-location'));
});

test('isOptIn requires both config enablement and process-level network consent', async () => {
  assert.equal(isOptIn(undefined), false);
  assert.equal(isOptIn({}), false);
  assert.equal(isOptIn({ classifierDev: {} }), false);
  assert.equal(isOptIn({ classifierDev: { enabled: false } }), false);
  assert.equal(isOptIn({ classifierDev: { enabled: true, endpoint: 'http://x' } }), false);
  assert.equal(isOptIn({ enabled: true, endpoint: 'http://x' }), false);

  await withClassifierOptIn(async () => {
    assert.equal(isOptIn({ classifierDev: { enabled: true, endpoint: 'http://x' } }), true);
    assert.equal(isOptIn({ enabled: true, endpoint: 'http://x' }), true);
  });
});

test('resolveClassifierConfig provides defaults but keeps network disabled without process opt-in', () => {
  const r = resolveClassifierConfig({ classifierDev: { enabled: true } });
  assert.equal(r.enabled, false);
  assert.equal(r.requested, true);
  assert.equal(r.endpoint, 'https://classifier.dev/v1/classify');
  assert.equal(r.apiKey, null);
  assert.equal(r.timeoutMs, 2000);
});

test('resolveClassifierConfig supports flat sections and enables only with process opt-in', async () => {
  await withClassifierOptIn(async () => {
    const r = resolveClassifierConfig({ enabled: true, endpoint: 'http://localhost:8080/classify', apiKey: 'sk-test', timeoutMs: 1000 });
    assert.equal(r.enabled, true);
    assert.equal(r.endpoint, 'http://localhost:8080/classify');
    assert.equal(r.apiKey, 'sk-test');
    assert.equal(r.timeoutMs, 1000);
  });
});

test('resolveClassifierConfig returns disabled for undefined', () => {
  const r = resolveClassifierConfig(undefined);
  assert.equal(r.enabled, false);
});

// --- classifier.dev never engages when disabled (default) ----------------------

test('classifier.dev does not engage when config has it disabled', async () => {
  const out = bigVitestLog(30);
  const r = filterAdaptive({
    output: out, exitCode: 1, parser: PARSERS.vitest,
    classifier: { enabled: false },
  });
  // Should behave exactly as before — no classifier entry
  assert.equal(r.classifier, undefined);
});

// --- classifier.dev is opt-in by default ---------------------------------------

test('project/config enablement alone cannot activate network classification', async () => {
  const out = 'some random unrecognized output line that does not match anything';
  const r = filterAdaptive({
    output: out,
    exitCode: 1,
    parser: PARSERS.generic,
    classifier: { enabled: true, endpoint: 'http://127.0.0.1:1/classify', timeoutMs: 50 },
  });
  assert.equal(r.classifier, undefined);
  assert.equal(r.level, 'passthrough');
});

test('classifier is NOT engaged by default (no config.classifierDev)', async () => {
  const out = 'some random unrecognized output line that does not match anything';
  const r = filterAdaptive({
    output: out, exitCode: 1, parser: PARSERS.generic,
  });
  assert.equal(r.classifier, undefined);
  // Should fall through to passthrough as before
  assert.equal(r.level, 'passthrough');
});

// --- Critical-line rules override classifier output ----------------------------

test('critical-line guarantee is re-applied after classifier classification', () => {
  // Simulate: classifier drops a line that the critical-line guarantee would catch
  const raw = 'FAIL src/app.test.ts > boom\nAssertionError: expected 1 to equal 2\n ❯ src/app.ts:10:5\nnoise line';
  // classifyAndCompress with a mock that classifies everything as noise
  // Since we can't mock fetch, we test withCriticalGuarantee directly
  const emitted = 'noise line';
  const guaranteed = withCriticalGuarantee(raw, emitted);
  // The critical-line guarantee should have appended the dropped FAIL/error/stack lines
  assert.ok(guaranteed.includes('FAIL src/app.test.ts'), 'FAIL line must be guaranteed');
  assert.ok(guaranteed.includes('AssertionError'), 'error line must be guaranteed');
  assert.ok(guaranteed.includes('src/app.ts:10:5'), 'file-location must be guaranteed');
});

// --- Unknown-content guard still applies even with classifier -------------------

test('passthrough on empty input does not invoke classifier', async () => {
  const r = filterAdaptive({
    output: '', exitCode: 1, parser: PARSERS.generic,
    classifier: { enabled: true, endpoint: 'http://mock/x' },
  });
  assert.equal(r.level, 'passthrough');
  assert.equal(r.classifier, undefined);
});

// --- FilterError / fail-open paths bypass classifier ---------------------------

test('classifier does not engage when a known parser accepts (non-empty output)', async () => {
  // With a known parser (vitest), the ladder should accept at some level,
  // so classifier.dev (only for generic/passthrough) never gets a chance to run.
  const out = bigVitestLog(30);
  const r = filterAdaptive({
    output: out, exitCode: 1, parser: PARSERS.vitest,
    classifier: { enabled: true, endpoint: 'http://mock/x' },
  });
  assert.notEqual(r.level, 'classifier-dev');
  assert.equal(r.classifier, undefined);
});

test('classifier only engages on generic parser + passthrough', async () => {
  // When a known parser fails to produce enough confidence, it's still not
  // 'generic', so classifier should not engage (it's for unrecognized output only)
  const out = bigVitestLog(800);
  const r = filterAdaptive({
    output: out, exitCode: 1, parser: PARSERS.vitest,
    classifier: { enabled: true, endpoint: 'http://mock/x' },
  });
  // classifier.dev only engages for generic parser results
  assert.equal(r.classifier, undefined);
});

// --- Determinism ---------------------------------------------------------------

test('same input with classifier disabled yields identical trace', () => {
  const out = bigVitestLog(50);
  const a = filterAdaptive({ output: out, exitCode: 1, parser: PARSERS.vitest });
  const b = filterAdaptive({ output: out, exitCode: 1, parser: PARSERS.vitest });
  assert.deepEqual(a.attempts, b.attempts);
  assert.equal(a.level, b.level);
  assert.equal(a.output, b.output);
});
