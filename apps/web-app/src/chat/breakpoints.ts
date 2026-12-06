/** Widest viewport (px) of the mobile layout: header with a menu button and a left drawer. */
export const MOBILE_MAX_WIDTH = 639;

/** Widest viewport (px) of the tablet layout: 64px icon rail and a right-sheet agent panel. */
export const TABLET_MAX_WIDTH = 1023;

/** Media query matching the mobile layout (under 640px). */
export const MOBILE_QUERY = `(max-width: ${MOBILE_MAX_WIDTH}px)`;

/** Media query matching the tablet and phone layouts (under 1024px), where the rail hides its first-room hint. */
export const NARROW_QUERY = `(max-width: ${TABLET_MAX_WIDTH}px)`;
