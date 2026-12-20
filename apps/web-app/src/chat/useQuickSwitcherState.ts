import { useEffect, useState } from 'react';
import {
  chooseOption,
  flattenOptions,
  type ChooseHandlers,
  type SwitcherOption,
} from './quickSwitcherChoose';
import { matchQuickSwitcher, type MatchInput, type SwitcherResult } from './quickSwitcherMatch';

const ANNOUNCE_DELAY_MS = 250;

function countText(count: number): string {
  if (count === 0) return 'No results';
  return count === 1 ? '1 result' : `${count} results`;
}

function useAnnouncement(count: number, query: string): string {
  const [text, setText] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setText(countText(count)), ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [count, query]);
  return text;
}

export interface QuickSwitcherState {
  query: string;
  changeQuery: (query: string) => void;
  active: number;
  setActive: (index: number) => void;
  result: SwitcherResult;
  options: SwitcherOption[];
  announcement: string;
  choose: (index: number) => void;
}

export function useQuickSwitcherState(
  data: Omit<MatchInput, 'query'>,
  handlers: ChooseHandlers,
): QuickSwitcherState {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const result = matchQuickSwitcher({ ...data, query });
  const options = flattenOptions(result);
  const announcement = useAnnouncement(result.count, query);
  const changeQuery = (next: string): void => {
    setQuery(next);
    setActive(0);
  };
  const choose = (index: number): void => {
    const option = options[index];
    if (option) chooseOption(option, result.newAgent.query, handlers);
  };
  return { query, changeQuery, active, setActive, result, options, announcement, choose };
}
