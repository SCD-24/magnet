import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnswerPackageOffer, ComputerPackages } from '@magnet/api-contract';
import { ApiError, isUnauthorized } from '../api';
import type { ComputerApi } from '../computerApi';

/** How often the packages are read again while a reinstall is running. */
export const INSTALL_POLL_MS = 5000;

const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const SETTING_FAILED = "Couldn't change this setting. Try again.";
const ANSWER_FAILED = "Couldn't send your answer. Try again.";

/** `loading` until the first read settles, then `ready` or `error`. */
export type PackagesPhase = 'loading' | 'ready' | 'error';

/** Options of {@link usePackages}. */
export interface PackagesOptions {
  api: ComputerApi;
  agentId: string;
  /** Read only while true; the first read happens the first time it is. */
  enabled: boolean;
  onUnauthorized?: (() => void) | undefined;
}

/** Result of {@link usePackages}. */
export interface PackagesControl {
  phase: PackagesPhase;
  /** The packages as last read; null until the first read succeeds. */
  packages: ComputerPackages | null;
  /** True while an answer or a removal is in flight. */
  busy: boolean;
  /** What the last answer or removal failed with; null when it worked. */
  actionError: string | null;
  /** Reads the packages again (keeps showing the last ones meanwhile). */
  refetch: () => void;
  /** Answers the open offer, then reads again. A gone (404) or decided (409) offer only rereads. */
  answer: (offerId: string, answer: AnswerPackageOffer) => Promise<void>;
  /** Drops a package from the approved list, then reads again. Resolves true when it worked. */
  forget: (name: string) => Promise<boolean>;
  /** Turns the automatic reinstall after a reset on or off, then reads again. Resolves true when it worked. */
  setAutoReinstall: (autoReinstall: boolean) => Promise<boolean>;
}

/** True for the errors after which a fresh read shows the truth: the offer is gone or decided. */
function isStale(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === HTTP_NOT_FOUND || error.status === HTTP_CONFLICT)
  );
}

type Latest = { current: PackagesOptions };

/** A ref that is false once the component unmounted. */
function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** Reads the packages; drops results that arrive after unmount. */
function useRead(latest: Latest) {
  const [phase, setPhase] = useState<PackagesPhase>('loading');
  const [packages, setPackages] = useState<ComputerPackages | null>(null);
  const mounted = useMounted();
  const refetch = useCallback(() => {
    const { api, agentId, onUnauthorized } = latest.current;
    api
      .listPackages(agentId)
      .then((next) => {
        if (!mounted.current) return;
        setPackages(next);
        setPhase('ready');
      })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        if (isUnauthorized(error)) onUnauthorized?.();
        setPhase((now) => (now === 'ready' ? now : 'error'));
      });
  }, [latest]);
  return { phase, packages, refetch, mounted };
}

/** Reads again every {@link INSTALL_POLL_MS} while the offer is installing. */
function useInstallPoll(installing: boolean, packages: unknown, refetch: () => void): void {
  useEffect(() => {
    if (!installing) return undefined;
    const timer = setTimeout(refetch, INSTALL_POLL_MS);
    return () => clearTimeout(timer);
  }, [installing, packages, refetch]);
}

/** Runs one write, then rereads; returns whether it worked and records why not. */
function useWrite(latest: Latest, refetch: () => void, mounted: { current: boolean }) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const run = useCallback(
    async (write: () => Promise<unknown>, failure: string): Promise<boolean> => {
      setBusy(true);
      setActionError(null);
      const ok = await write().then(
        () => true,
        (error: unknown) => {
          if (isUnauthorized(error)) latest.current.onUnauthorized?.();
          return isStale(error);
        },
      );
      if (!mounted.current) return ok;
      setBusy(false);
      if (!ok) setActionError(failure);
      refetch();
      return ok;
    },
    [latest, refetch, mounted],
  );
  return { busy, actionError, run };
}

/** Reads once, the first time `enabled` is true. */
function useFirstRead(enabled: boolean, refetch: () => void): void {
  const started = useRef(false);
  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;
    refetch();
  }, [enabled, refetch]);
}

type Run = (write: () => Promise<unknown>, failure: string) => Promise<boolean>;

/** Answering the offer, dropping an approved package and the reinstall setting, each through `run`. */
function useActions(latest: Latest, run: Run) {
  const answer = useCallback(
    async (offerId: string, body: AnswerPackageOffer): Promise<void> => {
      const { api, agentId } = latest.current;
      await run(() => api.answerOffer(agentId, offerId, body), ANSWER_FAILED);
    },
    [latest, run],
  );
  const forget = useCallback(
    (name: string): Promise<boolean> => {
      const { api, agentId } = latest.current;
      return run(() => api.forgetPackage(agentId, name), `Couldn't remove ${name}. Try again.`);
    },
    [latest, run],
  );
  const setAutoReinstall = useCallback(
    (autoReinstall: boolean): Promise<boolean> => {
      const { api, agentId } = latest.current;
      return run(() => api.setPackageSettings(agentId, autoReinstall), SETTING_FAILED);
    },
    [latest, run],
  );
  return { answer, forget, setAutoReinstall };
}

/**
 * Loads one agent's approved packages and reinstall offer, answers the offer and drops approved
 * packages. It reads when first enabled and on demand, and slowly while a reinstall runs.
 * @param options - api, agent, whether to read and the sign-out callback.
 * @returns the packages, status flags and actions.
 */
export function usePackages(options: PackagesOptions): PackagesControl {
  const latest = useRef(options);
  latest.current = options;
  const { phase, packages, refetch, mounted } = useRead(latest);
  const { busy, actionError, run } = useWrite(latest, refetch, mounted);
  useFirstRead(options.enabled, refetch);
  useInstallPoll(options.enabled && packages?.offer?.status === 'installing', packages, refetch);
  const { answer, forget, setAutoReinstall } = useActions(latest, run);
  return { phase, packages, busy, actionError, refetch, answer, forget, setAutoReinstall };
}
