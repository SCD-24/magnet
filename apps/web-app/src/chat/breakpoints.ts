/** Widest viewport (px) of the mobile layout: header with a menu button and a left drawer. */
export const MOBILE_MAX_WIDTH = 639;

/** Widest viewport (px) of the tablet layout: 64px icon rail and a right-sheet agent panel. */
export const TABLET_MAX_WIDTH = 1023;

/** Media query matching the mobile layout (under 640px). */
export const MOBILE_QUERY = `(max-width: ${MOBILE_MAX_WIDTH}px)`;

/** Media query matching the tablet layout (640 to 1023px). */
export const TABLET_QUERY = `(min-width: ${MOBILE_MAX_WIDTH + 1}px) and (max-width: ${TABLET_MAX_WIDTH}px)`;
