import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnswerPackageOffer, ComputerPackages } from '@magnet/api-contract';
import { ApiError, isUnauthorized } from '../api';
import type { ComputerApi, SharedComputerApi } from '../computerApi';
import { useMounted } from '../useMounted';

export const INSTALL_POLL_MS = 5000;

const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const SETTING_FAILED = "Couldn't change this setting. Try again.";
const ANSWER_FAILED = "Couldn't send your answer. Try again.";

export type PackagesPhase = 'loading' | 'ready' | 'error';

export type PackagesTarget =
  { api: ComputerApi; agentId: string } | { api: SharedComputerApi; agentId?: undefined };

export type PackagesOptions = PackagesTarget & {
  enabled: boolean;
  onUnauthorized?: (() => void) | undefined;
};

export interface PackagesControl {
  phase: PackagesPhase;
  packages: ComputerPackages | null;
  busy: boolean;
  actionError: string | null;
  refetch: () => void;
  answer: (offerId: string, answer: AnswerPackageOffer) => Promise<void>;
  forget: (name: string) => Promise<boolean>;
  setAutoReinstall: (autoReinstall: boolean) => Promise<boolean>;
}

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

function useInstallPoll(installing: boolean, packages: unknown, refetch: () => void): void {
  useEffect(() => {
    if (!installing) return undefined;
    const timer = setTimeout(refetch, INSTALL_POLL_MS);
    return () => clearTimeout(timer);
  }, [installing, packages, refetch]);
}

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

function useFirstRead(enabled: boolean, refetch: () => void): void {
  const started = useRef(false);
  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;
    refetch();
  }, [enabled, refetch]);
}

type Run = (write: () => Promise<unknown>, failure: string) => Promise<boolean>;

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
