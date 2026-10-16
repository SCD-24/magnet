/** jsdom (v20) has no PointerEvent; installs a MouseEvent-based stand-in carrying pointerType. */
export function installPointerEvent(): void {
  if ('PointerEvent' in window) return;
  class PointerEventStandIn extends MouseEvent {
    readonly pointerType: string;

    constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
      super(type, init);
      this.pointerType = init.pointerType ?? '';
    }
  }
  Object.defineProperty(window, 'PointerEvent', {
    value: PointerEventStandIn,
    configurable: true,
    writable: true,
  });
}
