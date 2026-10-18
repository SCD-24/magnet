/** The parts of a noVNC RFB client the live view uses. */
export interface RfbClient {
  /** True: input is never sent. */
  viewOnly: boolean;
  /** True: the canvas is scaled to fit its target. */
  scaleViewport: boolean;
  focusOnClick: boolean;
  /** True: the remote pointer is drawn as a dot (input is on). */
  showDotCursor: boolean;
  /** Moves keyboard focus into the canvas. */
  focus(): void;
  addEventListener(type: 'connect' | 'disconnect', listener: (event: Event) => void): void;
  /** Closes the connection. */
  disconnect(): void;
}

/** Constructor of noVNC's RFB client; it takes an already-created WebSocket as its channel. */
export type RfbConstructor = new (
  target: HTMLElement,
  channel: WebSocket,
  options?: { shared?: boolean },
) => RfbClient;

let pending: Promise<RfbConstructor> | undefined;

/**
 * Loads noVNC on first use so it stays out of the main bundle. A failed load is not cached, so
 * the next attempt retries.
 * @returns the RFB constructor.
 */
export function loadRfb(): Promise<RfbConstructor> {
  pending ??= import('@novnc/novnc').then((module) => module.default as RfbConstructor);
  pending.catch(() => {
    pending = undefined;
  });
  return pending;
}
