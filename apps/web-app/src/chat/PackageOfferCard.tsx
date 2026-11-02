import { useEffect, useRef, useState } from 'react';
import type { ComputerPackageOffer } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';
import { PackageOffer } from '../computer/PackageOffer';
import { usePackages } from '../computer/usePackages';

/** Props of PackageOfferCard. */
export interface PackageOfferCardProps {
  api: ComputerApi;
  agentId: string;
  /** Changes after each finished agent reply; every change reads the packages again. */
  replies: number;
  onUnauthorized: () => void;
}

/** Reads again on every change of `replies` after the first read, and when the window gains focus. */
function useRefresh(refetch: () => void, replies: number): void {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    refetch();
  }, [replies, refetch]);
  useEffect(() => {
    window.addEventListener('focus', refetch);
    return () => window.removeEventListener('focus', refetch);
  }, [refetch]);
}

/**
 * Whether to show the offer: always while pending or installing; once done, only when this card
 * saw it running and the user has not dismissed it.
 */
function useVisibility(offer: ComputerPackageOffer | null) {
  const seen = useRef(new Set<string>());
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (offer && offer.status !== 'done') seen.current.add(offer.id);
  const visible =
    offer !== null &&
    (offer.status !== 'done' || (seen.current.has(offer.id) && dismissed !== offer.id));
  return { visible, dismiss: () => setDismissed(offer?.id ?? null) };
}

/**
 * The reinstall offer as a card in the agent's chat, shown only while one is pending or
 * installing, and once when it is done. Reads on open, on window focus and after each reply.
 * @param props - api, agent, reply counter and sign-out callback.
 * @returns the card, or null when there is nothing to answer or report.
 */
export function PackageOfferCard({ api, agentId, replies, onUnauthorized }: PackageOfferCardProps) {
  const control = usePackages({ api, agentId, enabled: true, onUnauthorized });
  useRefresh(control.refetch, replies);
  const offer = control.packages?.offer ?? null;
  const { visible, dismiss } = useVisibility(offer);
  if (!offer || !visible) return null;
  return (
    <section className="approval package-offer-card" aria-label="Reinstall packages">
      <PackageOffer
        offer={offer}
        busy={control.busy}
        error={control.actionError}
        onAnswer={(answer) => void control.answer(offer.id, answer)}
      />
      {offer.status === 'done' && (
        <button type="button" className="button button-sm" onClick={dismiss}>
          Dismiss
        </button>
      )}
    </section>
  );
}
