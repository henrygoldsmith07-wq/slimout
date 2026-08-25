'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const taxonomy = require('../benchmark/failure-taxonomy');

function read(p) { return fs.readFileSync(p, 'utf8'); }

function withTranscripts(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taxonomy-'));
  const paths = {};
  for (const [name, content] of Object.entries(files)) {
    paths[name] = path.join(dir, name);
    fs.writeFileSync(paths[name], content);
  }
  try { return fn(paths); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function pair({ rawTx, slimTx, rawSuccess = true, slimSuccess = false, slimInfra = null, rawInfra = null }) {
  return {
    rawRun: { taskId: 't1', arm: 'raw', model: 'm', framework: 'slimout-mini', transcriptPath: rawTx || null, metrics: { success: rawSuccess } },
    slimoutRun: { taskId: 't1', arm: 'slimout', model: 'm', framework: 'slimout-mini', transcriptPath: slimTx || null, infraError: slimInfra, metrics: { success: slimSuccess } },
  };
}

test('taxonomy enum is closed and compression-caused prefixes are exact', () => {
  assert.deepEqual(
    [...taxonomy.TAXONOMY].sort(),
    [
      'command_lost', 'compression_removed_necessary_fact', 'diagnostic_order_lost',
      'distinct_failures_collapsed', 'environment_failure', 'judge_disagreement',
      'line_number_lost', 'model_stochasticity', 'parser_misidentified_content',
      'path_or_name_lost', 'truncation', 'unrelated_agent_failure',
    ].sort(),
  );
  assert.equal(taxonomy.isCompressionCaused('truncation'), true);
  assert.equal(taxonomy.isCompressionCaused('parser_misidentified_content'), true);
  assert.equal(taxonomy.isCompressionCaused('compression_removed_necessary_fact'), true);
  assert.equal(taxonomy.isCompressionCaused('path_or_name_lost'), false);
  assert.equal(taxonomy.isCompressionCaused('model_stochasticity'), false);
});

test('infra errors / timeouts / crashes classify as environment_failure — never blamed on compression', () => {
  const base = pair({});
  // Recorded infraError on the slimout arm wins immediately.
  let r = taxonomy.classifyDisagreement({
    ...base,
    slimoutRun: { ...base.slimoutRun, infraError: { kind: 'infrastructure_failure' } },
    rawRun: { ...base.rawRun, transcriptPath: null },
  });
  assert.equal(r.category, 'environment_failure');
  assert.equal(r.lowConfidence, false);

  // Timeout via failureMode.
  r = taxonomy.classifyDisagreement({
    rawRun: { taskId: 't', arm: 'raw', transcriptPath: null, metrics: { success: true } },
    slimoutRun: { taskId: 't', arm: 'slimout', transcriptPath: null, metrics: { success: false, failureMode: 'timeout' } },
  });
  assert.equal(r.category, 'environment_failure');

  // Negative exit code (spawn crash).
  r = taxonomy.classifyDisagreement({
    rawRun: { taskId: 't', arm: 'raw', transcriptPath: null, metrics: { success: true } },
    slimoutRun: { taskId: 't', arm: 'slimout', transcriptPath: null, metrics: { success: false, exitCode: -1 } },
  });
  assert.equal(r.category, 'environment_failure');

  // Even overwhelming "needle loss" must NOT outrank an infra failure.
  r = taxonomy.classifyDisagreement({
    rawRun: { taskId: 't', arm: 'raw', transcriptPath: null, metrics: { success: true } },
    slimoutRun: { taskId: 't', arm: 'slimout', transcriptPath: null, metrics: { success: false }, infraError: { kind: 'timeout' } },
  });
  assert.equal(r.category, 'environment_failure');
});

test('judge contradiction classifies as judge_disagreement; unverifiable only flags', () => {
  withTranscripts({ raw: 'Error: boom\nat x\n', slim: 'agent wandered off entirely\n' }, ({ raw, slim }) => {
    let r = taxonomy.classifyDisagreement({
      ...pair({ rawTx: raw, slimTx: slim }),
      judgeVerdicts: { raw: 'incorrect', slimout: 'correct' },
    });
    assert.equal(r.category, 'judge_disagreement');
    assert.equal(r.signals.judgeConflict, 'harness-failed-but-judge-correct');

    // Unverifiable loser verdict keeps classifying but flags the doubt.
    r = taxonomy.classifyDisagreement({
      ...pair({ rawTx: raw, slimTx: slim }),
      judgeVerdicts: { raw: 'correct', slimout: 'unverifiable' },
    });
    assert.notEqual(r.category, 'judge_disagreement');
    assert.equal(r.signals.judgeCouldNotVerify, true);
  });
});

test('identical transcripts with different outcomes → model_stochasticity', () => {
  withTranscripts({ raw: '$ npm test\n(exit 1)\nError: boom\n', slim: '$ npm test\n(exit 1)\nError: boom\n' }, ({ raw, slim }) => {
    const r = taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim }));
    assert.equal(r.category, 'model_stochasticity');
    assert.equal(r.signals.identicalTranscripts, true);
  });
});

// Mini-agent transcripts are per-command blocks: `$ cmd\n(exit N)\noutput`.
// Needle-loss attribution only counts when BOTH arms ran the SAME command —
// different commands are behavioral divergence, not filter damage.
const block = (cmd, exit, body) => `$ ${cmd}\n(exit ${exit})\n${body}`;

test('distinct error identities collapsed when ≥2 raw errors and <2 survive', () => {
  withTranscripts({
    raw: block('npm test', 1, ['Error: first failure in module A', 'Error: second failure in module B', 'context line'].join('\n')),
    slim: block('npm test', 1, ['Error: first failure in module A', 'some other output'].join('\n')),
  }, ({ raw, slim }) => {
    const r = taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim }));
    assert.equal(r.category, 'distinct_failures_collapsed');
    assert.equal(r.signals.sharedCommands, 1);
  });
});

test('truncation marker plus attributable needle loss → truncation', () => {
  withTranscripts({
    raw: block('type build.log', 1, 'src/deep/nested/module.ts(42,13): error TS2345: message here\nmore detail follows now\n'),
    slim: block('type build.log', 1, '… lines omitted …\nkept tail line\n'),
  }, ({ raw, slim }) => {
    const r = taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim }));
    assert.equal(r.category, 'truncation');
  });
});

test('typed needle loss for the SAME command: path, line number, command', () => {
  withTranscripts({
    raw: block('npm test', 1, 'Error: cannot read config at /srv/app/settings/production.yaml right now\nkept filler text\n'),
    slim: block('npm test', 1, 'kept filler text only here\n'),
  }, ({ raw, slim }) => {
    assert.equal(taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim })).category, 'path_or_name_lost');
  });

  withTranscripts({
    raw: block('npm test', 1, 'AssertionError: expected values differ at line 128 of the parser module today\nkept filler text\n'),
    slim: block('npm test', 1, 'kept filler text only here\n'),
  }, ({ raw, slim }) => {
    assert.equal(taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim })).category, 'line_number_lost');
  });

  withTranscripts({
    raw: block('npm test', 1, 'npm run build:prod must be rerun after cleaning dist\nkept filler text\n'),
    slim: block('npm test', 1, 'kept filler text only here\n'),
  }, ({ raw, slim }) => {
    assert.equal(taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim })).category, 'command_lost');
  });
});

test('behavioral divergence (different commands per arm) is NOT blamed on compression', () => {
  withTranscripts({
    raw: block('git grep -n raise src/app.py', 0, 'src/app.py:342:            raise exc_info\nsrc/app.py:56:        raise NoAppException(\n'),
    slim: block("python -c \"print('hello')\"", 0, 'hello\n'),
  }, ({ raw, slim }) => {
    const r = taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim }));
    assert.equal(r.category, 'unrelated_agent_failure');
    assert.equal(r.lowConfidence, true);
    assert.equal(r.signals.sharedCommands, 0);
    assert.match(r.signals.note, /cannot be attributed to compression/);
  });
});

test('stack frames surviving in different order → diagnostic_order_lost', () => {
  withTranscripts({
    raw: block('npm test', 1, ['at rootCause (src/a.ts:10:5)', 'at middle (src/b.ts:20:5)', 'at entry (src/c.ts:30:5)'].join('\n')),
    slim: block('npm test', 1, ['at entry (src/c.ts:30:5)', 'at rootCause (src/a.ts:10:5)', 'at middle (src/b.ts:20:5)'].join('\n')),
  }, ({ raw, slim }) => {
    const r = taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim }));
    assert.equal(r.category, 'diagnostic_order_lost');
    assert.ok(r.signals.stackFrameOrderSimilarity < 0.5);
  });
});

test('bare severity keywords dropped while facts survive → parser_misidentified_content', () => {
  withTranscripts({
    raw: block('npm test', 1, ['FAIL', 'ERROR', 'the actual assertion detail remains visible'].join('\n')),
    slim: block('npm test', 1, 'the actual assertion detail remains visible\n'),
  }, ({ raw, slim }) => {
    const r = taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim }));
    assert.equal(r.category, 'parser_misidentified_content');
  });
});

test('fallback is unrelated_agent_failure WITH lowConfidence — never a guess', () => {
  withTranscripts({
    raw: 'the agent simply chose a wrong approach here and meandered',
    slim: 'the agent tried something else entirely and gave up quickly',
  }, ({ raw, slim }) => {
    const r = taxonomy.classifyDisagreement(pair({ rawTx: raw, slimTx: slim }));
    assert.equal(r.category, 'unrelated_agent_failure');
    assert.equal(r.lowConfidence, true);
  });
});

test('classifyAll pairs cells, accepts legacy rtk arm names, and reports direction', () => {
  withTranscripts({ raw: '$ cmd one\nexit code zero here\n', slim: 'totally different content shown' }, ({ raw, slim }) => {
    const runs = [
      { taskId: 'a', arm: 'raw', model: 'm', framework: 'f', transcriptPath: raw, metrics: { success: true } },
      { taskId: 'a', arm: 'rtk', model: 'm', framework: 'f', transcriptPath: slim, metrics: { success: false } },
      { taskId: 'b', arm: 'raw', model: 'm', framework: 'f', metrics: { success: false } },
      { taskId: 'b', arm: 'slimout', model: 'm', framework: 'f', metrics: { success: false } }, // concordant: skipped
      { taskId: 'c', arm: 'raw', model: 'm', framework: 'f', metrics: { success: true } },       // no slimout cell
    ];
    const rows = taxonomy.classifyAll(runs, { readFileSync: read });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].taskId, 'a');
    assert.equal(rows[0].direction, 'slimout-regression');
    assert.ok(taxonomy.TAXONOMY.includes(rows[0].category));
  });
});

test('exportCompressionFixtures writes fixtures ONLY for compression-caused categories', () => {
  withTranscripts({
    'raw-trunc.txt': 'src/lost/needle/path.ts(7,3): error TS9999: gone after truncation\nfiller line content\n',
    'slim-trunc.txt': '… lines omitted …\nfiller line content\n',
    'raw-stoch.txt': 'same content everywhere\n',
    'slim-stoch.txt': 'same content everywhere\n',
  }, ({ 'raw-trunc.txt': rt, 'slim-trunc.txt': st, 'raw-stoch.txt': ro, 'slim-stoch.txt': so }) => {
    const rows = [
      {
        taskId: 'trunc-task', model: 'm', framework: 'f', direction: 'slimout-regression', category: 'truncation', lowConfidence: false,
        signals: { missingNeedles: [{ line: 'src/lost/needle/path.ts(7,3): error TS9999: gone after truncation', kind: 'path' }] },
        rawRun: { transcriptPath: rt }, slimoutRun: { transcriptPath: st },
      },
      {
        taskId: 'stochastic-task', model: 'm', framework: 'f', direction: 'slimout-regression', category: 'model_stochasticity', lowConfidence: false,
        signals: {}, rawRun: { transcriptPath: ro }, slimoutRun: { transcriptPath: so },
      },
    ];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixtures-'));
    try {
      const written = taxonomy.exportCompressionFixtures(rows, { outDir: dir, readFileSync: read, sanitizeName: (s) => s });
      assert.equal(written.length, 1);
      assert.match(written[0].taskId, /trunc-task/);
      const fixture = JSON.parse(fs.readFileSync(path.join(dir, 'trunc-task.json'), 'utf8'));
      assert.equal(fixture.taxonomyCategory, 'truncation');
      assert.ok(fixture.missingNeedles.includes('src/lost/needle/path.ts(7,3): error TS9999: gone after truncation'));
      assert.ok(fixture.rawOutput.length > 0);
      assert.ok(!fs.existsSync(path.join(dir, 'stochastic-task.json')), 'non-compression category must not seed a fixture');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
