import { useRef } from 'react';
import { ApiError, type Api, type ChannelLinkPreview } from '../api';
import type { StepUpState } from '../auth';
import { usePatchState } from './usePatchState';

const CODE_FORMAT = /^[0-9A-HJKMNP-TV-Z]{8}$/;
const HTTP_TOO_MANY = 429;
const EMPTY_CODE = 'Enter the code the bot sent you.';
const BAD_CODE = 'Codes have 8 letters and numbers. Check yours and try again.';
const STEP_UP_NOTE = "Confirm it's you to finish linking…";

/** Props of the link flow. */
export interface LinkFlowProps {
  api: Api;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  onLinked: () => void;
  /** Code to re-enter after returning from a step-up redirect. */
  initialCode?: string;
}

interface LinkState {
  code: string;
  preview: ChannelLinkPreview | null;
  /** The exact code that produced `preview`; Confirm submits this. */
  previewCode: string;
  error: string;
  status: string;
  busy: boolean;
}

type Patch = (change: Partial<LinkState>) => void;

/** What useLinkFlow returns. */
export interface LinkFlow extends LinkState {
  setCode: (code: string) => void;
  check: () => void;
  confirm: () => void;
}

function normalize(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase();
}

function codeProblem(code: string): string {
  if (code === '') return EMPTY_CODE;
  return CODE_FORMAT.test(code) ? '' : BAD_CODE;
}

function messageFor(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Could not check that code. Try again.';
  if (error.reason === 'code_expired')
    return 'That code expired. Send link to the bot for a new one.';
  if (error.reason === 'already_linked') return 'That channel is already linked to an account.';
  if (error.code === 'not_found')
    return 'We could not find that code. Send link to the bot for a new one.';
  if (error.code === 'validation') return BAD_CODE;
  if (error.status === HTTP_TOO_MANY) return 'Too many attempts. Wait a moment, then try again.';
  return 'Could not check that code. Try again.';
}

function failure(error: unknown, props: LinkFlowProps, code: string, patch: Patch): void {
  const kind = error instanceof ApiError ? error.code : 'unknown';
  if (kind === 'unauthorized') return props.onUnauthorized();
  if (kind !== 'step_up_required') return patch({ error: messageFor(error) });
  patch({ status: STEP_UP_NOTE });
  void props.stepUp({ approvalId: '', threadId: '', returnTo: 'settings', linkCode: code });
}

function runner(props: LinkFlowProps, code: string, patch: Patch) {
  return (call: () => Promise<void>): void => {
    patch({ busy: true, error: '', status: '' });
    call()
      .catch((error: unknown) => failure(error, props, code, patch))
      .finally(() => patch({ busy: false }));
  };
}

function confirmer(props: LinkFlowProps, previewCode: string, patch: Patch): () => void {
  const { api, onLinked } = props;
  return () => {
    if (previewCode === '') return;
    runner(
      props,
      previewCode,
      patch,
    )(async () => {
      await api.confirmChannelLink(previewCode);
      patch({ preview: null, previewCode: '', code: '', status: 'Channel linked.' });
      onLinked();
    });
  };
}

function previewer(props: LinkFlowProps, code: string, seq: { current: number }, patch: Patch) {
  return (): void => {
    const problem = codeProblem(code);
    if (problem) return patch({ error: problem, preview: null, previewCode: '' });
    const mine = ++seq.current;
    runner(
      props,
      code,
      patch,
    )(async () => {
      try {
        const preview = await props.api.previewChannelLink(code);
        if (mine === seq.current) patch({ preview, previewCode: code });
      } catch (error) {
        // A failure for a code the user has since edited is stale: drop it.
        if (mine === seq.current) throw error;
      }
    });
  };
}

/**
 * State machine of linking: enter code, preview, confirm (with step-up when required).
 * @param props - backend, step-up trigger and callbacks.
 * @returns state and actions.
 */
export function useLinkFlow(props: LinkFlowProps): LinkFlow {
  const { initialCode = '' } = props;
  const seq = useRef(0);
  const [state, patch] = usePatchState<LinkState>({
    code: initialCode,
    preview: null,
    previewCode: '',
    error: '',
    status: '',
    busy: false,
  });
  const code = normalize(state.code);
  const check = previewer(props, code, seq, patch);
  const confirm = confirmer(props, state.previewCode, patch);
  const setCode = (next: string): void => {
    seq.current++;
    patch({ code: next, preview: null, previewCode: '', error: '' });
  };
  return { ...state, setCode, check, confirm };
}
