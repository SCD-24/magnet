import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';

const CLAMP_LINES = 4;

function overflowsClamp(element: HTMLElement): boolean {
  const lineHeight = Number.parseFloat(window.getComputedStyle(element).lineHeight);
  if (!Number.isFinite(lineHeight)) return false;
  return element.scrollHeight > lineHeight * CLAMP_LINES + 1;
}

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
