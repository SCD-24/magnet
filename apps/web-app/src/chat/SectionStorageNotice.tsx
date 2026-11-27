/** What the notice says; the live region says the same once when it appears. */
export const SECTIONS_NOT_SAVED_TEXT =
  "Your sections can't be saved in this browser. They will be gone after you reload.";

/**
 * The visible notice for sections that cannot be stored (quota or private mode). It is not a live
 * region: the announcement comes from the section live region, so it is said once.
 * @param props - dismiss: hides the notice until storage fails again.
 * @returns the notice.
 */
export function SectionStorageNotice({ dismiss }: { dismiss: () => void }) {
  return (
    <div className="section-notice">
      <p>{SECTIONS_NOT_SAVED_TEXT}</p>
      <button type="button" className="section-notice-dismiss" onClick={dismiss}>
        Dismiss
      </button>
    </div>
  );
}
