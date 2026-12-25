export interface RfbClient {
  viewOnly: boolean;
  scaleViewport: boolean;
  focusOnClick: boolean;
  showDotCursor: boolean;
  qualityLevel?: number;
  focus(): void;
  addEventListener(type: 'connect' | 'disconnect', listener: (event: Event) => void): void;
  disconnect(): void;
}

export type RfbConstructor = new (
  target: HTMLElement,
  channel: WebSocket,
  options?: { shared?: boolean },
) => RfbClient;

let pending: Promise<RfbConstructor> | undefined;

export function loadRfb(): Promise<RfbConstructor> {
  if (!pending) {
    pending = import('@novnc/novnc').then((module) => module.default as RfbConstructor);
    pending.catch(() => {
      pending = undefined;
    });
  }
  return pending;
}
