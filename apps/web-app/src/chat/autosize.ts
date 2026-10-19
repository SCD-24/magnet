/** Most lines the composer textarea shows before it scrolls. */
export const MAX_LINES = 8;

/** Measurements needed to size a textarea to its content. */
export interface FitInput {
  /** Full content height including padding (element.scrollHeight). */
  scrollHeight: number;
  /** Height of one text line in px. */
  lineHeight: number;
  /** Top plus bottom padding in px. */
  paddingY: number;
  /** Line cap; defaults to MAX_LINES. */
  maxLines?: number;
  /** Line floor; defaults to one line. */
  minLines?: number;
}

/** Line bounds of one textarea. */
export interface AutosizeOptions {
  minLines?: number;
  maxLines?: number;
}

/** Height to apply and whether the textarea must scroll. */
export interface FitResult {
  height: number;
  scrollable: boolean;
}

/**
 * Computes the textarea height: grows with content from minLines (one by default) up to maxLines,
 * then scrolls.
 * @param input - measured content height, line height, vertical padding and optional bounds.
 * @returns the height in px and whether the content overflows the cap.
 */
export function fitHeight(input: FitInput): FitResult {
  const { scrollHeight, lineHeight, paddingY, maxLines = MAX_LINES, minLines = 1 } = input;
  const min = lineHeight * minLines + paddingY;
  const max = lineHeight * maxLines + paddingY;
  return {
    height: Math.min(Math.max(scrollHeight, min), max),
    scrollable: scrollHeight > max,
  };
}

function pixels(value: string): number {
  return Number.parseFloat(value);
}

/**
 * Resizes a textarea to fit its content within the line cap.
 * Does nothing when the line height cannot be measured (e.g. no layout engine).
 * @param area - the textarea to resize.
 * @param options - optional line floor and cap; the composer's one-to-eight lines by default.
 */
export function autosize(area: HTMLTextAreaElement, options: AutosizeOptions = {}): void {
  const style = window.getComputedStyle(area);
  const lineHeight = pixels(style.lineHeight);
  if (!Number.isFinite(lineHeight)) return;
  const paddingY = pixels(style.paddingTop) + pixels(style.paddingBottom);
  area.style.height = 'auto';
  const { height, scrollable } = fitHeight({
    scrollHeight: area.scrollHeight,
    lineHeight,
    paddingY: Number.isFinite(paddingY) ? paddingY : 0,
    ...options,
  });
  area.style.height = `${height}px`;
  area.style.overflowY = scrollable ? 'auto' : 'hidden';
}
