import { useEffect, useLayoutEffect, useRef, type TextareaHTMLAttributes } from 'react';
import { autosize } from '../chat/autosize';

/** Matches the panel's full-screen breakpoint in agentPanel.css. */
const MOBILE_QUERY = '(max-width: 639px)';

/** Props of AutoTextarea. */
export interface AutoTextareaProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'onChange' | 'rows' | 'value'
> {
  value: string;
  onChange: (value: string) => void;
  /** Rows shown when the text is short. */
  minLines: number;
  /** Rows after which the textarea scrolls. */
  maxLines: number;
  /** Row cap under 640px, when it is lower than maxLines. */
  mobileMaxLines?: number;
}

function capFor(maxLines: number, mobileMaxLines?: number): number {
  const mobile = typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_QUERY).matches;
  return mobile && mobileMaxLines !== undefined ? Math.min(maxLines, mobileMaxLines) : maxLines;
}

/**
 * A textarea that grows with its text from minLines to maxLines (a lower cap on small screens).
 * @param props - the textarea attributes, the value callback and the row bounds.
 * @returns the textarea.
 */
export function AutoTextarea(props: AutoTextareaProps) {
  const { value, onChange, minLines, maxLines, mobileMaxLines, ...rest } = props;
  const area = useRef<HTMLTextAreaElement>(null);
  const fit = (): void => {
    if (area.current) {
      autosize(area.current, { minLines, maxLines: capFor(maxLines, mobileMaxLines) });
    }
  };
  useLayoutEffect(fit);
  useEffect(() => {
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  });
  return (
    <textarea
      {...rest}
      ref={area}
      rows={minLines}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
