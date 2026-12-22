'use strict';

/**
 * Redact secrets from output before emitting to LLM context.
 * Conservative, string-based — never blocks, never throws.
 */

const PATTERNS = [
  // Generic key=value / key: value with long secret-looking value.
  //
  // The optional quote after the KEY matters more than it looks: JSON log output
  // writes `"token":"eyJ..."`, and without it the closing quote broke the match
  // and every credential in a JSON body went out in the clear.
  //
  // `guard` exists because a keyword alone does not make a secret. `const apiKey
  // = getConfig("apiKey")` and `password: process.env.PASSWORD` are CODE — the
  // agent is reading its own source and needs it intact to debug anything — but
  // both are indistinguishable from a real credential by shape. Redacting them
  // corrupts working source and teaches the agent that the tool mangles its
  // input, which is worse than the leak it prevents: neither contains a secret.
  {
    re: /((?:api[_-]?key|secret|token|password|passwd|pwd|auth[_-]?token|access[_-]?token|github[_-]?token|gh[_-]?token|npm[_-]?token|bearer)\s*["']?\s*[:=]\s*)(["']?)([A-Za-z0-9_\-./+]{8,})\2/gi,
    replace: '$1$2[REDACTED]$2',
    reason: 'key-value secret',
    guard: (args) => {
      const value = args[3] || '';
      const quote = args[2] || '';
      // args = [match, g1, g2, g3, offset, string]; the tail is whatever follows
      // the match, which is what distinguishes a call from a literal.
      const string = args[args.length - 1];
      const offset = args[args.length - 2];
      const tail = typeof string === 'string' && typeof offset === 'number'
        ? string.slice(offset + args[0].length)
        : '';
      // An environment or config LOOKUP names where a secret lives; the value is
      // not in this output and redacting it only destroys the pointer.
      if (/^(?:process\.env|System\.getenv|os\.environ|os\.Getenv|ENV|config|getenv|\$)/i.test(value)) return false;
      if (/\b(?:getenv|getEnv|require|fetch|readFile|lookup|resolve)\b/i.test(value)) return false;
      // A value immediately followed by `(` is a function call, not a literal:
      // `apiKey = getConfig(...)`. Never contains the secret itself.
      if (/^\s*\(/.test(tail)) return false;
      // A bare identifier-like value with no digit and no separator is a
      // constant name, not a credential. The keyword clause this used to carry
      // tested the key prefix, which always contains one of the keywords the
      // pattern matched, so it never fired and source like `const token =
      // tokenValue;` was still mangled. The value's shape is the discriminator.
      if (!quote && /^[A-Za-z_]+$/.test(value)) return false;
      return true;
    },
  },
  // Database and broker connection strings. The password is userinfo between
  // `://` and `@`, and it is one of the most common things an agent prints when
  // something fails to connect — DATABASE_URL appears in stack traces, migration
  // output and CI logs alike.
  {
    re: /(\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|ftp|smtp|clickhouse|cockroachdb):\/\/[^\s:/@]+:)([^\s/@]{3,})(@)/gi,
    replace: '$1[REDACTED]$3',
    reason: 'connection-string password',
  },
  // Slack incoming webhooks — the whole URL is the credential.
  {
    re: /https:\/\/hooks\.slack\.com\/services\/\S+/gi,
    replace: '[REDACTED-SLACK-WEBHOOK]',
    reason: 'slack-webhook',
  },
  // CLI flag style: --token value / --password value / --api-key value
  {
    re: /((?:--?(?:api[_-]?key|secret|token|password|passwd|pwd|auth[_-]?token|access[_-]?token)\s+)(["']?))([^\s"']{8,})\2/gi,
    replace: '$1[REDACTED]$2',
    reason: 'cli-flag secret',
  },
  // Bearer / Token header style
  {
    re: /(bearer\s+)[A-Za-z0-9_\-./+]{16,}/gi,
    replace: '$1[REDACTED]',
    reason: 'bearer token',
  },
  // AWS keys
  {
    re: /AKIA[0-9A-Z]{16}/g,
    replace: '[REDACTED-AWS-KEY]',
    reason: 'aws-access-key',
  },
  {
    re: /aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{20,}["']?/gi,
    replace: 'aws_secret_access_key=[REDACTED]',
    reason: 'aws-secret',
  },
  // GitHub classic / fine-grained PAT
  {
    re: /gh[pousr]_[A-Za-z0-9_]{20,}/g,
    replace: '[REDACTED-GITHUB-TOKEN]',
    reason: 'github-token',
  },
  // npm tokens (npm_xxx)
  {
    re: /npm_[A-Za-z0-9]{20,}/g,
    replace: '[REDACTED-NPM-TOKEN]',
    reason: 'npm-token',
  },
  // Slack tokens
  {
    re: /xox[bpras]-[A-Za-z0-9-]{10,}/g,
    replace: '[REDACTED-SLACK-TOKEN]',
    reason: 'slack-token',
  },
  // Stripe
  {
    re: /sk_(live|test)_[A-Za-z0-9]{10,}/g,
    replace: '[REDACTED-STRIPE-KEY]',
    reason: 'stripe-key',
  },
  // Modern provider credentials printed BARE in logs. The generic key=value
  // rule cannot see a token that appears on its own in a stack trace, warning
  // or provider error, and the older rules only know legacy prefixes (ghp_,
  // sk_live_/sk_test_). These prefixes identify a credential on their own, so
  // redacting them cannot corrupt ordinary source or prose.
  {
    re: /github_pat_[A-Za-z0-9_]{20,}/g,
    replace: '[REDACTED-GITHUB-TOKEN]',
    reason: 'github-fine-grained-token',
  },
  {
    re: /sk-ant-[A-Za-z0-9_-]{16,}/g,
    replace: '[REDACTED-ANTHROPIC-KEY]',
    reason: 'anthropic-key',
  },
  {
    re: /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}/g,
    replace: '[REDACTED-OPENAI-KEY]',
    reason: 'openai-project-key',
  },
  {
    re: /\bsk-[A-Za-z0-9]{20,}\b/g,
    replace: '[REDACTED-OPENAI-KEY]',
    reason: 'openai-key',
  },
  {
    re: /glpat-[A-Za-z0-9_-]{16,}/g,
    replace: '[REDACTED-GITLAB-TOKEN]',
    reason: 'gitlab-token',
  },
  {
    re: /\bhf_[A-Za-z0-9]{30,}\b/g,
    replace: '[REDACTED-HF-TOKEN]',
    reason: 'huggingface-token',
  },
  // JWTs (header.payload.signature) — the bearer regex above requires the
  // literal `bearer ` prefix; raw eyJ… tokens in logs went out unredacted.
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: '[REDACTED-JWT]',
    reason: 'jwt',
  },
  // PEM private keys — multi-line blocks
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: '[REDACTED-PRIVATE-KEY]',
    reason: 'private-key',
  },
  // Google API keys
  {
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: '[REDACTED-GOOGLE-KEY]',
    reason: 'google-api-key',
  },
  // Generic long hex / base64 that looks like a secret when labeled
  // Already covered above; keep conservative — do not redact random hashes in stack traces.
];

function redact(text, { enabled = true } = {}) {
  if (!enabled || !text) return { text, redactions: [] };
  let out = text;
  const redactions = [];
  for (const p of PATTERNS) {
    // Count during the replace itself: one pass per pattern instead of the old
    // replace-then-recount double scan over the whole buffer.
    let count = 0;
    out = out.replace(p.re, (...args) => {
      // A rule may veto an individual match. Regex alone cannot express "this
      // looks like a secret but is actually code", and that distinction is the
      // whole point of the guard below.
      if (p.guard && p.guard(args) === false) return args[0];
      count++;
      // args = [match, g1..gN, (namedGroups?), offset, string]
      let groups = args.slice(1);
      if (groups.length && typeof groups[groups.length - 1] === 'object' && groups[groups.length - 1] !== null) {
        groups = groups.slice(0, -1);
      }
      groups = groups.slice(0, -2);
      return p.replace.replace(/\$(\$|\d{1,2})/g, (_, g) =>
        g === '$' ? '$' : (groups[Number(g) - 1] ?? '')
      );
    });
    if (count) redactions.push({ pattern: p.reason, count });
    // Reset lastIndex for global regexes reused across calls
    if (p.re.global) p.re.lastIndex = 0;
  }
  return { text: out, redactions };
}

module.exports = { redact, PATTERNS };
