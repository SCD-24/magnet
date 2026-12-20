export const MAX_LINES = 8;

export interface FitInput {
  scrollHeight: number;
  lineHeight: number;
  paddingY: number;
  maxLines?: number;
  minLines?: number;
}

export interface AutosizeOptions {
  minLines?: number;
  maxLines?: number;
}

export interface FitResult {
  height: number;
  scrollable: boolean;
}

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
