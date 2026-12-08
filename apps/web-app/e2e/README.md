# web-app E2E

Playwright specs run against the fixture-backed mock API in `e2e/mock/` and the Vite dev server.
Both are started by `e2e/playwright.config.ts`.

```sh
pnpm --filter @magnet/web-app test:e2e
```

## Running sharded

```sh
E2E_SHARDS=4 pnpm --filter @magnet/web-app test:e2e:shards
pnpm --filter @magnet/web-app test:e2e:shards e2e/smoke.spec.ts   # extra args go to Playwright
```

`e2e/run-shards.js` runs the behavioural (`chromium`) specs as `E2E_SHARDS` (default 2, must be a
positive integer) concurrent Playwright processes (`--shard=i/N`). Run `i` (shards `0..N-1`, then the
visual run at the index after the last shard) gets its own mock port `E2E_PORT_BASE+2i` and web port
`E2E_PORT_BASE+2i+1` (`E2E_PORT_BASE` defaults to 4800), output folder (`E2E_OUTPUT_DIR`, under
`test-results/`) and Vite dependency cache (`E2E_VITE_CACHE_DIR`, under `node_modules/.vite-e2e/`),
so runs never share a server or write to the same files. Use one distinct base per concurrent gate,
for example 4800 and 4900. The runner sets `E2E_REUSE_SERVER=0`, so a taken port fails instead of
reusing a stale server. Once the shards finish, the four `visual-*` projects run alone, because
screenshots are timing sensitive. `E2E_VISUAL=skip` runs only the shards and `E2E_VISUAL=only` only
the visual run (CI runs the two as parallel jobs); the default runs both. Output lines are prefixed
`[shard-N]` / `[visual]`.

Before running, each run is listed with `playwright test --list`. The blob reports are merged into
one `playwright-report/` and a single `E2E totals:` line (order: passed, failed, skipped, flaky).
The exit code is non-zero if any run exited non-zero, a run that listed tests produced no blob,
nothing ran, or the merged total differs from the listed total; a filter that matches nothing (a
typo) fails before any browser starts. Only arguments ending in `.spec.ts` or containing `/` count
as file filters; when filters are given, the visual run is skipped unless one contains `visual`.
`--project` is owned by the runner and any you pass is ignored with a warning.

`E2E_WORKERS>1` is rejected (specs share one mock server per run); shard instead. The gate's E2E
step uses `pnpm --filter @magnet/web-app test:e2e:shards`. Plain `test:e2e` behaves as before when
none of these variables are set.

## Running the visual projects in a container

```sh
pnpm --filter @magnet/web-app test:e2e:visual:docker
pnpm --filter @magnet/web-app test:e2e:visual:docker e2e/button-input-states.visual.spec.ts
```

`e2e/run-visual-docker.js` runs the four `visual-*` projects inside
`mcr.microsoft.com/playwright:v<version>-noble`, where `<version>` is read from the installed
`@playwright/test`. The `playwright` and `playwright-visual` jobs in `.github/workflows/web-e2e.yml` run in the same image,
and `e2e/run-shards.test.ts` fails when the workflow's tag differs from the installed version. The
repository root is mounted at `/work`, the run starts in `/work/apps/web-app` as your user (docker:
`--user <uid>:<gid>`; podman: `--userns=keep-id`), and `node_modules/.bin` is on `PATH`, so it uses
the host's installed dependencies. The mock and Vite servers run inside the container and no port is
published. Output goes to `test-results/visual-docker/` and the Vite cache to
`node_modules/.vite-e2e/visual-docker/`; server reuse is off. Extra arguments go to Playwright;
`--project` is owned by the runner and any you pass is ignored with a warning. The exit code is
Playwright's. Docker is the default runtime; set `E2E_CONTAINER_RUNTIME=podman` to use podman.

## Visual snapshots

`visual.spec.ts` captures the core screens with `toHaveScreenshot`: main, thread (pending
approval), the full thread (code blocks, consecutive same-author replies, approval, an
agent-to-agent message), streaming and error threads, the three composer states (empty, focused
with text, max lines), the header with a long agent name, the header badge hover (desktop only),
account menu, settings, settings appearance, agent panel, model picker, the agent message card
(collapsed and expanded, from `agent-message-cards.visual.spec.ts`), the agent row context menu
(desktop only) and, on mobile, the open agent drawer. It runs only under four projects, so every
other spec stays in `chromium`:

| Project                | Viewport | Colour scheme | Screens                                                          |
| ---------------------- | -------- | ------------- | ---------------------------------------------------------------- |
| `visual-desktop-light` | 1280×800 | light         | all, incl. context menu and badge hover                          |
| `visual-desktop-dark`  | 1280×800 | dark          | all, incl. context menu and badge hover                          |
| `visual-mobile-light`  | 390×844  | light         | no context menu or badge hover; adds `drawer-open` (mobile only) |
| `visual-mobile-dark`   | 390×844  | dark          | same screens as mobile light                                     |

Baselines live in `e2e/visual.spec.ts-snapshots/` as `<screen>-<project>-linux.png`.
A screenshot fails when more than 1% of its pixels differ (`maxDiffPixelRatio` in the config).

Determinism: the visual projects pin `timezoneId` to UTC, `locale` to `en-US` and `reducedMotion`
to `reduce`; the caret is hidden, animations are disabled and `useFixedClock` freezes the page
clock (`page.clock.setFixedTime`) so relative times read the same on every run. The thread's
approval expiry is relative to the request. `expectScreen` waits on `document.fonts.ready`; the
fonts are the app's own bundled `@fontsource` woff2 files (Inter, Space Grotesk, JetBrains Mono),
so no machine-installed font is involved.

### Routines

`routines.spec.ts` covers the agent panel's Routines section against `e2e/mock/routines.ts`: four
seeded routines for the fixture agent (daily 09:00 Europe/London, weekdays 08:30 America/New_York,
an event routine and a paused one; "Morning digest" has 25 runs incl. a skipped `overlap` run).
Faults are injected with `POST /__mock/fault` and the targets `routines`, `routine-patch`,
`routine-delete` and `routine-runs` (modes `ok`, `fail-once`, `fail`, `delay`; `conflict` answers one
409 on `routine-patch`; `unauthorized` answers 401). `POST /__mock/routines` seeds
`{ routines: 'empty' | 'default' }` or changes a routine out-of-band
(`{ external: { name, enabled } }`, bumping its version). `POST /__mock/reset` restores them.
The visual screens `routines-list`, `routines-empty` (desktop) and `routines-mobile` capture the section.

### Development

The mock is a flag-off deployment: `GET /v1/me/development` answers 404 `not_found`, so the app hides
the Development page, the agent panel's Development section and the Plan view's development
surfaces. `POST /__mock/development` with `{ on: true, stepUp?: false }` (`e2e/mock/development.ts`)
switches them on with a fresh in-memory state: `GET` and `PUT` of `/v1/me/development` and
`/v1/agents/:id/development` (the catalogue's keys, defaults, scopes and loosening rules; with
`stepUp: false` a loosening change answers 403 `step_up_required`) and the four standards routes
(`e2e/mock/developmentStandards.ts`). `{ on: false }` and `POST /__mock/reset` switch them off. Switch
them on before the app loads: it probes once on mount, and a browser reload hides the surfaces again,
so `development.spec.ts` leaves the page and opens it again instead.
`POST /__mock/plans` takes two more seeds beside `plans: 'seeded'` (`e2e/mock/planDevSeed.ts`):
`standards: 'pending'` gives the open plan a repository standards file that waits and loosens one
value (the decide route of `planStandards.ts` answers it), and `health: 'listed'` gives its checks a
test health with a slowest test, a flaky test, a flaky check and a check over budget.
`development.spec.ts` and `plan-development.spec.ts` (project `chromium`) cover the pages and the plan
cards. `development.visual.spec.ts` captures five screens under the four visual projects:
`development-page`, `agent-development`, `standards-editor`, `plan-standards` and
`plan-check-health`; baselines are in `e2e/development.visual.spec.ts-snapshots/`. Only
`development-page` and the desktop `plan-check-health` have baselines; `agent-development`,
`standards-editor`, `plan-standards` and the mobile `plan-check-health` are skipped until the
follow-up UI fix set removes the layout and copy defects they would show.

### Button and input states

`button-input-states.visual.spec.ts` renders a fixture sheet of the shared `.button*`, `.field`
input/select styles over the signed-in app and checks every state of `docs/design/visual-spec.md`
section 3 twice: computed styles (heights 36/28/32, padding, radius, 14/500 labels, hover, pressed,
focus ring, invalid, disabled at 40% opacity, themed select chevron, 44px under a coarse pointer)
and snapshots (the whole sheet plus hover/pressed crops of the buttons). The file
name ends in `visual.spec.ts`, so the visual projects pick it up and `chromium` ignores it; it
runs its state snapshots under the two desktop projects and skips them on mobile. The mobile
projects instead capture the sheet once under a coarse pointer as `button-input-states-touch`
(44px targets). Baselines are named `<state>-<project>-linux.png` in
`e2e/button-input-states.visual.spec.ts-snapshots/`.

### Sidebar rows and account row

`sidebar-rail.spec.ts` (project `chromium`) asserts computed styles of `docs/design/visual-spec.md`
section 3: the `TEAMMATES` label, 52px rail rows (8/12 padding, 12px gap, 8px radius, no left
border), the active row's accent-soft fill and semibold name, the secondary-colour model badge,
and the 48px account row (28px avatar, 14/500 username, top hairline, menu opening upward). The
rail and account rows appear in every screen, so a change to them shifts all the visual baselines.

### Theme

`theme.spec.ts` (project `chromium`) covers the Appearance tab's Theme radios against
`e2e/mock/preferences.ts`, an in-memory `GET`/`PUT /v1/me/preferences` (`{ theme }`, default `auto`,
only `auto`, `light` and `dark` accepted). It checks that Dark sets `data-theme="dark"` on `<html>`
and survives a reload, that Light overrides an emulated dark OS, that Auto removes the attribute and
follows the emulated scheme, and runs axe over the panel in light and dark. `POST /__mock/reset`
restores the saved theme to `auto`, so the colour-scheme-emulating specs and the visual baselines
always start from Auto.

### Hidden group

`hidden-group.visual.spec.ts` hides `@second-bot`, expands the `Hidden (1)` group and snapshots the
rail: `hidden-group-desktop` and `hidden-group-tablet` (800px icon rail, count badge, no action
buttons) under the two desktop projects, `hidden-group-mobile` (agent drawer) under the two
mobile projects. `hidden-agents.spec.ts` asserts the group never overflows the rail at 800 and
1024px.

### Updating baselines

Baselines come only from the Playwright image the container runner uses (see "Running the visual
projects in a container"); screenshots rendered on the host are not baselines. Update them with:

```sh
pnpm --filter @magnet/web-app test:e2e:visual:docker --update-snapshots
pnpm --filter @magnet/web-app test:e2e:visual:docker
```

The second run must pass. Then review every changed PNG in the diff before committing it.

Plain `test:e2e` on the host reuses a server already listening on its ports, so a stale server can
show old UI; stop it or use other ports by setting `E2E_MOCK_PORT` (default 4800) and
`E2E_WEB_PORT` (default 4173), for example
`E2E_MOCK_PORT=4710 E2E_WEB_PORT=4873 pnpm --filter @magnet/web-app test:e2e`.

The mock default (`DEFAULT_PORT` in `e2e/mock/http.ts`) is 4800, not 4010: 4010 is event-ingestion's
dev port (`deploy/services.yaml`), so a plain `test:e2e` would collide with the dev stack.

On CI a failing screenshot uploads the expected, actual and diff images in the `playwright-report`
artifact.

## README screenshots

`readme-screenshots.spec.ts` takes the ten images in the repository README: chat, room, routines,
tools and a phone chat, each in a light and a dark theme. It runs in the `chromium` project and is
skipped unless `E2E_README_SHOTS=1`. The files land in `apps/web-app/test-results/readme/`.
Desktop shots are 1280x800 except the tools shots, which are cropped to 1280x560 (`TOOLS_SHOT_HEIGHT`) so they stop above the long Computer card, phone shots 390x844, all at 1x. They show fixture data only.

On a workstation:

```sh
pnpm install
pnpm --filter @magnet/web-app exec playwright install chromium
E2E_README_SHOTS=1 pnpm --filter @magnet/web-app test:e2e --project=chromium e2e/readme-screenshots.spec.ts
cp apps/web-app/test-results/readme/*.png docs/images/
```

Expect `10 passed`. Look at every image before you commit it. Never edit one by hand. These are
not visual baselines, so the system Chromium is fine; say which browser made them in the PR.

On a host where a plain command cannot bind a port (the shared agent VM), start the two servers
as a background program and run Playwright from a normal shell. Playwright reuses servers that
already answer, so leave `CI` and `E2E_REUSE_SERVER=0` unset.

```sh
# 1. Background program, run from apps/web-app (mock on 41800, Vite on 41873)
export PATH="$PWD/node_modules/.bin:$PATH"
MOCK=http://localhost:41800
PORT=41800 node --conditions=development --import tsx e2e/mock/server.ts &
VITE_OIDC_ISSUER="$MOCK/oidc" VITE_OIDC_CLIENT_ID=magnet-web-e2e VITE_PLATFORM_API_URL="$MOCK" \
  VITE_PLATFORM_WS_URL=ws://localhost:41800 VITE_EVENT_INGESTION_URL="$MOCK" \
  VITE_APP_VERSION=e2e-1.0.0 VITE_APP_BUILT_AT=2026-01-15T12:00:00.000Z E2E_RFB_STUB=1 \
  exec vite --port 41873 --strictPort

# 2. Normal shell, in apps/web-app
PATH="$PWD/node_modules/.bin:$PATH" E2E_README_SHOTS=1 E2E_CHROMIUM_PATH="$(command -v chromium)" \
  E2E_MOCK_PORT=41800 E2E_WEB_PORT=41873 \
  playwright test -c e2e/playwright.config.ts --project=chromium e2e/readme-screenshots.spec.ts

# 3. From the repository root, then stop the background program
cp apps/web-app/test-results/readme/*.png docs/images/
```
