import { useEffect, useState } from 'react';
import { ApiError, type Api } from './api';
import type { StepUpState } from './auth';

const PARAM = 'approval';
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const NOT_FOUND = 'That approval was not found or has already been decided.';
const LOOKUP_FAILED = 'Could not look up that approval. Try opening the link again.';

/** Outcome of resolving an `?approval=` link. */
export interface DeepLink {
  phase: 'none' | 'loading' | 'found' | 'notice';
  /** Approval to open when found. */
  target?: StepUpState;
  /** Inline notice text when phase is 'notice'. */
  notice?: string;
}

const PENDING_KEY = 'magnet.pendingApproval';

/** Saves a valid `?approval=` id so it survives the sign-in redirect; stores nothing else. */
export function rememberPendingApproval(): void {
  const id = new URLSearchParams(window.location.search).get(PARAM)?.toUpperCase();
  if (id && ULID.test(id)) window.sessionStorage.setItem(PENDING_KEY, id);
}

function readParam(): string | null {
  const fromUrl = new URLSearchParams(window.location.search).get(PARAM);
  return fromUrl ?? window.sessionStorage.getItem(PENDING_KEY);
}

function clearParam(): void {
  window.sessionStorage.removeItem(PENDING_KEY);
  const url = new URL(window.location.href);
  url.searchParams.delete(PARAM);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

async function findPending(api: Api, id: string): Promise<StepUpState | undefined> {
  let after: string | undefined;
  do {
    const page = await api.listApprovals({ status: 'pending', after });
    const hit = page.approvals.find((approval) => approval.id.toUpperCase() === id);
    if (hit) return { approvalId: hit.id, threadId: hit.threadId, agentId: hit.agentId };
    after = page.nextAfter ?? undefined;
  } while (after);
  return undefined;
}

function outcome(target: StepUpState | undefined): DeepLink {
  return target ? { phase: 'found', target } : { phase: 'notice', notice: NOT_FOUND };
}

/**
 * Resolves `?approval=<ulid>` once the session is ready, then clears the parameter.
 * @param api - backend client.
 * @param ready - true once the user is signed in and agents are loaded.
 * @param onUnauthorized - called when the session ended.
 * @returns the state of the link.
 */
export function useDeepLink(api: Api, ready: boolean, onUnauthorized: () => void): DeepLink {
  const [raw] = useState(readParam);
  const [link, setLink] = useState<DeepLink>({ phase: raw === null ? 'none' : 'loading' });
  useEffect(() => {
    if (raw === null || !ready) return;
    let live = true;
    const show = (next: DeepLink): void => {
      if (!live) return;
      clearParam();
      setLink(next);
    };
    const failed = (error: unknown): void => {
      if (live && error instanceof ApiError && error.code === 'unauthorized') onUnauthorized();
      else show({ phase: 'notice', notice: LOOKUP_FAILED });
    };
    const id = raw.toUpperCase();
    if (!ULID.test(id)) show(outcome(undefined));
    else findPending(api, id).then((target) => show(outcome(target)), failed);
    return () => {
      live = false;
    };
  }, [raw, ready, api, onUnauthorized]);
  return link;
}
