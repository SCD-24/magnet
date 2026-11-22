// Runs before first paint (plain, blocking script in <head>) so the stored theme never flashes.
// Static file so the CSP can use script-src 'self' without hashes or 'unsafe-inline'.
try {
  var t = localStorage.getItem('magnet.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch (e) {}

// Zod 4 probes `new Function('')` (once, lazily, on the first object schema) to decide whether to
// JIT-compile parsers. Under the production CSP (script-src 'self', no 'unsafe-eval') the throw is
// caught but the browser still reports a script-src violation (blockedURI=eval). Zod reads its
// global config from `globalThis.__zod_globalConfig` when it is first evaluated and skips the
// probe when `jitless` is set. Schemas are built at module load of the bundle (api-contract),
// before any app code could call `z.config()`, so the flag is set here: this classic script runs
// first and, being a same-origin file, is allowed by the CSP. Parsing results are unchanged.
globalThis.__zod_globalConfig = Object.assign(globalThis.__zod_globalConfig || {}, {
  jitless: true,
});
