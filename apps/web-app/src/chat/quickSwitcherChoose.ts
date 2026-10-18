import type { SwitcherItem, SwitcherResult } from './quickSwitcherMatch';

/** DOM id of the listbox. */
export const LISTBOX_ID = 'qs-listbox';

/** DOM id of the always-last New agent option. */
export const NEW_OPTION_ID = 'qs-option-new';

/** One selectable option: an agent or room row, or (without item) the New agent row. */
export interface SwitcherOption {
  id: string;
  item?: SwitcherItem;
}

/**
 * Unique DOM id of an agent or room option.
 * @param item - the row.
 * @returns the id.
 */
export function optionId(item: SwitcherItem): string {
  return `qs-option-${item.kind}-${item.id}`;
}

/**
 * Every selectable option in display order, the New agent row last.
 * @param result - the matcher result.
 * @returns the options.
 */
export function flattenOptions(result: SwitcherResult): SwitcherOption[] {
  const rows = result.sections.flatMap((section) => section.items);
  return [...rows.map((item) => ({ id: optionId(item), item })), { id: NEW_OPTION_ID }];
}

/** Callbacks a choice may trigger. */
export interface ChooseHandlers {
  onChooseAgent: (id: string) => void;
  onChooseRoom: (id: string) => void;
  onUnhide: (id: string) => void;
  onNewAgent: (prefill?: string) => void;
  onPushRecent: (id: string) => void;
  onClose: (options?: { focusComposer?: boolean }) => void;
}

/**
 * Performs the action of a chosen option.
 * @param option - the chosen option.
 * @param prefill - the New agent prefill (the query when nothing matched).
 * @param handlers - the callbacks.
 */
export function chooseOption(
  option: SwitcherOption,
  prefill: string | undefined,
  handlers: ChooseHandlers,
): void {
  const { item } = option;
  if (!item) {
    handlers.onClose();
    if (prefill === undefined) handlers.onNewAgent();
    else handlers.onNewAgent(prefill);
    return;
  }
  handlers.onPushRecent(item.id);
  if (item.kind === 'agent') {
    if (item.hidden) handlers.onUnhide(item.id);
    handlers.onChooseAgent(item.id);
  } else {
    handlers.onChooseRoom(item.id);
  }
  handlers.onClose({ focusComposer: true });
}
