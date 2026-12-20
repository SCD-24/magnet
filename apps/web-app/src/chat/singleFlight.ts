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
