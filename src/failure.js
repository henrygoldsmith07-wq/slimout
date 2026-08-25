'use strict';

// Classify why SLIMOUT lost a case that raw had.
// Categories from spec: filename lost, context removed, incorrect deduplication,
// parser bug, stack trace over-compressed, ordering changed, important warning
// removed, malformed transformation, unknown

function classifyFailure({ missingNeedles, rawOutput, slimoutOutput, rawLines, slimoutLines }) {
  const missing = (missingNeedles || []).join(' ');
  const missingLower = missing.toLowerCase();
  const raw = String(rawOutput || '');
  const slimout = String(slimoutOutput || '');

  // Filename lost: missing contains file:line pattern
  if (/[\w./\\-]+\.(?:ts|js|tsx|jsx|py|rs|go|java|kt|tf):\d+/.test(missing) || /src\//.test(missingLower) && /:\d+/.test(missing)) {
    return 'filename lost';
  }
  // Stack trace over-compressed: missing contains at ...:line:col or ❯
  if (/at\s+.*:\d+:\d+|❯/.test(missing) || /stack/i.test(missingLower)) {
    return 'stack trace over-compressed';
  }
  // Context removed: Expected/Received etc.
  if (/expected|received|assert/i.test(missingLower)) {
    return 'context removed';
  }
  // Important warning removed
  if (/warning|warn/i.test(missingLower)) {
    return 'important warning removed';
  }
  // Ordering changed: needles exist in slimout but in different order? Check if all substrings exist but pair marked failed — already handled via missing check, so unknown unless we detect order.
  // For now detect via checking if slimout contains all missing substrings out of order? Simpler to check if raw and slimout both contain needles but slimout failed due to order: not applicable.
  // Incorrect deduplication: duplicate lines collapsed that were actually distinct (check if raw has duplicate lines that slimout deduped)
  if (slimout.length < raw.length * 0.1 && missing.length > 0) {
    // Heuristic: heavy dedup caused loss
    const dupLines = raw.split('\n').filter(l=>l.trim()).length - new Set(raw.split('\n').map(l=>l.trim())).size;
    if (dupLines > 20) return 'incorrect deduplication';
  }
  // Parser bug: emitted much smaller than raw and missing critical
  if (slimoutLines != null && rawLines != null && slimoutLines < rawLines * 0.05) return 'parser bug';
  // Malformed transformation: slimout output contains truncation markers but missing needle near truncation
  if (slimout.includes('…') || slimout.includes('omitted') || slimout.includes('[truncated]')) {
    if (missingLower.includes('error') || missingLower.includes('fail')) return 'malformed transformation';
  }
  // Ordering changed: check if both raw and slimout contain all needles but order differs? Need more info; classify as unknown for now if not matched.
  return 'unknown';
}

module.exports = { classifyFailure };
