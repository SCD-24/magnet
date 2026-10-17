# web-app E2E

Playwright specs run against the fixture-backed mock API in `e2e/mock/` and the Vite dev server.
Both are started by `e2e/playwright.config.ts`.

```sh
pnpm --filter @magnet/web-app test:e2e
```

## Visual snapshots

`visual.spec.ts` captures eight core screens with `toHaveScreenshot`: main, thread (pending
approval), account menu, settings, settings appearance, agent panel, model picker and the agent
row context menu. It runs only under three projects, so every other spec stays in `chromium`:

| Project                | Viewport | Colour scheme | Baselines                                 |
| ---------------------- | -------- | ------------- | ----------------------------------------- |
| `visual-desktop-light` | 1280×800 | light         | 8                                         |
| `visual-desktop-dark`  | 1280×800 | dark          | 8                                         |
| `visual-mobile-light`  | 390×844  | light         | 7 (no context menu: the rail is a select) |

Baselines live in `e2e/visual.spec.ts-snapshots/` as `<screen>-<project>-linux.png`.
A screenshot fails when more than 1% of its pixels differ (`maxDiffPixelRatio` in the config).

Determinism: animations are disabled, the thread's approval expiry is relative to the request, and
`support/visual.ts` forces Liberation fonts on the test page so a baseline does not depend on which
of Inter, Space Grotesk or JetBrains Mono the machine has installed.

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
see old UI; stop it or use a fresh server on other ports.

On CI a failing screenshot uploads the expected, actual and diff images in the `playwright-report`
artifact.
