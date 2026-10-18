/**
 * Stand-in for noVNC's RFB client in E2E (the dev server aliases `@novnc/novnc` to this file). It
 * paints a fixed canvas into the target once the WebSocket opens and reports connect/disconnect
 * like the real client, so specs exercise the live view without a VNC server.
 */
const WIDTH = 640;
const HEIGHT = 400;
const WINDOW = { x: 40, y: 40, width: 360, height: 220 };
const TITLE = { x: 60, y: 90 };

function paint(canvas: HTMLCanvasElement): void {
  const context = canvas.getContext('2d');
  if (!context) return;
  const gradient = context.createLinearGradient(0, 0, WIDTH, HEIGHT);
  gradient.addColorStop(0, '#2b2a5c');
  gradient.addColorStop(1, '#5a49e8');
  context.fillStyle = gradient;
  context.fillRect(0, 0, WIDTH, HEIGHT);
  context.fillStyle = '#ffffff';
  context.fillRect(WINDOW.x, WINDOW.y, WINDOW.width, WINDOW.height);
  context.fillStyle = '#17152b';
  context.font = '24px sans-serif';
  context.fillText('Magnet desktop', TITLE.x, TITLE.y);
}

/** The subset of noVNC's RFB the live view uses. */
export default class RFB extends EventTarget {
  scaleViewport = false;
  showDotCursor = false;
  private canvas: HTMLCanvasElement | undefined;
  private input = { viewOnly: false, focusOnClick: true };
  private done = false;

  constructor(
    private readonly target: HTMLElement,
    private readonly channel: WebSocket,
  ) {
    super();
    const open = (): void => {
      if (this.done) return;
      this.canvas = document.createElement('canvas');
      this.canvas.width = WIDTH;
      this.canvas.height = HEIGHT;
      this.canvas.setAttribute('data-testid', 'rfb-canvas');
      this.canvas.style.cssText = 'display:block;width:100%;height:100%';
      this.canvas.tabIndex = 0;
      this.canvas.setAttribute('data-view-only', String(this.input.viewOnly));
      this.canvas.setAttribute('data-focus-on-click', String(this.input.focusOnClick));
      paint(this.canvas);
      this.target.appendChild(this.canvas);
      this.dispatchEvent(new Event('connect'));
    };
    if (channel.readyState === WebSocket.OPEN) open();
    else channel.addEventListener('open', open);
  }

  get viewOnly(): boolean {
    return this.input.viewOnly;
  }

  set viewOnly(value: boolean) {
    this.input.viewOnly = value;
    this.canvas?.setAttribute('data-view-only', String(value));
  }

  get focusOnClick(): boolean {
    return this.input.focusOnClick;
  }

  set focusOnClick(value: boolean) {
    this.input.focusOnClick = value;
    this.canvas?.setAttribute('data-focus-on-click', String(value));
  }

  /** Focuses the canvas like noVNC does, so keyboard input would reach the remote desktop. */
  focus(): void {
    this.canvas?.focus();
  }

  disconnect(): void {
    if (this.done) return;
    this.done = true;
    this.canvas?.remove();
    this.channel.close();
    this.dispatchEvent(new Event('disconnect'));
  }
}
