# web-app E2E

Playwright specs run against the fixture-backed mock API in `e2e/mock/` and the Vite dev server.
Both are started by `e2e/playwright.config.ts`.

```sh
pnpm --filter @magnet/web-app test:e2e
```

## Visual snapshots

`visual.spec.ts` captures the core screens with `toHaveScreenshot`: main, thread (pending
approval), account menu, settings, settings appearance, agent panel, model picker, the agent
row context menu and, on mobile, the open agent drawer. It runs only under three projects, so every other spec stays in `chromium`:

| Project                | Viewport | Colour scheme | Baselines                                                                       |
| ---------------------- | -------- | ------------- | ------------------------------------------------------------------------------- |
| `visual-desktop-light` | 1280×800 | light         | 8                                                                               |
| `visual-desktop-dark`  | 1280×800 | dark          | 8                                                                               |
| `visual-mobile-light`  | 390×844  | light         | 8 (no context menu; adds `drawer-open`, the header's agent drawer, mobile only) |

Baselines live in `e2e/visual.spec.ts-snapshots/` as `<screen>-<project>-linux.png`.
A screenshot fails when more than 1% of its pixels differ (`maxDiffPixelRatio` in the config).

Determinism: animations are disabled, the thread's approval expiry is relative to the request, and
`support/visual.ts` forces Liberation fonts on the test page so a baseline does not depend on which
of Inter, Space Grotesk or JetBrains Mono the machine has installed.

### Button and input states

`button-input-states.visual.spec.ts` renders a fixture sheet of the shared `.button*`, `.field`
input/select styles over the signed-in app and checks every state of `docs/design/visual-spec.md`
section 3 twice: computed styles (heights 36/28/32, padding, radius, 14/500 labels, hover, pressed,
focus ring, invalid, disabled at 40% opacity, themed select chevron, 44px under a coarse pointer)
and snapshots (the whole sheet plus hover/pressed crops of the buttons). The file
name ends in `visual.spec.ts`, so the visual projects pick it up and `chromium` ignores it; it
runs only under the two desktop ones (`visual-desktop-light`, `visual-desktop-dark`); it skips on mobile. Baselines are
named `<state>-<project>-linux.png` in `e2e/button-input-states.visual.spec.ts-snapshots/`.

### Sidebar rows and account row

`sidebar-rail.spec.ts` (project `chromium`) asserts computed styles of `docs/design/visual-spec.md`
section 3: the `TEAMMATES` label, 52px rail rows (8/12 padding, 12px gap, 8px radius, no left
border), the active row's accent-soft fill and semibold name, the secondary-colour model badge,
and the 48px account row (28px avatar, 14/500 username, top hairline, menu opening upward). The
rail and account rows appear in every screen, so a change to them shifts all the visual baselines.

### Updating baselines

Baselines must come from Linux Chromium at the Playwright version pinned in `pnpm-lock.yaml`, the
same one the `playwright` job in `.github/workflows/web-e2e.yml` installs:

```sh
pnpm --filter @magnet/web-app exec playwright install --with-deps chromium
pnpm --filter @magnet/web-app exec playwright test -c e2e/playwright.config.ts \
  --project=visual-desktop-light --project=visual-desktop-dark --project=visual-mobile-light \
  --update-snapshots
```

Then run the same command without `--update-snapshots`, review the changed PNGs in the diff and
commit them. If a port is held by a stale server, `reuseExistingServer` will reuse it and you may
see old UI; stop it or use a fresh server on other ports by setting `E2E_MOCK_PORT` (default 4010)
and `E2E_WEB_PORT` (default 4173), for example
`E2E_MOCK_PORT=4710 E2E_WEB_PORT=4873 pnpm --filter @magnet/web-app test:e2e`.

On CI a failing screenshot uploads the expected, actual and diff images in the `playwright-report`
artifact.
