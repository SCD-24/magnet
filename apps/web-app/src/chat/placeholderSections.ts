/** Single switch for the Routines placeholder section in the agent panel. */
export const SHOW_ROUTINES_PLACEHOLDER = true;

/** Single switch for the Computer placeholder section in the agent panel. */
export const SHOW_COMPUTER_PLACEHOLDER = true;

/** One control-free "coming soon" section of the agent panel. */
export interface PlaceholderSectionDef {
  id: string;
  title: string;
  description: string;
}

const ROUTINES: PlaceholderSectionDef = {
  id: 'routines',
  title: 'Routines',
  description: 'Scheduled and recurring work for this agent will be managed here.',
};

const COMPUTER: PlaceholderSectionDef = {
  id: 'computer',
  title: 'Computer',
  description: 'Computer access for this agent will be configured here.',
};

/**
 * The placeholder sections to render, in order, honouring their flag constants.
 * @param flags - optional overrides for the flag constants (tests).
 * @returns the enabled section definitions.
 */
export function enabledPlaceholderSections(
  flags: { routines: boolean; computer: boolean } = {
    routines: SHOW_ROUTINES_PLACEHOLDER,
    computer: SHOW_COMPUTER_PLACEHOLDER,
  },
): PlaceholderSectionDef[] {
  return [flags.routines ? ROUTINES : null, flags.computer ? COMPUTER : null].filter(
    (section): section is PlaceholderSectionDef => section !== null,
  );
}
