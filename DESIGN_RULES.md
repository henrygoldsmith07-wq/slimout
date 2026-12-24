# Design rules

SLIMOUT's two interfaces are the landing page (`site/index.html`) and the generated
benchmark dashboard (`benchmark/dashboard.js` -> `benchmark/dashboard.html`). Both
follow the ten unslop rules from @gkurttech's "How to unslop your UI, part 1",
adopted 24 Dec 2026. `test/ui-unslop.test.js` guards the mechanical ones.

1. **No coloured left borders.** Status is text or a small inline mark, never a
   coloured stripe on a card or row.
2. **Delete extra text.** No eyebrow above the headline, no pill row of feature
   tags, no second paragraph that repeats the first. If a sentence restates a
   number already on screen, cut it.
3. **Never nest modals.** Neither surface opens a dialog; the FAQ uses native
   `<details>` and the dashboard is one page.
4. **Write plain copy.** Say what the tool does. No taglines ("Cut the noise.
   Keep the signal.") and no marketing voice in headings ("Benchmarks", not
   "Evidence, then tool").
5. **Critique it, then delete more.** After every pass, read the page as a
   stranger and remove whatever does not help them decide or act.
6. **Badges only for exceptions.** A passing check is plain text ("Equivalent
   ✓", "results ok"); a badge marks the thing that needs attention (equivalence
   not established, a missing source).
7. **No layout shift.** No client-side script injects or resizes content; the
   dashboard is static HTML with the data embedded as JSON.
8. **Make the full row clickable.** Lists are links or `<details>` rows, not a
   small link inside a large card.
9. **Study real apps.** Copy structure from tools people already use (CLI
   READMEs, benchmark pages), not from generic landing-page templates.
10. **Use one skeleton.** One card style, one table style, one type scale per
    surface; no per-section decoration.

## Where the rules bite

- Landing page: hero sub is one sentence; three stats; six feature cards; one
  benchmarks section; three FAQ rows. The inline stylesheet is allowed by CSP
  hash, so any CSS edit must update the `style-src` hash in `site/index.html`
  and `site/vercel.json` (`test/site-quality.test.js` checks it).
- Dashboard: headline cards, then one table per section. The paired-eval
  verdict is plain text unless equivalence fails; the retry-adjusted note is the
  only economics paragraph; footer sources are plain text unless a source is
  missing.
- Generated artifacts: `benchmark/dashboard.html` and `benchmark/dashboard.json`
  are regenerated with `node benchmark/dashboard.js --write`; never hand-edit
  them.
