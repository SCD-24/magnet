import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';

/** Lines shown before Show all; the CSS clamp (.profile-clamp) uses the same count. */
const CLAMP_LINES = 4;

/** Whether the text is taller than the clamp; false where layout cannot be measured. */
function overflowsClamp(element: HTMLElement): boolean {
  const lineHeight = Number.parseFloat(window.getComputedStyle(element).lineHeight);
  if (!Number.isFinite(lineHeight)) return false;
  return element.scrollHeight > lineHeight * CLAMP_LINES + 1;
}

/** Re-measures when the element's width changes, so a reflow keeps the clamp right. */
function useRemeasure(body: { current: HTMLElement | null }, measure: () => void): void {
  useEffect(() => {
    const element = body.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [body, measure]);
}

interface Clamp {
  body: RefObject<HTMLDivElement | null>;
  overflows: boolean;
  full: number;
}

/** Measures the text against the clamp on every text change and width change. */
function useClamp(text: string): Clamp {
  const body = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [full, setFull] = useState(0);
  const measure = useCallback(() => {
    const element = body.current;
    if (!element) return;
    setFull(element.scrollHeight);
    setOverflows(overflowsClamp(element));
  }, []);
  useLayoutEffect(measure, [measure, text]);
  useRemeasure(body, measure);
  return { body, overflows, full };
}

interface ToggleProps {
  open: boolean;
  controls: string;
  onToggle: () => void;
}

function Toggle({ open, controls, onToggle }: ToggleProps) {
  return (
    <button
      type="button"
      className="button button-sm profile-toggle"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
    >
      {open ? 'Show less' : 'Show all'}
    </button>
  );
}

/**
 * Long text clamped to four lines with a Show all / Show less button, which appears only when the
 * text overflows. The height animates on the fast motion token (none under reduced motion).
 * @param props - the text to show.
 * @returns the clamped text and its toggle.
 */
export function ClampedText({ text }: { text: string }) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const { body, overflows, full } = useClamp(text);
  const open = expanded && overflows;
  return (
    <>
      <div
        id={id}
        ref={body}
        className="profile-clamp"
        style={open ? { maxHeight: full } : undefined}
      >
        {text}
      </div>
      {overflows && <Toggle open={open} controls={id} onToggle={() => setExpanded(!open)} />}
    </>
  );
}
