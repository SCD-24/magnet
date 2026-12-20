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

export function Wordmark() {
  return (
    <svg className="brand-wordmark" viewBox="0 0 560 160" role="img" aria-label="magnet">
      <Mark />
      <Name />
    </svg>
  );
}

export function RailBrand() {
  return (
    <h1 className="rail-brand">
      <Wordmark />
    </h1>
  );
}
