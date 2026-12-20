import { useEffect, useLayoutEffect, useRef, type TextareaHTMLAttributes } from 'react';
import { autosize } from '../chat/autosize';

const MOBILE_QUERY = '(max-width: 639px)';

export interface AutoTextareaProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'onChange' | 'rows' | 'value'
> {
  value: string;
  onChange: (value: string) => void;
  minLines: number;
  maxLines: number;
  mobileMaxLines?: number;
}

function capFor(maxLines: number, mobileMaxLines?: number): number {
  const mobile = typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_QUERY).matches;
  return mobile && mobileMaxLines !== undefined ? Math.min(maxLines, mobileMaxLines) : maxLines;
}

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
