import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { AttachmentRef } from '../api';
import { LIMITS_TEXT } from './attachmentLimits';
import { AttachButton, AttachmentTray, LIMITS_ID } from './AttachmentTray';
import { autosize } from './autosize';
import { useChatDrop } from './ChatDropScope';
import {
  isCommandText,
  routeSend,
  type ComposerCommands,
  type ComposerIO,
} from './commands/composerCommands';
import { SlashList } from './commands/SlashList';
import { needsArgs, useSlashPopup, type PickMode, type SlashControl } from './commands/slashPopup';
import type { SlashCommand } from './commands/types';
import {
  Announcements,
  HINT_ID,
  Hint,
  LIMIT_ID,
  LimitHint,
  useLimitAnnouncement,
  useRefusals,
} from './ComposerNotes';
import { useComposerIO } from './composerIO';
import { useFilesBlock } from './filesBlock';
import { isOverLimit, lengthNote, type LengthNote } from './messageLimit';
import { useMentions, MentionList, hasMention, type MentionControl } from './mentions';
import { usePasteText } from './pasteText';
import { useComposerTray, type AttachmentTarget, type Tray } from './useAttachments';

export interface ComposerDraft {
  text: string;
  nonce: number;
}

export interface ComposerProps {
  busy: boolean;
  onSend: (text: string, attachments?: AttachmentRef[]) => void;
  onSendNow?: (text: string, attachments?: AttachmentRef[]) => Promise<boolean>;
  sendNowFor?: (text: string) => boolean;
  attachments?: AttachmentTarget;
  draft?: ComposerDraft;
  focusOnMount?: boolean;
  handle?: string;
  mentionHandles?: readonly string[];
  noMentionHint?: string;
  disabled?: boolean;
  disabledReason?: string;
  commands?: ComposerCommands;
}

function useDraft(
  draft: ComposerDraft | undefined,
  setValue: (text: string) => void,
  ref: React.RefObject<HTMLTextAreaElement | null>,
) {
  const text = draft?.text;
  const nonce = draft?.nonce;
  useEffect(() => {
    if (text === undefined) return;
    setValue(text);
    const area = ref.current;
    if (!area) return;
    area.focus();
    area.setSelectionRange(text.length, text.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);
}

export const SEND_NOW_HELP = 'Stops what the agent is doing and sends this now';

interface PopupKeys {
  slash: SlashControl;
  pick: (command: SlashCommand, mode: PickMode) => void;
  mentions: MentionControl;
}

function enterSends(popups: PopupKeys, submit: () => void, submitNow?: () => void) {
  return (event: KeyboardEvent): void => {
    if (popups.slash.onKeyDown(event, popups.pick) || popups.mentions.onKeyDown(event)) return;
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    const now = submitNow && (event.ctrlKey || event.metaKey);
    if (now) submitNow();
    else submit();
  };
}

type Route = (text: string, post: (text: string) => void) => void;

interface SendArgs {
  value: string;
  props: Pick<ComposerProps, 'busy' | 'onSend' | 'onSendNow' | 'sendNowFor' | 'commands'>;
  clear: () => void;
  tray: Tray;
  io: ComposerIO;
}

function sendNowOf(
  onSendNow: ComposerProps['onSendNow'],
  text: string | null,
  refs: AttachmentRef[],
  done: () => void,
  route: Route,
) {
  if (!onSendNow) return undefined;
  return (): void => {
    if (text === null) return;
    route(text, (out) => {
      void onSendNow(out, refs.length > 0 ? refs : undefined).then((sent) => {
        if (sent) done();
      });
    });
  };
}

function routeOf(commands: ComposerCommands | undefined, io: ComposerIO, clear: () => void): Route {
  return (text, post) => {
    const route = routeSend(commands, text, io);
    if (route.kind === 'post') return post(route.text);
    if (route.known) clear();
    route.execute();
  };
}

function postOf(onSend: ComposerProps['onSend'], refs: AttachmentRef[], done: () => void) {
  return (text: string): void => {
    if (refs.length > 0) onSend(text, refs);
    else onSend(text);
    done();
  };
}

function useSend({ value, props, clear, tray, io }: SendArgs) {
  const { refs } = tray;
  const { onSend, onSendNow, commands } = props;
  const text = value.trim();
  const over = isOverLimit(value);
  const { blocked, whenOver } = useRefusals(over);
  const ready = (text.length > 0 || refs.length > 0) && !props.busy && !tray.uploading;
  const canSend = !over && (isCommandText(commands, text) || ready);
  const done = (): void => {
    clear();
    tray.clear();
  };
  const route = routeOf(commands, io, clear);
  const send = (): void => route(text, postOf(onSend, refs, done));
  const submit = canSend ? send : whenOver(() => undefined);
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submit();
  };
  const offered = props.sendNowFor?.(text) === false ? undefined : onSendNow;
  const sendNow = sendNowOf(offered, canSend ? text : null, refs, done, route);
  const submitNow = sendNow && whenOver(sendNow);
  const run = (command: string): void => route(command, () => undefined);
  return { canSend, over, blocked, onSubmit, submit, submitNow, run };
}

function useBox(props: ComposerProps) {
  const { draft, focusOnMount, mentionHandles, attachments, disabled, commands } = props;
  const { disabledReason } = props;
  const [value, setValue] = useState('');
  const noThread = attachments !== undefined && attachments.threadId === undefined;
  const block = useFilesBlock(commands?.leaving, disabled === true, disabledReason, noThread);
  const files = useComposerTray(attachments, disabled === true, block);
  const input = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const mentions = useMentions(mentionHandles, value, setValue, input);
  const slash = useSlashPopup(commands, value, setValue, input);
  useDraft(draft, setValue, input);
  useLayoutEffect(() => {
    if (input.current) autosize(input.current);
  }, [value]);
  useEffect(() => {
    if (focusOnMount) input.current?.focus();
  }, [focusOnMount]);
  const paste = usePasteText(files);
  return { value, setValue, input, form, mentions, slash, files, paste };
}

function useComposer(props: ComposerProps) {
  const box = useBox(props);
  const { setValue, input, form, slash, mentions, paste } = box;
  const clear = (): void => {
    setValue('');
    slash.close();
    paste.reset();
  };
  const io = useComposerIO(setValue, { input, form }, box.files, props.commands);
  const send = useSend({ value: box.value, props, clear, tray: box.files.tray, io });
  const pick = (command: SlashCommand, mode: PickMode): void => {
    if (mode === 'complete' || needsArgs(command)) slash.complete(command);
    else send.run(`/${command.name}`);
  };
  const onKeyDown = enterSends({ slash, pick, mentions }, send.submit, send.submitNow);
  const onCaret = (text: string, caret: number): void => {
    mentions.onCaret(text, caret);
    slash.onCaret(text, caret);
  };
  return { ...box, ...send, pick, onKeyDown, onCaret };
}

function popupInputProps(composer: ReturnType<typeof useComposer>) {
  const { slash, mentions } = composer;
  if (slash.open) return { ...mentions.inputProps, ...slash.inputProps };
  return { ...slash.inputProps, ...mentions.inputProps };
}

interface InputProps {
  composer: ReturnType<typeof useComposer>;
  placeholder: string;
  disabled: boolean;
  describedBy?: string;
}

function MessageInput({ composer, placeholder, disabled, describedBy }: InputProps) {
  const { value, setValue, input, onCaret, onKeyDown, paste, over } = composer;
  return (
    <textarea
      ref={input}
      rows={1}
      aria-label="Message"
      placeholder={placeholder}
      value={value}
      disabled={disabled}
      aria-describedby={describedBy}
      aria-invalid={over ? true : undefined}
      {...popupInputProps(composer)}
      onChange={(event) => {
        composer.files.block.dismiss();
        setValue(event.target.value);
        onCaret(event.target.value, event.target.selectionStart);
      }}
      onClick={(event) => onCaret(value, event.currentTarget.selectionStart)}
      onKeyDown={onKeyDown}
      onPaste={paste.onPaste}
    />
  );
}

function placeholderFor(handle: string | undefined, reason: string | undefined): string {
  if (reason) return reason;
  return handle ? `Message ${handle}…` : 'Message…';
}

function SendButton({ disabled }: { disabled: boolean }) {
  return (
    <button type="submit" className="button button-primary composer-send" disabled={disabled}>
      Send
    </button>
  );
}

function SendNowButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className="button composer-send-now"
      disabled={disabled}
      onClick={onClick}
      title={SEND_NOW_HELP}
      aria-keyshortcuts="Control+Enter Meta+Enter"
    >
      Send now
    </button>
  );
}

interface BoxProps {
  composer: ReturnType<typeof useComposer>;
  placeholder: string;
  disabled: boolean;
  describedBy?: string;
}

function boxClassOf({ over }: ReturnType<typeof useComposer>, highlighted: boolean): string {
  return (
    'composer-box' +
    (highlighted ? ' composer-box-dragging' : '') +
    (over ? ' composer-box-over' : '')
  );
}

function ComposerBox({ composer, placeholder, disabled, describedBy }: BoxProps) {
  const { files } = composer;
  const drop = useChatDrop(files);
  return (
    <div className={boxClassOf(composer, drop.highlighted)} {...drop.handlers}>
      {drop.overlay}
      {files.enabled && <AttachmentTray tray={files.tray} messageBox={composer.input} />}
      <MessageInput {...{ composer, placeholder, disabled, describedBy }} />
      <MentionList control={composer.mentions} />
      <SlashList control={composer.slash} onPick={composer.pick} />
      {files.enabled && (
        <AttachButton onFiles={files.tray.add} disabled={!files.tray.ready} block={files.block} />
      )}
      {composer.submitNow && (
        <SendNowButton disabled={!composer.canSend || disabled} onClick={composer.submitNow} />
      )}
      <SendButton disabled={!composer.canSend || disabled} />
      {files.enabled && (
        <p id={LIMITS_ID} className="composer-limits">
          {LIMITS_TEXT}
        </p>
      )}
    </div>
  );
}

function notesOf(composer: ReturnType<typeof useComposer>, noMentionHint: string | undefined) {
  const limit = lengthNote(composer.value, composer.files.enabled);
  const text = composer.value.trim();
  const noMention = noMentionHint !== undefined && text !== '' && !hasMention(text);
  const warning = noMention ? noMentionHint : undefined;
  const describedBy = limit ? limit.sentence && LIMIT_ID : warning && HINT_ID;
  return { limit, warning, describedBy };
}

function Hints(props: { limit?: LengthNote; warning?: string; sendNow: boolean }) {
  if (props.limit) return <LimitHint note={props.limit} />;
  return <Hint warning={props.warning} sendNow={props.sendNow} />;
}

export function Composer(props: ComposerProps) {
  const composer = useComposer(props);
  const { disabled = false, handle, disabledReason } = props;
  const placeholder = placeholderFor(handle, disabled ? disabledReason : undefined);
  const { limit, warning, describedBy } = notesOf(composer, props.noMentionHint);
  const announcement = useLimitAnnouncement(limit, composer.blocked);
  return (
    <form
      ref={composer.form}
      className={limit ? 'composer composer-limit' : 'composer'}
      onSubmit={composer.onSubmit}
    >
      <ComposerBox {...{ composer, placeholder, disabled, describedBy }} />
      <Hints {...{ limit, warning }} sendNow={composer.submitNow !== undefined} />
      <Announcements
        limit={announcement}
        paste={composer.paste.note}
        filesBlocked={composer.files.block.note}
      />
    </form>
  );
}
