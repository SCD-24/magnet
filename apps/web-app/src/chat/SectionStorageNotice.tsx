export const SECTIONS_NOT_SAVED_TEXT =
  "Your sections can't be saved in this browser. They will be gone after you reload.";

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
