import type { SwitcherItem, SwitcherResult } from './quickSwitcherMatch';

export const LISTBOX_ID = 'qs-listbox';

export const NEW_OPTION_ID = 'qs-option-new';

export interface SwitcherOption {
  id: string;
  item?: SwitcherItem;
}

export function optionId(item: SwitcherItem): string {
  return `qs-option-${item.kind}-${item.id}`;
}

export function flattenOptions(result: SwitcherResult): SwitcherOption[] {
  const rows = result.sections.flatMap((section) => section.items);
  return [...rows.map((item) => ({ id: optionId(item), item })), { id: NEW_OPTION_ID }];
}

export interface ChooseHandlers {
  onChooseAgent: (id: string) => void;
  onChooseRoom: (id: string) => void;
  onUnhide: (id: string) => void;
  onNewAgent: (prefill?: string) => void;
  onPushRecent: (id: string) => void;
  onClose: (options?: { focusComposer?: boolean }) => void;
}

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
