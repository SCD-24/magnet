function MarkShapes() {
  return (
    <>
      <rect width="192" height="192" rx="44" fill="#14123a" />
      <path
        d="M52 132V84a44 44 0 0 1 88 0v48"
        fill="none"
        stroke="#6d5dfc"
        strokeWidth="22"
        strokeLinecap="butt"
      />
      <rect x="41" y="122" width="22" height="20" rx="2" fill="#f6f5ff" />
      <rect x="129" y="122" width="22" height="20" rx="2" fill="#f6f5ff" />
      <rect x="73" y="67" width="14" height="31" rx="7" fill="#f6f5ff" />
      <rect x="105" y="67" width="14" height="31" rx="7" fill="#f6f5ff" />
    </>
  );
}

function Mark() {
  return (
    <g transform="translate(16 8) scale(0.75)">
      <MarkShapes />
    </g>
  );
}

/**
 * The magnet mark on its own (decorative), for places where the wordmark is too wide.
 * @returns the mark.
 */
export function MagnetMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 192 192" aria-hidden="true" focusable="false">
      <MarkShapes />
    </svg>
  );
}

function Name() {
  return (
    <text
      x="180"
      y="104"
      fontFamily="Space Grotesk, Inter, sans-serif"
      fontWeight="700"
      fontSize="76"
      letterSpacing="-2"
      fill="currentColor"
    >
      magnet
    </text>
  );
}

/**
 * Lowercase magnet wordmark, shown at the top of the agent rail (see RailBrand).
 * Inlined, not an img, so the self-hosted Space Grotesk face is used.
 * The name uses currentColor so it follows --color-text; the mark keeps its own accents.
 * public/brand/logo-wordmark.svg is the same drawing with light-theme ink for standalone use.
 * @returns the wordmark.
 */
export function Wordmark() {
  return (
    <svg className="brand-wordmark" viewBox="0 0 560 160" role="img" aria-label="magnet">
      <Mark />
      <Name />
    </svg>
  );
}

/**
 * The wordmark as the page heading at the top of the agent rail.
 * @returns the heading.
 */
export function RailBrand() {
  return (
    <h1 className="rail-brand">
      <Wordmark />
    </h1>
  );
}
