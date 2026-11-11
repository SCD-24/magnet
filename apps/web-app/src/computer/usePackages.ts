import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnswerPackageOffer, ComputerPackages } from '@magnet/api-contract';
import { ApiError, isUnauthorized } from '../api';
import type { ComputerApi, SharedComputerApi } from '../computerApi';

/** How often the packages are read again while a reinstall is running. */
export const INSTALL_POLL_MS = 5000;

const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const SETTING_FAILED = "Couldn't change this setting. Try again.";
const ANSWER_FAILED = "Couldn't send your answer. Try again.";

/** `loading` until the first read settles, then `ready` or `error`. */
export type PackagesPhase = 'loading' | 'ready' | 'error';

/** Which computer's packages: one agent's (`api` and `agentId`) or the shared one (no `agentId`). */
export type PackagesTarget =
  { api: ComputerApi; agentId: string } | { api: SharedComputerApi; agentId?: undefined };

/** Options of {@link usePackages}. */
export type PackagesOptions = PackagesTarget & {
  /** Read only while true; the first read happens the first time it is. */
  enabled: boolean;
  onUnauthorized?: (() => void) | undefined;
};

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

type PackageCalls = Pick<
  SharedComputerApi,
  'listPackages' | 'answerOffer' | 'forgetPackage' | 'setPackageSettings'
>;

/** The package calls of whichever computer `target` names, with the agent id applied. */
function scoped(target: PackagesTarget): PackageCalls {
  const { api, agentId } = target;
  if (agentId === undefined) return api;
  return {
    listPackages: () => api.listPackages(agentId),
    answerOffer: (offerId, body) => api.answerOffer(agentId, offerId, body),
    forgetPackage: (name) => api.forgetPackage(agentId, name),
    setPackageSettings: (autoReinstall) => api.setPackageSettings(agentId, autoReinstall),
  };
}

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
    const { onUnauthorized } = latest.current;
    scoped(latest.current)
      .listPackages()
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
      await run(() => scoped(latest.current).answerOffer(offerId, body), ANSWER_FAILED);
    },
    [latest, run],
  );
  const forget = useCallback(
    (name: string): Promise<boolean> => {
      return run(
        () => scoped(latest.current).forgetPackage(name),
        `Couldn't remove ${name}. Try again.`,
      );
    },
    [latest, run],
  );
  const setAutoReinstall = useCallback(
    (autoReinstall: boolean): Promise<boolean> => {
      return run(() => scoped(latest.current).setPackageSettings(autoReinstall), SETTING_FAILED);
    },
    [latest, run],
  );
  return { answer, forget, setAutoReinstall };
}

/**
 * Loads one agent's (or, with the shared api and no `agentId`, the shared computer's) approved
 * packages and reinstall offer, answers the offer and drops approved
 * packages. It reads when first enabled and on demand, and slowly while a reinstall runs.
 * @param options - api, agent (none for the shared computer), whether to read and the sign-out callback.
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
