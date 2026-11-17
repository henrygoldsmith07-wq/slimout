# slimout — intro site

Static landing page for `slimout`. One `index.html` plus three icons; no build
step, no JavaScript, no external assets.

## Deployment

Vercel project **Root Directory: `site`**, Framework Preset **Other**, no build
command, output directory `.`. `vercel.json` sets clean URLs and the security
headers (`Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`,
`Referrer-Policy`); `robots.txt` allows crawling. The CSP deliberately permits
`connect-src 'self'` so crawlers and audits can fetch that file. The page also
carries a matching CSP meta tag so local `file://` previews get the same
restrictions as the deployed site. `style-src` uses a SHA-256 hash of the
stylesheet rather than `unsafe-inline`; if you edit the CSS, regenerate the
hash from the `<style>` text with CRLF normalised to LF and update both CSPs
(`test/site-quality.test.js` will fail until you do).

## Design and content rules

- Monochrome stroke icons, system font stack, light/dark via `prefers-color-scheme`.
- Reduced motion and increased contrast are respected in CSS.
- Performance/retention figures must match `benchmark/evidence.md` and
  `README.md`. The headline is 99% on the Vitest fixture and 97.5% net across
  the paired corpus — do not round upward.
- External links point at the standalone `henrygoldsmith07-wq/slimout` repo.
  Expired Vercel preview URLs and the old family-hub links were removed rather
  than guessed at; add canonical/OpenGraph URLs only once a stable public
  domain is confirmed.

## Verification

`node --test test/site-quality.test.js test/site-links.test.js` checks markup
structure, the CSP, claim accuracy, landmark semantics and link destinations.
