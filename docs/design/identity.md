# Magnet visual identity

## Direction
**Magnet** is an AI-teammates workspace: agents sit in a rail, each may run on a different model, and humans approve sensitive actions. The identity should feel *magnetic*—attractive, focused, modern—without looking like a generic LLM skin or a toy.

**Tone:** calm engineering product with quiet personality. Electric indigo for focus/authority; warm amber for approvals; soft violet-tinted neutrals so the UI never feels cold-gray.

## Logo
**Mark:** a stylized U-magnet (open downward) on a deep indigo square with soft corners. White polar tips are the magnet poles, not facial features. Two tall solid white capsule eyes (Grok-style stadium/pill, 14×31 on the 192 grid, rx 7, aspect ~1:2.2, centers x 80/112, 18px gap, ~10px clearance to the arch; not round ovals; no pupils) sit inside the arch—no nose, no mouth, no coral. The product mark (`logo-mark`, the wordmark, the favicon and the app icons) draws it as a 3D slab at the resting pose of the app's `AgentMark` (turned slightly, a thin side, the horseshoe and tips raised off the tile; `src/chat/avatar/TiledMark.tsx`). It has no script, CSS or animation.

**Agent marks:** the same magnet with no tile, filling the avatar box: the horseshoe in the agent's role colour (the strong tint on a light page, the light tint on a dark one, its base copy a darker shade of it), white eyes and pole tips outlined in that colour. The `logo-agent-*` files are the resting `AgentMark`; their only CSS is a style element that picks the role colour by `prefers-color-scheme`, with the shades as plain colours (no `color-mix()`). They have no script or animation, so reduced motion and `<img>` use see the same picture.

**Generated files:** every SVG under `public/brand` is generated from the component code (`src/chat/avatar/brandSvg.tsx`); after changing the mark run `UPDATE_BRAND_SVG=1 pnpm --filter @magnet/web-app exec jest src/chat/avatar/brandSvg`, which rewrites the SVGs, and re-render the PNGs (384px; the wordmark 1120x320) from them. The same run rewrites `public/icon-192.svg` and `icon-512.svg` (the favicon and the PWA icons in the web manifest): the product mark at 192 and 512 px. A test fails while an SVG differs from the code.

**Agent variants:** `logo-agent-{architect,dev,qa,pm,design,neutral-a,neutral-b,neutral-c}.svg` (+ PNG).

**Wordmark:** lowercase `magnet` in Space Grotesk Bold, tight tracking, beside the mark. Never title-case in UI chrome.

Files: `logo-mark.svg` / `.png`, `logo-wordmark.svg` / `.png`.

## Palette (WCAG AA for text)

`apps/web-app/src/theme.css` is the authority. If this table differs from it, the table is wrong.

| Token | Light | Dark | Notes |
|-------|-------|------|-------|
| `--color-bg` | `#f6f5fb` | `#0f0e1d` | Violet-tinted canvas |
| `--color-surface` | `#ffffff` | `#1c1a33` | Cards, rail |
| `--color-text` | `#17152b` | `#ecebf7` | ≥15:1 |
| `--color-text-2` | `#55526b` | `#a7a4c2` | ≥7:1 |
| `--color-accent` | `#5a49e8` | `#9d92ff` | Primary actions; AA on surfaces |
| Status | keep existing green / amber / red | brightened in dark | |

Model badge dots: Grok `#17152b` / Claude `#b4561f` / GPT `#0f766e` / Gemini `#2f62d6` / Local `#55526b` (dark-mode variants in `apps/web-app/src/theme.css`).

## Typography
Self-hosted files, with system fonts after each family. Only the weights below ship.
- **UI:** Inter 400/500/600
- **Display / brand:** Space Grotesk 600/700 (headers, wordmark)
- **Mono:** JetBrains Mono 500 (model ids, paths, code in approvals)
- Scale: 12 / 13 / 14 / 15 / 20 / 28 (`--font-size-xs|sm|label|md|lg|xl`)

## Spacing & radius
Keep the 4–32px space scale; add `--space-7: 48px`. Radii: control **8**, card **12**, turn **14**, pill **999**. Soft `--shadow-1/2` for composer + cards.

## Component notes
- **Agent rail:** 248px; selected row uses `--color-accent-soft`; avatar is the magnet mark alone, with no tile behind it, in its role colour (the strong tint on a light page, the light tint on a dark one) with white eyes and pole tips outlined in that colour; model as mono **pill badge** with colored dot.
- **Model badge:** never the only color cue—always include the model id string.
- **Chat bubbles:** user = filled accent; agent = surface + subtle border; asymmetric corner (4px “tail”).
- **Approval cards:** warm amber wash + border; primary Approve = accent fill; Deny = outline.
- **Buttons:** 8px radius, medium weight; focus ring = 2px accent.
- **Composer:** floating surface, 16px radius, `--shadow-1`.

## Theming
Dark mode via `data-theme="dark"`. The same dark tokens also apply under `prefers-color-scheme: dark` unless `data-theme="light"` is set, so an explicit light theme still wins.
