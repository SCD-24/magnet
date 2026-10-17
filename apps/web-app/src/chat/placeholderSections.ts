/** Single switch for the Routines placeholder section in the agent panel. */
export const SHOW_ROUTINES_PLACEHOLDER = false;

/** One control-free "coming soon" section of the agent panel. */
export interface PlaceholderSectionDef {
  id: string;
  title: string;
  description: string;
}

const ROUTINES: PlaceholderSectionDef = {
  id: 'routines',
  title: 'Routines',
  description: 'Scheduled and recurring work for this agent.',
};

/**
 * The placeholder sections to render, in order, honouring their flag constants. Computer is no
 * longer a placeholder: it has its own tab with a live status and view.
 * @param flags - optional overrides for the flag constants (tests).
 * @returns the enabled section definitions.
 */
export function enabledPlaceholderSections(
  flags: { routines: boolean } = { routines: SHOW_ROUTINES_PLACEHOLDER },
): PlaceholderSectionDef[] {
  return flags.routines ? [ROUTINES] : [];
}
