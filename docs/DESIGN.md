# Ledger Design System

The **Ledger** design system for `finance-app` provides an editorial, calm, trustworthy, and mathematically precise financial interface. It balances high-density monetary and analytical information with readability and composure.

---

## 1. Principles

1. **Editorial Trust & Calm:** Financial models and debt payoff plans involve high cognitive load and long-term consequences. Clean hairline dividers, muted pine/warm-paper surfaces, and restrained accents reduce visual noise.
2. **Tabular Mathematical Precision:** All numbers, balances, due dates, and interest rates use tabular figures (`tabular-nums`) to ensure vertical column alignments.
3. **Structured Hierarchy:** Key metrics and headings introduce serif contrast (`Charter`, `Iowan Old Style`, `Palatino Linotype`, `Georgia`, `serif`), while interactive controls and data tables use clean system sans-serif typography.
4. **Hairlines over Shadows:** Separation between containers, tables, and modal sheets is defined by precise hairline borders (`1px solid var(--line)`) rather than heavy drop shadows.
5. **High-Contrast Accessibility:** Minimum WCAG AAA contrast for body and heading ink; WCAG AA contrast for hints, tags, and status pills across both light and dark modes.

---

## 2. Color Palette & Tokens

### Light Theme
- `--bg`: `#f9f9f6` (warm alabaster canvas)
- `--card`: `#ffffff` (pure paper white surface)
- `--inset`: `#f2f2ed` (recessed inputs, chips, table headers)
- `--fg`: `#171e19` (primary ink, deep pine-black, >15:1 contrast)
- `--muted`: `#4e5750` (secondary labels, subtext, >6.5:1 contrast)
- `--faint`: `#768078` (hints, placeholders, >4.5:1 contrast)
- `--line`: `#e2e4dc` (hairline dividers)
- `--line-strong`: `#c7cbbe` (input borders, active borders)
- `--accent`: `#14532d` (deep emerald forest green)
- `--accent-hover`: `#0f3f22`
- `--accent-fg`: `#ffffff`
- `--accent-soft`: `#eaf5ee`
- `--ok`: `#15803d` / `--ok-bg`: `#eaf5ee`
- `--warn`: `#92400e` / `--warn-bg`: `#fef3c7`
- `--bad`: `#b91c1c` / `--bad-bg`: `#fee2e2`
- `--focus`: `0 0 0 3px rgb(20 83 45 / 0.2)`
- `--radius`: `8px`
- `--radius-sm`: `6px`

### Dark Theme
- `--bg`: `#111412` (charcoal pine canvas)
- `--card`: `#181d19` (elevated pine card surface)
- `--inset`: `#0d110f` (recessed surface)
- `--fg`: `#edf1eb` (primary light ink, >15:1 contrast)
- `--muted`: `#9ea8a0` (secondary labels, >6.5:1 contrast)
- `--faint`: `#6d7770` (hints, placeholders, >4.5:1 contrast)
- `--line`: `#252d27` (hairline dividers)
- `--line-strong`: `#38433b` (input borders)
- `--accent`: `#4ade80` (crisp mint green)
- `--accent-hover`: `#6ee7a0`
- `--accent-fg`: `#0d1a10`
- `--accent-soft`: `#192e22`
- `--ok`: `#4ade80` / `--ok-bg`: `#142b1c`
- `--warn`: `#fbbf24` / `--warn-bg`: `#2b200b`
- `--bad`: `#f87171` / `--bad-bg`: `#2e1414`
- `--focus`: `0 0 0 3px rgb(74 222 128 / 0.25)`

### Strategy Visualization Palette
Series colors remain distinct and accessible for both light and dark modes:
- `--series-1`: `#2563eb` (Royal blue)
- `--series-2`: `#ea580c` (Tangerine)
- `--series-3`: `#059669` (Emerald)
- `--series-4`: `#d97706` (Amber)
- `--series-5`: `#db2777` (Rose)
- `--series-6`: `#0284c7` (Sky)
- `--series-7`: `#7c3aed` (Violet)
- `--series-8`: `#dc2626` (Crimson)

---

## 3. Typography & Rhythm

- **Headings & KPI Totals:**
  `font-family: Charter, "Iowan Old Style", "Palatino Linotype", "Times New Roman", Georgia, serif;`
- **Body & Controls:**
  `font-family: system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;`
- **Tabular Figures:**
  All stat values, tables, and monetary outputs enforce `font-variant-numeric: tabular-nums`.
- **Radii:**
  - Cards: `var(--radius)` = `8px`
  - Inputs / Buttons: `var(--radius-sm)` = `6px`
  - Pills / Status Badges: `999px`

---

## 4. Key Component Specs

### Topbar & Tabs
- Pinned topbar with subtle frosted background blur (`backdrop-filter: blur(8px)`).
- Tab bar with segmented pill container; active tab displays paper-card surface with crisp contrast.

### Progression Wizard & Dots
- Steps track with slim indicator (`8px` track).
- Step dots indicate completed (forest/mint border and check status), active (solid accent dot badge), or upcoming.
- Question steps feature distinct back (ghost button) and primary next actions.

### Edit Overlay Modal
- Frosted glass backdrop (`rgba(17, 20, 18, 0.7)` with `backdrop-filter: blur(4px)`).
- Elevated sheet (`960px` max-width) with sticky header and discrete field groupings.

### Data Tables & Sensitivity Scorecard
- Alternating subtle cell borders with sticky frozen headers and left-hand metric labels (`th[scope='row']`).
- Highlighted best-in-class cells (`.scorecard td.best`) with soft green tint (`--ok-bg`).
