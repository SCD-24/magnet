import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CommandRun, ComposerCommands, ComposerIO } from './composerCommands';
import { unknownCommandNotice, type CommandRegistry, type Resolution } from './registry';
import type { CommandArgs, CommandContext, NoticeCard, SlashCommand, Surface } from './types';

export interface PostedNotice {
  id: number;
  threadId: string;
  card: NoticeCard;
}

export interface HostBindings {
  threadId: string;
  notify: (card: NoticeCard) => void;
  withdraw: (card: NoticeCard) => void;
  isOpen: () => boolean;
  attachedFiles: () => number;
  setComposerText: (text: string) => void;
  openFilePicker: () => void;
  beginLeaving: (command: string) => () => void;
}

export interface CommandHostArgs {
  surface: Surface;
  registry: CommandRegistry;
  threadId: string | undefined;
  context: (bound: HostBindings) => CommandContext;
}

export interface CommandHost {
  composer: ComposerCommands;
  notices: readonly PostedNotice[];
  dismiss: (id: number) => void;
  announcement: string;
}

const NO_THREAD = '';
const LOADING_NOTICE: NoticeCard = {
  title: 'This conversation is still loading. Try again in a moment.',
  tone: 'error',
};
const NO_FILES_NOTICE: NoticeCard = { title: 'Files cannot be attached here.', tone: 'error' };
export const PASTE_COMMAND_TITLE = 'A long paste cannot go with a command';
const REPEAT_MARK = ' ';

function spoken(card: NoticeCard): string {
  return card.body ? `${card.title}. ${card.body}` : card.title;
}

function nextAnnouncement(card: NoticeCard, previous: string): string {
  const text = spoken(card);
  return previous === text ? text + REPEAT_MARK : text;
}

function failureNotice(name: string, error: unknown): NoticeCard {
  const reason = error instanceof Error && error.message ? error.message : 'Something went wrong.';
  return { title: `/${name} failed`, body: reason, tone: 'error' };
}

function useNotices(threadKey: string) {
  const [posted, setPosted] = useState<readonly PostedNotice[]>([]);
  const [announcement, setAnnouncement] = useState('');
  const open = useRef(threadKey);
  const nextId = useRef(0);
  useLayoutEffect(() => {
    open.current = threadKey;
  }, [threadKey]);
  const post = useCallback((threadId: string, card: NoticeCard) => {
    nextId.current += 1;
    const notice = { id: nextId.current, threadId, card };
    setPosted((all) => [...all, notice]);
    if (threadId === open.current) setAnnouncement((previous) => nextAnnouncement(card, previous));
  }, []);
  const dismiss = useCallback((id: number) => {
    setPosted((all) => all.filter((notice) => notice.id !== id));
  }, []);
  const withdraw = useCallback((card: NoticeCard) => {
    setPosted((all) => all.filter((notice) => notice.card !== card));
  }, []);
  const notices = posted.filter((notice) => notice.threadId === threadKey);
  return { notices, post, dismiss, withdraw, announcement, open };
}

type Notices = ReturnType<typeof useNotices>;

function useAlive() {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

interface Leaving {
  threadId: string;
  command: string;
}

function useLeaving(alive: { current: boolean }) {
  const [leaving, setLeaving] = useState<Leaving>();
  const begin = (threadId: string) => (command: string) => {
    const mine = { threadId, command };
    setLeaving(mine);
    return (): void => {
      if (alive.current) setLeaving((now) => (now === mine ? undefined : now));
    };
  };
  const on = (threadId: string | undefined): string | undefined =>
    leaving?.threadId === threadId ? leaving?.command : undefined;
  return { on, begin };
}

type Leaves = ReturnType<typeof useLeaving>;

interface BindDeps {
  notices: Notices;
  beginLeaving: (command: string) => () => void;
  io: ComposerIO;
  isOpen: () => boolean;
  screen: () => ComposerIO | null;
}

function bind(
  threadId: string,
  { notices, io, isOpen, screen, beginLeaving }: BindDeps,
): HostBindings {
  return {
    threadId,
    notify: (card: NoticeCard) => notices.post(threadId, card),
    withdraw: notices.withdraw,
    isOpen,
    attachedFiles: () => (screen() ?? io).attached().files,
    setComposerText: (text: string) => {
      if (isOpen()) io.setText(text);
    },
    openFilePicker: () => {
      if (isOpen() && !io.openFilePicker()) notices.post(threadId, NO_FILES_NOTICE);
    },
    beginLeaving,
  };
}

function runGuarded(
  command: SlashCommand,
  ctx: CommandContext,
  args: CommandArgs,
  onError: (error: unknown) => void,
): Promise<void> {
  try {
    return Promise.resolve(command.run(ctx, args)).catch(onError);
  } catch (error) {
    onError(error);
    return Promise.resolve();
  }
}

interface ExecuteDeps {
  args: CommandHostArgs;
  leaving: Leaves;
  notices: Notices;
  alive: { current: boolean };
  screen: () => ComposerIO | null;
}

function takesFreeText({ freeText }: SlashCommand, args: CommandArgs): boolean {
  return typeof freeText === 'function' ? freeText(args) : freeText === true;
}

function pasteRefusal(run: CommandRun, { command, args }: Known): NoticeCard | undefined {
  if (!takesFreeText(command, args) || run.io.attached().commandPastes === 0) return undefined;
  const body =
    `Nothing was sent. /${command.name} takes typed text only, and the long paste became a ` +
    'file it cannot carry. Shorten the text, or send the file as a message.';
  return { title: PASTE_COMMAND_TITLE, body, tone: 'error' };
}

function restoreDraft(run: CommandRun, isOpen: () => boolean): void {
  const now = run.io.getText().trim();
  if (isOpen() && (now === '' || now === run.text)) run.io.setText(run.text);
}

function runNotices(run: CommandRun, bound: HostBindings, isOpen: () => boolean) {
  let running = true;
  const notify = (card: NoticeCard): void => {
    bound.notify(card);
    if (running && card.tone === 'error') restoreDraft(run, isOpen);
  };
  const ended = (): void => {
    running = false;
  };
  return { notify, ended };
}

type Known = Extract<Resolution, { kind: 'command' }>;

function start(deps: ExecuteDeps, run: CommandRun, threadId: string, resolution: Known): void {
  const { args, notices, alive, screen } = deps;
  const isOpen = (): boolean => alive.current && notices.open.current === threadId;
  const beginLeaving = deps.leaving.begin(threadId);
  const bound = bind(threadId, { notices, io: run.io, isOpen, screen, beginLeaving });
  const refusal = pasteRefusal(run, resolution);
  if (refusal) {
    bound.notify(refusal);
    return restoreDraft(run, isOpen);
  }
  const own = runNotices(run, bound, isOpen);
  const onError = (error: unknown): void => {
    bound.notify(failureNotice(resolution.command.name, error));
    restoreDraft(run, isOpen);
  };
  const ctx = args.context({ ...bound, notify: own.notify });
  void runGuarded(resolution.command, ctx, resolution.args, onError).finally(own.ended);
}

function executeOf(deps: ExecuteDeps) {
  return (run: CommandRun): void => {
    const { resolution } = run;
    const threadId = deps.args.threadId;
    if (threadId === undefined) {
      deps.notices.post(NO_THREAD, LOADING_NOTICE);
      return restoreDraft(run, () => true);
    }
    if (resolution.kind === 'unknown')
      return deps.notices.post(threadId, unknownCommandNotice(resolution.name));
    start(deps, run, threadId, resolution);
  };
}

export function useCommandHost(args: CommandHostArgs): CommandHost {
  const notices = useNotices(args.threadId ?? NO_THREAD);
  const alive = useAlive();
  const leaving = useLeaving(alive);
  const lastIO = useRef<ComposerIO | null>(null);
  const connected = useRef<ComposerIO | null>(null);
  const execute = executeOf({ args, notices, alive, leaving, screen: () => connected.current });
  const composer: ComposerCommands = {
    surface: args.surface,
    registry: args.registry,
    leaving: leaving.on(args.threadId),
    execute: (run) => {
      lastIO.current = run.io;
      execute(run);
    },
    connect: (io) => {
      connected.current = io;
    },
  };
  const dismiss = (id: number): void => {
    notices.dismiss(id);
    lastIO.current?.focus();
  };
  return { composer, notices: notices.notices, dismiss, announcement: notices.announcement };
}
