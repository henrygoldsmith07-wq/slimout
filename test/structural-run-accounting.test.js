'use strict';

// Regression tests for the interrupted-run accounting in the structural
// compressors.
//
// compressNdjson / compressXml keep a bounded sample of every success run and
// replace the rest with an "N omitted" marker. The marker is a contract: the
// number must be exactly the records that are not visible in the output, and
// every interrupted run must be closed by a marker before the next record is
// emitted.
//
// Both used to break in the same way when a run was interrupted by an error
// (NDJSON) or a failure block (XML) mid-document: the run's tail was dropped
// without any marker, and the flushed marker under-counted by the sample size
// (it said "run - 6 omitted" while only 3 had been shown). A reader could see
// t1, t2, t3 … t8, t9 and conclude nothing was missing while two records had
// vanished silently.

const test = require('node:test');
const assert = require('node:assert/strict');

const { compressNdjson, compressXml } = require('../src/structural');

// Large payloads so the "did this reduce at all" guards (>= 0.9 of the input
// still present → bail) never fire in these fixtures: the point under test is
// the run accounting, not the bail-out. The failure block is kept SHORT for the
// same reason: compressXml copies an 8-line context window around every
// failure, so a long failure block alone can push the kept count over the guard
// and make the whole document pass through uncompressed.
const PAD = 'y'.repeat(300);

function ndjsonOk(i) {
  return JSON.stringify({ seq: i, level: 'info', msg: `step ${i}`, detail: PAD });
}
function ndjsonError() {
  return JSON.stringify({ level: 'error', msg: 'boom', detail: PAD });
}

function xmlOk(i) {
  return `    <testcase name="t${i}" classname="Suite.${PAD}"/>`;
}
function xmlFailure() {
  return `    <testcase name="tF" classname="Suite.${PAD}"><failure>boom</failure></testcase>`;
}

// Sum of every "N … omitted" marker in a text, so a test can compare it with
// the number of records that are actually invisible.
function disclosedOmissions(text, label) {
  const re = label === 'ndjson' ? /… (\d+) ok json lines omitted/g : /… (\d+) passing testcases omitted/g;
  let sum = 0;
  let m;
  while ((m = re.exec(text)) !== null) sum += Number(m[1]);
  return sum;
}

test('ndjson: an ok run interrupted by an error discloses every dropped record', () => {
  const lines = [
    ndjsonOk(1), ndjsonOk(2), ndjsonOk(3), ndjsonOk(4), ndjsonOk(5),
    ndjsonError(),
    ndjsonOk(6), ndjsonOk(7), ndjsonOk(8), ndjsonOk(9), ndjsonOk(10),
  ];
  const out = compressNdjson(lines.join('\n'));
  assert.ok(out, 'document must compress, not bail');

  const shown = out.split('\n').filter((l) => l.startsWith('{"seq"')).length;
  const disclosed = disclosedOmissions(out, 'ndjson');
  // 10 ok records in; everything not visible as a body must be declared.
  assert.equal(shown + disclosed, 10,
    `accounting broken: ${shown} shown + ${disclosed} declared ≠ 10 input ok records`);

  // And the interruption itself must be visible: 5 were in the first run, only
  // the 3-line head is shown, so something must be declared for the first run.
  assert.ok(disclosed >= 2, `the interrupted first run's tail vanished: disclosed ${disclosed}`);

  // The error record is always kept.
  assert.ok(out.includes('"msg":"boom"'), 'error record must survive');
});

test('ndjson: interruption markers do not double-count records shown as bodies', () => {
  const lines = [
    ndjsonOk(1), ndjsonOk(2), ndjsonOk(3), ndjsonOk(4), ndjsonOk(5), ndjsonOk(6),
    ndjsonError(),
    ndjsonOk(7),
  ];
  const out = compressNdjson(lines.join('\n'));
  assert.ok(out);
  const shown = out.split('\n').filter((l) => l.startsWith('{"seq"')).length;
  const disclosed = disclosedOmissions(out, 'ndjson');
  assert.equal(shown + disclosed, 7, `accounting broken: ${shown} + ${disclosed} ≠ 7`);
});

test('xml: a passing run interrupted by a failure block discloses every dropped testcase', () => {
  // The failure block sits far enough from the success runs that the 6-line
  // "is a success case" probe in compressXml is not poisoned by it (testcases
  // within 6 lines of a failure are kept verbatim, which is correct, but here
  // we are testing the run accounting itself). The failure's 8-line context
  // window also copies a few testcases through verbatim, so the accounting
  // must recognise testcases shown through the window, not just head samples.
  const lines = [
    '<testsuite tests="60" source="pad">',
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(xmlOk),
    xmlFailure(),
    ...[14, 15, 16, 17, 18, 19, 20, 21, 22, 23].map(xmlOk),
    '</testsuite>',
  ];
  const out = compressXml(lines.join('\n'));
  assert.ok(out, 'document must compress, not bail');

  const names = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10',
    't11', 't12', 't14', 't15', 't16', 't17', 't18', 't19', 't20', 't21', 't22', 't23'];
  const shown = names.filter((n) => out.includes(`name="${n}"`)).length;
  const disclosed = disclosedOmissions(out, 'xml');
  assert.equal(shown + disclosed, 22,
    `accounting broken: ${shown} shown + ${disclosed} declared ≠ 22 input passing testcases`);
  assert.ok(disclosed >= 4, `an interrupted run's tail vanished: disclosed ${disclosed}`);
  assert.ok(out.includes('<failure'), 'failure block must survive');
});

test('xml: a passing run interrupted by a non-testcase element discloses its tail', () => {
  const lines = [
    '<testsuite tests="10" source="pad">',
    xmlOk(1), xmlOk(2), xmlOk(3), xmlOk(4), xmlOk(5), xmlOk(6), xmlOk(7),
    `  <properties><property name="p" value="${PAD}"/></properties>`,
    xmlOk(8), xmlOk(9), xmlOk(10),
    '</testsuite>',
  ];
  const out = compressXml(lines.join('\n'));
  assert.ok(out, 'document must compress, not bail');

  const shown = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']
    .filter((n) => out.includes(`name="${n}"`)).length;
  const disclosed = disclosedOmissions(out, 'xml');
  assert.equal(shown + disclosed, 10, `accounting broken: ${shown} + ${disclosed} ≠ 10`);
});

test('uninterrupted runs still account correctly (no regression in the simple form)', () => {
  // NDJSON: one run of 30, nothing interrupts it → 3 shown + marker 27.
  const lines = [];
  for (let i = 1; i <= 30; i++) lines.push(ndjsonOk(i));
  const out = compressNdjson(lines.join('\n'));
  assert.ok(out);
  const shown = out.split('\n').filter((l) => l.startsWith('{"seq"')).length;
  const disclosed = disclosedOmissions(out, 'ndjson');
  assert.equal(shown + disclosed, 30);

  // XML: one run of 20 successes closed by the suite footer.
  const xlines = ['<testsuite tests="20" source="pad">'];
  for (let i = 1; i <= 20; i++) xlines.push(xmlOk(i));
  xlines.push('</testsuite>');
  const xout = compressXml(xlines.join('\n'));
  assert.ok(xout);
  const xshown = Array.from({ length: 20 }, (_, i) => `t${i + 1}`)
    .filter((n) => xout.includes(`name="${n}"`)).length;
  const xdisclosed = disclosedOmissions(xout, 'xml');
  assert.equal(xshown + xdisclosed, 20);
});
