export const CLAMP_CHARS = 280;
export const DECISIONS_CAP = 50;
export const PANEL_ID = 'decisions-panel';
export const CHIP_LABEL = 'Decisions';
export const HELP_TEXT = 'Kept word for word when earlier messages are summarised. Read only.';
export const WEB_PILL_TEXT = 'Based on web content';
export const PILL_NOTE =
  '"Based on web content" means the agent wrote this after reading content from the web.';
export const EMPTY_TEXT = 'No decisions recorded in this chat yet.';
export const EMPTY_HELP =
  'When you and an agent agree something worth keeping, the agent can record it here.';
export const LOADING_TEXT = 'Loading decisions…';
export const LOAD_FAILED_TEXT = 'Could not load decisions.';
export const CAP_TEXT = "50 of 50 decisions. The agent can't record more.";
export const USER_AUTHOR_TEXT = 'Added by you';
export const GONE_AUTHOR_TEXT = 'Recorded by an agent that is no longer available';
export const SHOW_MORE = 'Show more';
export const SHOW_LESS = 'Show less';

export type DecisionsScope = 'chat' | 'room';

export const panelTitle = (scope: DecisionsScope): string => `Decisions in this ${scope}`;
export const staleText = (time: string): string =>
  `Could not refresh. Showing the list from ${time}.`;
