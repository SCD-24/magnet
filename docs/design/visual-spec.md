# Magnet web app — visual spec v1 (for Dev)

> **Partly historical.** This was the build brief for the first redesign. The mockups and §4 show that first target, not the current app. In §2 and §3, the layout widths, Settings, the order of items in the rail, the agent panel tabs and the approval card actions were updated against the code. Other sizes and states were not re-checked. Where this page and the code differ, the code is right.

Implements the accepted identity (tokens already in `apps/web-app/src/theme.css`).
Original target look = [`mockup-light.png`](mockup-light.png) / [`mockup-dark.png`](mockup-dark.png). Every value below is a token or a multiple of 4px. Do not add hex in component CSS.

## 1. Foundations
**Spacing (4px base):** 4 `--space-1`, 8 `--space-2`, 12 `--space-3`, 16 `--space-4`, 24 `--space-5`, 32 `--space-6`, 48 `--space-7`.
Hit targets ≥ 32px desktop, ≥ 44px touch (`@media (pointer: coarse)`).

**Type scale** (add tokens; Inter unless noted):
| Role | Size/LH | Weight | Face |
|---|---|---|---|
| display (empty-state title, onboarding) | 28/36 `--font-size-xl` | 600 | Space Grotesk |
| title (modal title, chat header name) | 20/28 `--font-size-lg` | 600 | Space Grotesk |
| heading (panel/settings section) | 15/22 | 600 | Inter |
| body (messages, inputs) | 15/24 `--font-size-md` | 400 | Inter |
| label (rail name, buttons, tabs, menu items) | 14/20 (new `--font-size-label`) | 500 | Inter |
| meta (timestamps, helper text, section caps) | 13/18 `--font-size-sm` | 400 (caps: 600, +0.04em, uppercase 12px) | Inter |
| badge / code | 12/16 `--font-size-xs` | 500 | JetBrains Mono |
Space Grotesk only for wordmark, display, title. Never on handles/rows.

**Color roles** (map → existing tokens; light / dark):
- Surfaces: L0 app bg `--color-bg`; L1 rail, header, composer, cards, bubbles-agent `--color-surface`; L2 hover, selected-neutral, inset `--color-surface-2`; overlay menus/modals = L1 + `--shadow-2`.
  Dark: raise contrast — `--color-surface: #1c1a33`, `--color-surface-2: #29274a`, `--color-border-subtle: #34315a`.
- Text: primary `--color-text`; secondary `--color-text-2`; disabled = `--color-text-2` @ 60% opacity; on accent `--color-on-accent`.
- Borders: hairline `--color-border-subtle` (dividers, cards); control `--color-border-strong` (inputs, secondary buttons).
- Accent: fill `--color-accent`, hover `--color-accent-strong`, selected bg `--color-accent-soft`. Accent text only for links and the active tab.
- States: success `--color-positive`, warning `--color-warning`, danger `--color-destructive`; approval `--color-approval-bg/border`.
- Model dots: `--model-*`.

**Radii:** control 8 (`--radius-control`), card/menu/panel section 12 (`--radius-card`), bubble 14 (`--radius-turn`) with 4px on the tail corner, modal 16 (add `--radius-modal`), pill 999.
**Elevation:** e0 flat (rail, header — separated by hairline border only); e1 `--shadow-1` (composer, bubbles-agent, cards); e2 `--shadow-2` (menus, popovers, modal, mobile sheet). Scrim `--color-scrim`.
**Motion:** hover/press `--motion-fast`; panel/modal enter `--motion-med` ease-out (opacity + 8px translate); respect `prefers-reduced-motion`.
**Focus:** 2px accent outline, 2px offset, on all interactive elements (keep current).

## 2. Layout
Desktop ≥ 1024: grid `248px rail | 1fr conversation | 360px panel (optional)`. Rail (180–480px, default 248) and panel (280–720px, default 360) can be resized by dragging the divider; the conversation keeps at least 320px. Double-click or Enter resets. **Remove the separate app header bar**: wordmark lives at top of rail. Conversation column: header 56px, thread, composer docked bottom. Thread & composer are centered with 24px side padding; their max width is `--thread-max` (90% of the column, at least 760px and at most 1200px).
Tablet 640–1023: rail collapses to 64px icon rail (avatars only, tooltip names); panel overlays as right sheet with e2.
Mobile < 640: no rail. Header 56px: [☰ 44px] [avatar 28 + name] [model badge]. ☰ opens rail as left drawer (85vw, max 320, e2, scrim). Panel = full-screen sheet.

## 3. Components
**Sidebar (rail):** bg L1, right hairline. Padding 12. Top: wordmark 28px tall, 8px left inset, 16px below. Below it: "New agent", "Jump to…", then the "Teammates" and "Rooms" sections (meta caps, text-2) and a "Shared files" link above the account row.
**Rail row:** height 52, padding 8/12, gap 12, radius 8. Avatar 32 radius 8. Line 1 name: label 14/500 text. Line 2: model badge (see Badge, compact), replaced by a pulsing accent dot (8px, aria-hidden) and "Working for @sender" (xs/500, text-2, ellipsis) while the agent works for another agent — same row height; the pulse is a static dot under prefers-reduced-motion. States: rest transparent; hover L2; active `--color-accent-soft` bg, name text stays `--color-text` 600 — **no left bar, no accent text**; focus ring; unread: 8px accent dot right-aligned. Footer: account row 48px (avatar 28 + username label + chevron), top hairline, opens Menu upward.
**Chat header:** 56px, padding 0 24, bg L1 (or transparent over bg), bottom hairline. Name = title 20/600 Space Grotesk; 12px gap; model Badge (clickable, opens panel). Right: icon buttons 32px (panel toggle). No box around name.
**Working-for strip:** under the chat header while the selected agent works for another agent: `role="status"`, dot + "Working for @sender" (sm, text-2) and a "View message" link (accent) that opens the message that started the work. **Loop-guard note:** muted inline line (sm, text-2, no bubble) in the sender's thread when an agent message is refused or dropped (e.g. "Stopped: too many hand-offs in a row").
**Message row:** gap between messages 16; same-author consecutive 4.
- User: right-aligned bubble, max-width 75%, bg `--color-bubble-user`, text `--color-bubble-user-text`, padding 10/16, radius 14 with bottom-right 4. No author label.
- Agent: left, 32px avatar column (gap 12), author line meta 13/500 text-2 + time; bubble bg `--color-bubble-agent`, 1px hairline, `--shadow-1`, padding 12/16, radius 14 with top-left 4, max-width 85%. Code inline: mono 13, L2 bg, radius 4, padding 1/4; code block: mono 13/20, L2 bg, radius 8, padding 12, horizontal scroll.
- Streaming: 3-dot pulse 6px dots text-2. Error: bubble border danger + meta retry link.
- Approval card: inside agent column, same width as bubble, approval tokens, radius 12, padding 16, heading 15/600, actions row gap 8 (primary Approve, secondary Deny, then an "Always allow this for @handle" checkbox where offered).
**Composer:** docked; container bg L1, 1px `--color-border-strong`, radius 16, `--shadow-1`, padding 8 8 8 16, min-height 52; autosizing textarea (1–8 lines, `resize: none`, no visible label — use `aria-label`, placeholder "Message @handle…" text-2). Send = primary button 36px tall inside, right-bottom aligned; disabled when empty (see Buttons). Focus-within: border `--color-accent` + focus ring on container. Below: meta 12 text-2 hint "Enter to send, Shift+Enter for newline" (desktop only). Container margin 0 24 24.
**Buttons:** height 36 (sm 28, touch 44), padding 0 16, radius 8, label 14/500.
- Primary: accent bg, on-accent text; hover accent-strong; pressed translateY(1px); disabled: accent bg @ 40% opacity, cursor not-allowed (keeps identity, doesn't look like secondary).
- Secondary: L1 bg, 1px border-strong, text; hover L2.
- Ghost/icon: transparent, 32×32, radius 8, icon 18 text-2; hover L2 + text.
- Danger: destructive text on secondary; confirm variant destructive bg.
**Inputs/select:** height 36, padding 0 12, radius 8, 1px border-strong, L1 bg, body 15. Hover border text-2; focus border accent + ring; error border danger + meta danger message below. Label above: label 14/500, 6px gap; helper meta 13 text-2, 4px gap. Replace native select chrome with `appearance:none` + 16px chevron icon right 12.
**Settings:** a full page at `/settings/<page>`, not a modal. Left sidebar 220px, resizable 180–380px at 640px and up; the page keeps at least 360px (`--settings-sidebar-width`): settings search, "← Chat", then grouped page links. Page content to the right. Sections (`.settings-section`) are boxed: 1px hairline, radius 8, L1, padding 16. Dialogs (rename, delete, new room) are still modals: `--modal-width` 720, `--radius-modal`.
**Menu (avatar, context):** min-width 200, L1, 1px hairline, radius 12, e2, padding 4. Item 32px (touch 44), padding 0 12, radius 8, label 14, optional 16px leading icon text-2, trailing shortcut meta mono 12. Hover/focus L2; danger item destructive text; disabled 60% opacity; separator 1px hairline 4px margin. Header block (username) meta 13 text-2 padding 8 12.
**Badge (model):** height 20, padding 0 8, radius pill, 1px hairline, L1 bg, mono 12/500 text-2, leading 6px dot in `--model-*`. Clickable variant hover L2. Compact (rail) height 18.
**Agent panel:** 360 wide by default (280–720, resizable at 1024 and up), L1, left hairline, e0 (desktop docked). Header 56: avatar 32 + name 15/600 + role meta; close icon button right (ghost, not bordered). Body padding 20. Tabs: Overview, Routines, Computer, and Plans when the agent has a plan.
**Empty states:** centered column max 420, top offset 20vh: agent avatar 56 radius 14, display 28 "Talk to @handle", body text-2 one line, then 2–4 suggestion chips (secondary pill buttons 32 tall). Error: same layout, danger icon, Retry primary. Loading: 3 skeleton bubbles (L2, radius 14, shimmer off under reduced motion).
**Avatar:** 32 rail/thread, 28 header-mobile/account, 56 empty state; radius 25% of size. Neutral marks must hit ≥ 3:1 against both surfaces (fix dark-mode olive).

## 4. Acceptance (historical)
Side-by-side screenshot of desktop light & dark at 1280×800 matches `mockup-light.png`/`mockup-dark.png` layout; 390×844 shows header+drawer, no native select; no hex outside `theme.css`; Playwright visual snapshots added for the 8 screens in `/workspace/magnet-audit/`.
