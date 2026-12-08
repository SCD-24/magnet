import type { ChipIcon, ChipTone } from './secretWhereCopy';

/** Path data of each 12px icon; every shape differs, so the state never rests on colour. */
const SHAPES: Record<ChipIcon, string[]> = {
  shield: [
    'M6 1 10.5 2.8V6C10.5 8.4 8.6 10.2 6 11 3.4 10.2 1.5 8.4 1.5 6V2.8Z',
    'M4 6l1.5 1.5L8 4.8',
  ],
  check: ['M6 1.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z', 'M4 6l1.5 1.5L8 4.8'],
  warning: ['M6 1.5 11 10.5H1Z', 'M6 5v2.4', 'M6 8.6v.4'],
  clock: ['M6 1.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z', 'M6 3.5V6l1.8 1.2'],
  dash: ['M6 1.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z', 'M3.8 6h4.4'],
  slash: ['M6 1.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z', 'M2.9 9.1 9.1 2.9'],
  question: [
    'M6 1.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z',
    'M4.6 4.7a1.4 1.4 0 1 1 2 1.2C6.2 6.1 6 6.4 6 6.8',
    'M6 8.4v.2',
  ],
};

/**
 * A 12px icon for a state. Decorative: the words next to it carry the meaning.
 * @param props - the shape and the colour family.
 * @returns the SVG, hidden from assistive technology.
 */
export function WhereIcon({ icon, tone }: { icon: ChipIcon; tone: ChipTone }) {
  return (
    <svg
      className={`where-icon where-tone-${tone}`}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {SHAPES[icon].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

/**
 * The state chip: icon plus words. The text keeps the normal text colour; only the border and
 * the icon take the state's colour.
 * @param props - the chip text, icon and tone.
 * @returns the chip.
 */
export function WhereChip(props: { text: string; icon: ChipIcon; tone: ChipTone }) {
  return (
    <span className={`where-chip where-tone-${props.tone}`}>
      <WhereIcon icon={props.icon} tone={props.tone} />
      <span className="where-chip-text">{props.text}</span>
    </span>
  );
}
