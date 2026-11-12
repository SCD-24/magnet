/**
 * Runs `run` one call at a time: a call made while one is running makes it run once more
 * afterwards instead of overlapping it.
 * @param run - the work.
 * @param isActive - false once the caller is gone; the repeat is then dropped.
 * @returns the trigger.
 */
export function singleFlight(run: () => Promise<void>, isActive: () => boolean): () => void {
  let running = false;
  let again = false;
  const loop = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    do {
      again = false;
      await run();
    } while (again && isActive());
    running = false;
  };
  return () => void loop();
}
