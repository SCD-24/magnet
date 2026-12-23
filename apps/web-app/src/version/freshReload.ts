const STEP_TIMEOUT_MS = 2000;
const TOTAL_TIMEOUT_MS = 6000;

function within(work: () => Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    const finish = (): void => {
      clearTimeout(timer);
      resolve();
    };
    try {
      work().then(finish, finish);
    } catch {
      finish();
    }
  });
}

async function findRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return undefined;
  let found: ServiceWorkerRegistration | undefined;
  await within(async () => {
    found = await navigator.serviceWorker.getRegistration();
  }, STEP_TIMEOUT_MS);
  return found;
}

async function clearCaches(): Promise<void> {
  if (typeof caches === 'undefined') return;
  await within(async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
  }, STEP_TIMEOUT_MS);
}

async function dropOfflineState(): Promise<void> {
  const registration = await findRegistration();
  if (registration) await within(() => registration.update(), STEP_TIMEOUT_MS);
  await clearCaches();
  if (registration) await within(() => registration.unregister(), STEP_TIMEOUT_MS);
}

export async function reloadFresh(reload: () => void): Promise<void> {
  await within(dropOfflineState, TOTAL_TIMEOUT_MS);
  reload();
}
