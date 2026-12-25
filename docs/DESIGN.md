# Ledger design system

How the dashboard and phone view look and behave. The tokens live at the top of
[`web/src/styles.css`](../web/src/styles.css), which is the source of truth for every value; this page
explains what they are for.

## Principles

1. **Figures first.** Amounts are the largest text after the page title, always in tabular figures.
2. **One surface per subject.** A list is one panel with a row per item, split by hairlines. Don't put cards inside cards.
3. **Color means something.** Green is an action or good news, amber needs attention, red is over, overdue or destructive. Everything else is neutral.
4. **Quiet rows.** In dense tables the main action has a text button; the others are icon buttons with a tooltip.
5. **Works without a mouse.** Every control has a visible focus ring and an accessible name.

## Tokens

| Token | Use |
|---|---|
| `--bg`, `--card`, `--inset` | Page, panels, recessed areas such as pills |
| `--fg`, `--muted`, `--faint` | Body text, secondary text, hints. All are at least 4.5:1 on the three surfaces above |
| `--line`, `--line-strong` | Hairlines, control borders |
| `--accent*` | Primary buttons, progress, selection |
| `--ok*`, `--warn*`, `--bad*` | Status text and its background |
| `--nav-*` | The dark sidebar and sign-in panel, in both themes |
| `--series-1` to `--series-8` | One fixed color per simulation strategy. Never reassign or reuse them for status |
| `--shadow-raised` | Dialogs only |

Light and dark follow `prefers-color-scheme`. A new color needs a value in both.

## Type

System sans-serif throughout (`--font-sans`, and `--font-display` for headings and large figures), so
nothing is downloaded. Page title 28px, large figures 25px, section headings 16 to 20px, body 14px, hints 12px.
Labels are sentence case, never all caps.

## Layout

- **1100px and wider:** a fixed 244px sidebar. Narrower: the same navigation as a bar across the top.
- **1400px and wider:** debt, target and bill rows fit on one line. Narrower: figures drop below the name.
- **767px and narrower, or the native app:** the phone home (`MobileHome.tsx`).

## Components

| Component | Where | Notes |
|---|---|---|
| `PageHeader` | `components/chrome.tsx` | Starts every page: title, one line of description, actions |
| `Brand`, `LoadingScreen`, `PageSkeleton` | `components/chrome.tsx` | Logo and name; full-screen and in-page loading |
| `Icon`, `IconButton` | `components/icons.tsx` | The only icon set. No emoji in the UI |
| `Modal`, `Dialog`, `FormDialog` | `components/formDialog.tsx` | Escape closes, focus stays inside and returns to the opener |
| `.debts` | `styles.css` | The row list. Rows share columns through subgrid |
| `.summary` | `styles.css` | The strip of headline figures |
| `ShareToggle` | `components/ShareToggle.tsx` | A checkbox drawn as a switch |
