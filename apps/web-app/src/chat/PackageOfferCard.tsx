import { useEffect, useRef, useState } from 'react';
import type { ComputerPackageOffer } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';
import { PackageOffer } from '../computer/PackageOffer';
import { usePackages } from '../computer/usePackages';

export interface PackageOfferCardProps {
  api: ComputerApi;
  agentId: string;
  replies: number;
  onUnauthorized: () => void;
}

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

function useVisibility(offer: ComputerPackageOffer | null) {
  const seen = useRef(new Set<string>());
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (offer && offer.status !== 'done') seen.current.add(offer.id);
  const visible =
    offer !== null &&
    (offer.status !== 'done' || (seen.current.has(offer.id) && dismissed !== offer.id));
  return { visible, dismiss: () => setDismissed(offer?.id ?? null) };
}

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
